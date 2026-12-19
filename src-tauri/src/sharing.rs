//! Agents and teams as JSON files people can share: "Export…" writes one,
//! "Import…" makes new bots (and a team) from it.
//!
//! An agent file holds what makes the agent what it is: its name, picture,
//! tags, setup state and its whole \`AgentConfig\` (description, instructions,
//! schedule, folders, web access, provider, models, effort, tools). A team file
//! holds the team's name, purpose, color, mode and flow, its orchestrator and
//! its members as agents, and each member's role. Chats, CLI sessions, ids,
//! unread dots and run times are not exported; flow nodes name members by a
//! key that only means something inside the file.
//!
//! Memory (the summary and facts in `bot_memory*`, TASK-003) is never
//! exported: it is about the person who chatted with the bot. Export reads
//! only `Bot`, which doesn't carry it, so an imported bot starts with empty
//! memory. Only the on/off switch travels, as `config.memory`.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::{AgentConfig, Avatar, Bot, Flow, SetupState, Tag, Team, TeamMode};
use crate::store::Store;

/// \`KbotFile::format\` of every file Kbot writes.
pub const FORMAT: &str = "kbot";
/// The newest file version this build reads; it writes this one.
pub const VERSION: u32 = 1;

/// A shared agent or team, as written to disk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KbotFile {
    /// Always \`FORMAT\`: tells a Kbot file from any other JSON.
    pub format: String,
    pub version: u32,
    /// RFC 3339, informational.
    #[serde(default)]
    pub exported_at: String,
    /// The Kbot version that wrote it, informational.
    #[serde(default)]
    pub app_version: String,
    #[serde(flatten)]
    pub content: Content,
}

/// What a file holds, by its \`kind\`: \`"agent"\` with an \`agent\`, or \`"team"\` with a \`team\`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Content {
    Agent { agent: AgentFile },
    Team { team: TeamFile },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentFile {
    pub name: String,
    pub avatar: Avatar,
    /// A bot exported before its setup was done is set up again on import.
    #[serde(default = "done")]
    pub setup_state: SetupState,
    #[serde(default)]
    pub tags: Vec<TagFile>,
    #[serde(default)]
    pub config: AgentConfig,
}

fn done() -> SetupState {
    SetupState::Done
}

/// A tag goes by name: importing puts on the tag of that name, or makes it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TagFile {
    pub name: String,
    #[serde(default)]
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamFile {
    pub name: String,
    #[serde(default)]
    pub purpose: String,
    pub color: String,
    #[serde(default)]
    pub mode: TeamMode,
    /// Nodes name members by \`MemberFile::key\`.
    #[serde(default)]
    pub flow: Flow,
    pub lead: AgentFile,
    #[serde(default)]
    pub members: Vec<MemberFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberFile {
    /// What the flow calls this member; unique in the file.
    pub key: String,
    /// What the member does in the team.
    #[serde(default)]
    pub role: String,
    pub agent: AgentFile,
}

/// What "Import…" shows before anything is made.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub file: KbotFile,
    /// Workspace folders in the file that aren't on this computer; they're left out.
    pub missing_folders: Vec<String>,
}

/// The bots and team an import made.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    /// The new bot (agent file) or team (team file), to open.
    pub id: String,
    pub bot_ids: Vec<String>,
    pub team_id: Option<String>,
}

impl KbotFile {
    fn new(content: Content, app_version: &str) -> Self {
        Self {
            format: FORMAT.into(),
            version: VERSION,
            exported_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            app_version: app_version.into(),
            content,
        }
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("a KbotFile always serializes") + "\n"
    }

    /// Reads a file's text, with errors a person can act on.
    pub fn parse(text: &str) -> Result<KbotFile, String> {
        const NOT_OURS: &str = "This isn't a Kbot agent or team file.";
        let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| NOT_OURS.to_string())?;
        if value.get("format").and_then(Value::as_str) != Some(FORMAT) {
            return Err(NOT_OURS.into());
        }
        match value.get("version").and_then(Value::as_u64) {
            Some(v) if v > VERSION as u64 => {
                return Err("This file was made by a newer version of Kbot. Update Kbot to import it.".into());
            }
            Some(_) => {}
            None => return Err(NOT_OURS.into()),
        }
        serde_json::from_value(value).map_err(|e| format!("This Kbot file is damaged: {e}"))
    }

    /// Every agent in the file, the orchestrator first.
    pub fn agents(&self) -> Vec<&AgentFile> {
        match &self.content {
            Content::Agent { agent } => vec![agent],
            Content::Team { team } => std::iter::once(&team.lead).chain(team.members.iter().map(|m| &m.agent)).collect(),
        }
    }

    pub fn preview(self, is_dir: impl Fn(&str) -> bool) -> ImportPreview {
        let mut missing: Vec<String> = Vec::new();
        for folder in self.agents().iter().flat_map(|a| &a.config.workspace_folders) {
            if !is_dir(folder) && !missing.contains(folder) {
                missing.push(folder.clone());
            }
        }
        ImportPreview { file: self, missing_folders: missing }
    }
}

// Export

fn agent_file(bot: &Bot, tags: &[Tag]) -> AgentFile {
    AgentFile {
        name: bot.name.clone(),
        avatar: bot.avatar.clone(),
        setup_state: bot.setup_state,
        tags: bot
            .tags
            .iter()
            .filter_map(|id| tags.iter().find(|t| &t.id == id))
            .map(|t| TagFile { name: t.name.clone(), color: t.color.clone() })
            .collect(),
        config: bot.config.clone(),
    }
}

pub fn export_bot(bot: &Bot, tags: &[Tag], app_version: &str) -> KbotFile {
    KbotFile::new(Content::Agent { agent: agent_file(bot, tags) }, app_version)
}

/// \`bots\` are the team's (\`Store::team_bots\`); members are keyed "member-1", "member-2"…
pub fn export_team(team: &Team, bots: &[Bot], tags: &[Tag], app_version: &str) -> Result<KbotFile, String> {
    let find = |id: &str| bots.iter().find(|b| b.id == id);
    let lead = find(&team.lead_id).ok_or_else(|| format!("{} has no orchestrator", team.name))?;
    let mut keys: HashMap<&str, String> = HashMap::new();
    let mut members = Vec::new();
    for bot in team.members.iter().filter_map(|id| find(id)) {
        let key = format!("member-{}", members.len() + 1);
        keys.insert(&bot.id, key.clone());
        members.push(MemberFile { key, role: bot.team_role.clone(), agent: agent_file(bot, tags) });
    }
    let mut flow = team.flow.clone();
    flow.nodes.retain(|n| keys.contains_key(n.member_id.as_str()));
    for node in &mut flow.nodes {
        node.member_id = keys[node.member_id.as_str()].clone();
    }
    let file = TeamFile {
        name: team.name.clone(),
        purpose: team.purpose.clone(),
        color: team.color.clone(),
        mode: team.mode,
        flow,
        lead: agent_file(lead, tags),
        members,
    };
    Ok(KbotFile::new(Content::Team { team: file }, app_version))
}

// Import

/// A new bot from \`agent\`, checked but not saved. Folders not on this computer
/// are left out. A team's bots skip onboarding, like the ones "Create team" makes.
fn new_bot(agent: &AgentFile, in_team: bool, is_dir: &impl Fn(&str) -> bool, now: i64) -> Result<Bot, String> {
    let name = Bot::clean_name(&agent.name)?;
    let mut config = agent.config.clone();
    config.description = config.description.trim().to_string();
    config.instructions = config.instructions.trim().to_string();
    config.workspace_folders = crate::setup::dedupe(config.workspace_folders);
    config.workspace_folders.retain(|f| is_dir(f));
    let clean = |model: Option<String>| model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    config.model = clean(config.model);
    config.codex_model = clean(config.codex_model);
    config.antigravity_model = clean(config.antigravity_model);
    if let Some(schedule) = &config.schedule {
        schedule.validate().map_err(|e| format!("{name}'s schedule: {e}"))?;
    }
    let setup_state = match agent.setup_state {
        SetupState::Pending if in_team => SetupState::Skipped,
        state => state,
    };
    Ok(Bot {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        avatar: agent.avatar.clone(),
        pinned: false,
        updated_at: now,
        preview: String::new(),
        setup_state,
        // A one-time task whose date has passed counts as run; otherwise the
        // scheduler would catch it up the moment it's imported.
        last_run_at: config
            .schedule
            .as_ref()
            .filter(|s| crate::scheduler::check_date(s, None, chrono::Local::now()).is_err())
            .map(|_| now),
        config,
        editing: false,
        unread: false,
        tags: Vec::new(),
        team_id: None,
        team_role: String::new(),
    })
}

/// Puts each tag on the bot, by name; a tag nobody has yet is made in the file's color.
fn put_tags(store: &Store, bot_id: &str, tags: &[TagFile]) -> Result<(), String> {
    for tag in tags {
        let Ok(name) = Tag::clean_name(&tag.name) else { continue };
        let existing = store.tags().into_iter().find(|t| t.name.to_lowercase() == name.to_lowercase());
        let id = match existing {
            Some(t) => t.id,
            None => {
                let made = store.insert_tag(&name)?;
                if Tag::check_color(&tag.color).is_ok() {
                    store.set_tag_color(&made.id, &tag.color)?;
                }
                made.id
            }
        };
        store.set_bot_tag(bot_id, &id, true)?;
    }
    Ok(())
}

/// Makes the file's bots, and its team. Everything is checked before anything
/// is saved. \`is_dir\` tells which workspace folders exist here.
pub fn import(store: &mut Store, file: &KbotFile, is_dir: impl Fn(&str) -> bool) -> Result<Imported, String> {
    if file.format != FORMAT || file.version > VERSION {
        return Err("This isn't a Kbot file this version can import.".into());
    }
    let now = chrono::Utc::now().timestamp_millis();
    match &file.content {
        Content::Agent { agent } => {
            let bot = new_bot(agent, false, &is_dir, now)?;
            store.insert_bot(bot.clone())?;
            put_tags(store, &bot.id, &agent.tags)?;
            Ok(Imported { id: bot.id.clone(), bot_ids: vec![bot.id], team_id: None })
        }
        Content::Team { team } => {
            let name = Team::clean_name(&team.name)?;
            Tag::check_color(&team.color)?;
            let lead = new_bot(&team.lead, true, &is_dir, now)?;
            let mut members: Vec<(&MemberFile, Bot)> = Vec::new();
            for member in &team.members {
                if member.key.is_empty() || members.iter().any(|(m, _)| m.key == member.key) {
                    return Err(format!("This Kbot file is damaged: member key \"{}\" isn't unique", member.key));
                }
                members.push((member, new_bot(&member.agent, true, &is_dir, now)?));
            }

            let team_id = uuid::Uuid::new_v4().to_string();
            store.insert_bot(lead.clone())?;
            store.insert_team(&Team {
                id: team_id.clone(),
                name,
                purpose: team.purpose.trim().to_string(),
                color: team.color.clone(),
                lead_id: lead.id.clone(),
                mode: team.mode,
                flow: Flow::default(),
                collapsed: false,
                updated_at: now,
                preview: String::new(),
                unread: false,
                members: Vec::new(),
                activity: None,
            })?;
            put_tags(store, &lead.id, &team.lead.tags)?;
            let mut ids: HashMap<&str, String> = HashMap::new();
            for (member, bot) in &members {
                store.insert_bot(bot.clone())?;
                store.set_bot_team(&bot.id, Some(&team_id))?;
                store.set_team_role(&bot.id, member.role.trim())?;
                put_tags(store, &bot.id, &member.agent.tags)?;
                ids.insert(&member.key, bot.id.clone());
            }
            let mut flow = team.flow.clone();
            for node in &mut flow.nodes {
                node.member_id = ids.get(node.member_id.as_str()).cloned().unwrap_or_default();
            }
            let member_ids: Vec<String> = members.iter().map(|(_, b)| b.id.clone()).collect();
            store.set_team_flow(&team_id, team.mode, &flow.normalized(&member_ids))?;

            let mut bot_ids = vec![lead.id];
            bot_ids.extend(member_ids);
            Ok(Imported { id: team_id.clone(), bot_ids, team_id: Some(team_id) })
        }
    }
}

/// A workspace folder that exists on this computer.
pub fn is_dir(path: &str) -> bool {
    Path::new(path).is_absolute() && Path::new(path).is_dir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{BotImage, Effort, FlowNode, Provider, Schedule};

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    fn config() -> AgentConfig {
        AgentConfig {
            description: "Finds leads".into(),
            instructions: "You find sales leads.".into(),
            schedule: Some(Schedule { task: "Find 5 leads".into(), ..Schedule::default() }),
            workspace_folders: vec!["/here".into(), "/elsewhere".into()],
            web_access: true,
            provider: Some(Provider::Codex),
            model: Some("claude-opus-5-5".into()),
            codex_model: Some("gpt-5.2".into()),
            antigravity_model: Some("gemini-4-neon".into()),
            effort: Some(Effort::High),
            extended_tools: true,
            memory: true,
            // Travels with the bot (TASK-022 AC-11).
            connectors: crate::models::BotConnectors { gmail: true },
        }
    }

    fn agent(name: &str) -> AgentFile {
        AgentFile {
            name: name.into(),
            avatar: Avatar::Image { image: BotImage::Bot07 },
            setup_state: SetupState::Done,
            tags: Vec::new(),
            config: config(),
        }
    }

    fn here(path: &str) -> bool {
        path == "/here"
    }

    #[test]
    fn an_agent_round_trips_through_a_file() {
        let mut store = store();
        let tag = store.insert_tag("Sales").unwrap();
        let file = KbotFile::new(Content::Agent { agent: agent("Scout") }, "1.0.5");
        let Content::Agent { agent: mut scout } = file.content.clone() else { unreachable!() };
        scout.tags = vec![TagFile { name: "sales".into(), color: "#F0263E".into() }, TagFile { name: "New".into(), color: "#16B364".into() }];
        let file = KbotFile { content: Content::Agent { agent: scout }, ..file };

        // Written and read back as JSON, the way a shared file travels.
        let json = file.to_json();
        let value: Value = serde_json::from_str(&json).unwrap();
        assert_eq!((value["format"].as_str(), value["kind"].as_str()), (Some("kbot"), Some("agent")));
        assert_eq!(value["agent"]["config"]["instructions"], "You find sales leads.");
        let read = KbotFile::parse(&json).unwrap();
        assert_eq!(read, file);

        let preview = read.clone().preview(here);
        assert_eq!(preview.missing_folders, ["/elsewhere"]);

        let imported = import(&mut store, &read, here).unwrap();
        assert_eq!(imported.team_id, None);
        let bot = store.bot(&imported.id).unwrap();
        assert_eq!(bot.name, "Scout");
        assert_eq!(bot.setup_state, SetupState::Done);
        assert_eq!(bot.config, AgentConfig { workspace_folders: vec!["/here".into()], ..config() });
        assert_eq!(bot.last_run_at, None);
        // "sales" is the existing tag; "New" is made in its color.
        let tags = store.tags();
        assert_eq!(tags.len(), 2);
        let new = tags.iter().find(|t| t.name == "New").unwrap();
        assert_eq!(new.color, "#16B364");
        assert_eq!(bot.tags, vec![tag.id, new.id.clone()]);

        // Exported again, it's the same agent apart from the missing folder.
        let again = export_bot(&bot, &store.tags(), "1.0.5");
        let Content::Agent { agent } = again.content else { unreachable!() };
        assert_eq!(agent.name, "Scout");
        assert_eq!(agent.tags.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["Sales", "New"]);
    }

    #[test]
    fn a_team_round_trips_with_its_members_roles_and_flow() {
        let mut store = store();
        let node = |id: &str, member: &str, step: u32| FlowNode {
            id: id.into(),
            member_id: member.into(),
            step,
            task: format!("task {id}"),
            ..FlowNode::default()
        };
        let file = KbotFile::new(
            Content::Team {
                team: TeamFile {
                    name: "Growth".into(),
                    purpose: "Grow the pipeline".into(),
                    color: "#7C3AED".into(),
                    mode: TeamMode::Flow,
                    flow: Flow {
                        nodes: vec![node("a", "member-1", 0), node("b", "member-2", 1), node("x", "nobody", 1)],
                        skip_unneeded: true,
                    },
                    lead: AgentFile { setup_state: SetupState::Pending, ..agent("Lead") },
                    members: vec![
                        MemberFile { key: "member-1".into(), role: "Finds leads".into(), agent: agent("Scout") },
                        MemberFile { key: "member-2".into(), role: "Writes emails".into(), agent: agent("Writer") },
                    ],
                },
            },
            "1.0.5",
        );
        let file = KbotFile::parse(&file.to_json()).unwrap();
        let imported = import(&mut store, &file, here).unwrap();
        let team = store.team(imported.team_id.as_deref().unwrap()).unwrap();
        assert_eq!(imported.id, team.id);
        assert_eq!((team.name.as_str(), team.mode, team.color.as_str()), ("Growth", TeamMode::Flow, "#7C3AED"));
        let lead = store.bot(&team.lead_id).unwrap();
        assert_eq!(lead.name, "Lead");
        assert_eq!(lead.setup_state, SetupState::Skipped, "team bots skip onboarding");
        let names: Vec<String> = team.members.iter().map(|id| store.bot(id).unwrap().name).collect();
        assert_eq!(names, ["Scout", "Writer"]);
        assert_eq!(store.bot(&team.members[1]).unwrap().team_role, "Writes emails");
        // Flow nodes point at the new bots; the unknown member's node is dropped.
        let flow: Vec<(&str, &str)> = team.flow.nodes.iter().map(|n| (n.id.as_str(), n.member_id.as_str())).collect();
        assert_eq!(flow, [("a", team.members[0].as_str()), ("b", team.members[1].as_str())]);
        assert!(team.flow.skip_unneeded);

        // And out again: members by key, the same flow.
        let again = export_team(&team, &store.team_bots(&team.id), &store.tags(), "1.0.5").unwrap();
        let Content::Team { team: out } = again.content else { unreachable!() };
        assert_eq!(out.lead.name, "Lead");
        assert_eq!(out.members.iter().map(|m| (m.key.as_str(), m.role.as_str())).collect::<Vec<_>>(), [
            ("member-1", "Finds leads"),
            ("member-2", "Writes emails")
        ]);
        assert_eq!(out.flow.nodes.iter().map(|n| n.member_id.as_str()).collect::<Vec<_>>(), ["member-1", "member-2"]);
    }

    #[test]
    fn bad_files_are_refused_before_anything_is_saved() {
        assert_eq!(KbotFile::parse("not json").unwrap_err(), "This isn't a Kbot agent or team file.");
        assert_eq!(KbotFile::parse(r#"{"name":"x"}"#).unwrap_err(), "This isn't a Kbot agent or team file.");
        assert!(KbotFile::parse(r#"{"format":"kbot","version":99,"kind":"agent"}"#).unwrap_err().contains("newer version"));
        assert!(KbotFile::parse(r#"{"format":"kbot","version":1,"kind":"robot"}"#).unwrap_err().contains("damaged"));

        // A minimal hand-written file reads, with defaults for the rest.
        let file = KbotFile::parse(
            r#"{"format":"kbot","version":1,"kind":"agent","agent":{"name":" Min ","avatar":{"kind":"image","image":"bot02"}}}"#,
        )
        .unwrap();
        let mut store = store();
        let id = import(&mut store, &file, here).unwrap().id;
        let bot = store.bot(&id).unwrap();
        assert_eq!((bot.name.as_str(), bot.setup_state, bot.last_run_at), ("Min", SetupState::Done, None));

        // A one-time task that's already past isn't run on import.
        let mut late = agent("Late");
        late.config.schedule = Some(Schedule { date: Some("2001-01-01".into()), ..Schedule::default() });
        let file = KbotFile::new(Content::Agent { agent: late }, "");
        let id = import(&mut store, &file, here).unwrap().id;
        let bot = store.bot(&id).unwrap();
        assert!(bot.last_run_at.is_some());

        // A member that fails its checks stops the whole team.
        let mut writer = agent("Writer");
        writer.config.schedule = Some(Schedule { days: Vec::new(), ..Schedule::default() });
        let team = KbotFile::new(
            Content::Team {
                team: TeamFile {
                    name: "Broken".into(),
                    purpose: String::new(),
                    color: "#7C3AED".into(),
                    mode: TeamMode::Auto,
                    flow: Flow::default(),
                    lead: agent("Lead"),
                    members: vec![MemberFile { key: "w".into(), role: String::new(), agent: writer }],
                },
            },
            "1.0.5",
        );
        let before = store.bots().len();
        assert_eq!(import(&mut store, &team, here).unwrap_err(), "Writer's schedule: Pick at least one day");
        assert_eq!(store.bots().len(), before);
        assert!(store.teams().is_empty());
    }

    /// TASK-021 U16: a job's emails travel with the bot (never a Google
    /// client or token); an empty custom search in a file is refused.
    #[test]
    fn sharing_keeps_feed() {
        use crate::models::GmailFeed;
        let mut store = store();
        let feed = GmailFeed { query: "is:unread".into(), since_last_run: true, max: 50 };
        let mut scout = agent("Scout");
        scout.config.schedule.as_mut().unwrap().gmail = Some(feed.clone());
        let file = KbotFile::new(Content::Agent { agent: scout }, "1.0.5");
        let id = import(&mut store, &file, here).unwrap().id;
        assert_eq!(store.bot(&id).unwrap().config.schedule.unwrap().gmail, Some(feed.clone()));

        let json = export_bot(&store.bot(&id).unwrap(), &store.tags(), "1.0.5").to_json();
        let value: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(
            value["agent"]["config"]["schedule"]["gmail"],
            serde_json::json!({"query": "is:unread", "sinceLastRun": true, "max": 50})
        );
        assert!(!json.contains("gmailAfter") && !json.contains("gmail_after"), "the watermark stays home");
        let again = import(&mut store, &KbotFile::parse(&json).unwrap(), here).unwrap().id;
        assert_eq!(store.bot(&again).unwrap().config.schedule.unwrap().gmail, Some(feed));
        assert_eq!(store.gmail_after(&again), Ok(None), "an imported job starts from the last 24 hours");

        let mut broken = agent("Sorter");
        broken.config.schedule.as_mut().unwrap().gmail = Some(GmailFeed { query: "  ".into(), since_last_run: false, max: 25 });
        let file = KbotFile::new(Content::Agent { agent: broken }, "1.0.5");
        let before = store.bots().len();
        assert_eq!(import(&mut store, &file, here).unwrap_err(), "Sorter's schedule: Type a Gmail search, or pick another option.");
        assert_eq!(store.bots().len(), before);
    }

    #[test]
    fn exports_never_contain_memory() {
        let mut store = store();
        let file = KbotFile::new(Content::Agent { agent: agent("Scout") }, "1.0.5");
        let scout = import(&mut store, &file, here).unwrap().id;
        store.add_memory_item(&scout, crate::models::MemoryKind::Fact, "ZEBRA-FACT", true).unwrap();
        store.set_memory_summary(&scout, "ZEBRA-SUMMARY", None).unwrap();

        let json = export_bot(&store.bot(&scout).unwrap(), &store.tags(), "1.0.5").to_json();
        assert!(!json.contains("ZEBRA"), "{json}");
        assert!(!json.contains("\"summary\"") && !json.contains("\"items\""));
        let value: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["agent"]["config"]["memory"], true);

        let lead = store.bot(&scout).unwrap();
        let team = Team {
            id: "t".into(),
            name: "Growth".into(),
            purpose: String::new(),
            color: "#7C3AED".into(),
            lead_id: lead.id.clone(),
            mode: TeamMode::Auto,
            flow: Flow::default(),
            collapsed: false,
            updated_at: 1,
            preview: String::new(),
            unread: false,
            members: Vec::new(),
            activity: None,
        };
        let json = export_team(&team, &[lead], &store.tags(), "1.0.5").unwrap().to_json();
        assert!(!json.contains("ZEBRA"), "{json}");
        assert!(!json.contains("\"summary\"") && !json.contains("\"items\""));
    }

    #[test]
    fn imported_bots_start_with_empty_memory() {
        let mut store = store();
        let file = KbotFile::new(Content::Agent { agent: agent("Scout") }, "1.0.5");
        let id = import(&mut store, &file, here).unwrap().id;
        store.add_memory_item(&id, crate::models::MemoryKind::Fact, "ZEBRA-FACT", false).unwrap();
        let exported = KbotFile::parse(&export_bot(&store.bot(&id).unwrap(), &[], "1.0.5").to_json()).unwrap();
        let again = import(&mut store, &exported, here).unwrap();
        let memory = store.memory(&again.id).unwrap();
        assert_eq!((memory.version, memory.items.len(), memory.summary.as_str()), (0, 0, ""));
        assert!(store.bot(&again.id).unwrap().config.memory);

        let parse = |config: &str| {
            KbotFile::parse(&format!(
                r#"{{"format":"kbot","version":1,"kind":"agent","agent":{{"name":"X","avatar":{{"kind":"image","image":"bot01"}}{config}}}}}"#
            ))
            .unwrap()
        };
        let off = import(&mut store, &parse(r#","config":{"memory":false}"#), here).unwrap().id;
        assert!(!store.bot(&off).unwrap().config.memory);
        let no_key = import(&mut store, &parse(r#","config":{"instructions":"Hi"}"#), here).unwrap().id;
        assert!(store.bot(&no_key).unwrap().config.memory);
        let no_config = import(&mut store, &parse(""), here).unwrap().id;
        assert!(store.bot(&no_config).unwrap().config.memory);
        assert_eq!(store.memory(&no_config).unwrap().version, 0);
    }
}
