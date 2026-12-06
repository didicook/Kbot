//! Export and import of agents and teams as JSON files, so they can be
//! shared. A file holds an agent's name, picture, tags and whole
//! `AgentConfig` (description, instructions, schedule, folders, web access,
//! provider, model, effort, tools), or a team with its orchestrator, members,
//! roles and flow. Chats, sessions and ids are not exported; importing makes
//! new bots.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::models::{AgentConfig, Avatar, Bot, Flow, SetupState, Tag, Team, TeamMode};
use crate::store::Store;

/// `ExportFile::format` of every Kbot export.
pub const FORMAT: &str = "kbot";
/// Bumped when a change would make older Kbots misread a file.
pub const VERSION: u32 = 1;
/// Larger files aren't Kbot exports.
const MAX_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportFile {
    /// Always `FORMAT`; tells a Kbot file from any other JSON.
    pub format: String,
    pub version: u32,
    /// RFC 3339, for the reader; ignored on import.
    #[serde(default)]
    pub exported_at: String,
    #[serde(flatten)]
    pub content: Content,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Content {
    Agent { agent: AgentExport },
    Team { team: TeamExport },
}

/// One agent, as shared.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentExport {
    pub name: String,
    pub avatar: Avatar,
    /// A set-up agent imports set up; a pending one goes through setup.
    #[serde(default)]
    pub setup_state: SetupState,
    #[serde(default)]
    pub config: AgentConfig,
    /// Tags by name; importing reuses a tag of the same name or adds it.
    #[serde(default)]
    pub tags: Vec<TagExport>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagExport {
    pub name: String,
    #[serde(default)]
    pub color: String,
}

/// A team, as shared. Flow nodes name members by `MemberExport::key`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamExport {
    pub name: String,
    #[serde(default)]
    pub purpose: String,
    pub color: String,
    #[serde(default)]
    pub mode: TeamMode,
    #[serde(default)]
    pub flow: Flow,
    /// The orchestrator.
    pub lead: AgentExport,
    /// In team order.
    #[serde(default)]
    pub members: Vec<MemberExport>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemberExport {
    /// What `FlowNode::member_id` calls it in this file.
    pub key: String,
    /// What it does in the team.
    #[serde(default)]
    pub role: String,
    pub agent: AgentExport,
}

/// What a file holds, shown before importing it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    /// "agent" or "team".
    pub kind: String,
    /// The agent's or team's name.
    pub name: String,
    /// The agent, or the orchestrator then the members.
    pub agents: Vec<AgentSummary>,
    /// Folders that don't exist on this computer; they're left out.
    pub missing_folders: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSummary {
    pub name: String,
    pub avatar: Avatar,
    /// The member's role, or the agent's description.
    pub about: String,
    pub scheduled: bool,
    pub web_access: bool,
    pub extended_tools: bool,
}

/// What an import made: the bot or team to open.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    /// "agent" or "team".
    pub kind: String,
    pub id: String,
}

fn agent_export(store: &Store, bot: &Bot) -> AgentExport {
    let tags = store.tags();
    AgentExport {
        name: bot.name.clone(),
        avatar: bot.avatar.clone(),
        // `/setup` in progress isn't exported; the saved config is.
        setup_state: bot.setup_state,
        config: bot.config.clone(),
        tags: bot
            .tags
            .iter()
            .filter_map(|id| tags.iter().find(|t| &t.id == id))
            .map(|t| TagExport { name: t.name.clone(), color: t.color.clone() })
            .collect(),
    }
}

fn file(content: Content) -> ExportFile {
    ExportFile { format: FORMAT.into(), version: VERSION, exported_at: chrono::Local::now().to_rfc3339(), content }
}

pub fn export_bot(store: &Store, bot_id: &str) -> Result<ExportFile, String> {
    let bot = store.bot(bot_id)?;
    Ok(file(Content::Agent { agent: agent_export(store, &bot) }))
}

pub fn export_team(store: &Store, team_id: &str) -> Result<ExportFile, String> {
    let team = store.team(team_id)?;
    let lead = store.bot(&team.lead_id)?;
    let mut members = Vec::new();
    let mut flow = team.flow.clone();
    for (i, member_id) in team.members.iter().enumerate() {
        let bot = store.bot(member_id)?;
        let key = format!("member{}", i + 1);
        for node in flow.nodes.iter_mut().filter(|n| &n.member_id == member_id) {
            node.member_id = key.clone();
        }
        members.push(MemberExport { key, role: bot.team_role.clone(), agent: agent_export(store, &bot) });
    }
    Ok(file(Content::Team {
        team: TeamExport {
            name: team.name,
            purpose: team.purpose,
            color: team.color,
            mode: team.mode,
            flow,
            lead: agent_export(store, &lead),
            members,
        },
    }))
}

/// A file's name for an export: the name without characters file systems refuse.
pub fn file_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || r#"/\:*?"<>|"#.contains(c) { '-' } else { c })
        .collect();
    let clean = clean.trim().trim_matches('.').to_string();
    format!("{}.json", if clean.is_empty() { "Kbot export" } else { &clean })
}

pub fn write(path: &Path, export: &ExportFile) -> Result<(), String> {
    let json = serde_json::to_string_pretty(export).map_err(|e| e.to_string())?;
    std::fs::write(path, json + "\n").map_err(|e| format!("Couldn't save {}: {e}", path.display()))
}

pub fn read(path: &Path) -> Result<ExportFile, String> {
    let size = std::fs::metadata(path).map_err(|e| format!("Couldn't open {}: {e}", path.display()))?.len();
    if size > MAX_BYTES {
        return Err("This file is too large to be a Kbot export.".into());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("Couldn't open {}: {e}", path.display()))?;
    parse(&text)
}

pub fn parse(text: &str) -> Result<ExportFile, String> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| "This file isn't valid JSON.".to_string())?;
    if value.get("format").and_then(|f| f.as_str()) != Some(FORMAT) {
        return Err("This file isn't a Kbot agent or team export.".into());
    }
    match value.get("version").and_then(|v| v.as_u64()) {
        Some(v) if v > u64::from(VERSION) => {
            return Err("This file was exported by a newer version of Kbot. Update Kbot to import it.".into());
        }
        Some(_) => {}
        None => return Err("This file has no version.".into()),
    }
    serde_json::from_value(value).map_err(|e| format!("This Kbot file is damaged: {e}"))
}

/// The agents of a file: the agent, or the orchestrator then the members.
fn agents(content: &Content) -> Vec<(&AgentExport, &str)> {
    match content {
        Content::Agent { agent } => vec![(agent, agent.config.description.as_str())],
        Content::Team { team } => std::iter::once((&team.lead, "Orchestrator"))
            .chain(team.members.iter().map(|m| (&m.agent, m.role.as_str())))
            .collect(),
    }
}

fn missing_folders(content: &Content) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    for (agent, _) in agents(content) {
        for folder in &agent.config.workspace_folders {
            if !Path::new(folder).is_dir() && !missing.contains(folder) {
                missing.push(folder.clone());
            }
        }
    }
    missing
}

pub fn preview(export: &ExportFile) -> ImportPreview {
    let (kind, name) = match &export.content {
        Content::Agent { agent } => ("agent", agent.name.clone()),
        Content::Team { team } => ("team", team.name.clone()),
    };
    ImportPreview {
        kind: kind.into(),
        name,
        agents: agents(&export.content)
            .into_iter()
            .map(|(agent, about)| AgentSummary {
                name: agent.name.clone(),
                avatar: agent.avatar.clone(),
                about: about.trim().to_string(),
                scheduled: agent.config.schedule.is_some(),
                web_access: agent.config.web_access,
                extended_tools: agent.config.extended_tools,
            })
            .collect(),
        missing_folders: missing_folders(&export.content),
    }
}

/// Checks an agent before anything is saved; returns its cleaned name and config.
fn check_agent(agent: &AgentExport) -> Result<(String, AgentConfig), String> {
    let name = Bot::clean_name(&agent.name)?;
    let mut config = agent.config.clone();
    if let Some(schedule) = &config.schedule {
        schedule.validate().map_err(|e| format!("{name}'s schedule: {e}"))?;
    }
    let mut folders: Vec<String> = Vec::new();
    for folder in config.workspace_folders.drain(..) {
        if Path::new(&folder).is_dir() && !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    config.workspace_folders = folders;
    let clean = |model: Option<String>| model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    config.model = clean(config.model);
    config.codex_model = clean(config.codex_model);
    Ok((name, config))
}

/// Saves a checked agent as a new bot with its tags; returns its id.
fn insert_agent(store: &mut Store, agent: &AgentExport, name: String, config: AgentConfig, now: i64) -> Result<String, String> {
    let bot = Bot {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        avatar: agent.avatar.clone(),
        pinned: false,
        updated_at: now,
        preview: String::new(),
        setup_state: agent.setup_state,
        // A job counts as having run on import, so a one-time task whose
        // time has passed doesn't run at once (see `scheduler::is_due`).
        last_run_at: config.schedule.as_ref().map(|_| now),
        config,
        editing: false,
        unread: false,
        tags: Vec::new(),
        team_id: None,
        team_role: String::new(),
    };
    store.insert_bot(bot.clone())?;
    for tag in &agent.tags {
        let Ok(tag_name) = Tag::clean_name(&tag.name) else { continue };
        let existing = store.tags().into_iter().find(|t| t.name.to_lowercase() == tag_name.to_lowercase());
        let tag_id = match existing {
            Some(t) => t.id,
            None => {
                let new = store.insert_tag(&tag_name)?;
                if Tag::check_color(&tag.color).is_ok() {
                    store.set_tag_color(&new.id, &tag.color)?;
                }
                new.id
            }
        };
        store.set_bot_tag(&bot.id, &tag_id, true)?;
    }
    Ok(bot.id)
}

/// Makes new bots (and a team) from an export. Everything is checked before
/// anything is saved.
pub fn import(store: &mut Store, export: &ExportFile) -> Result<Imported, String> {
    let now = chrono::Utc::now().timestamp_millis();
    match &export.content {
        Content::Agent { agent } => {
            let (name, config) = check_agent(agent)?;
            let id = insert_agent(store, agent, name, config, now)?;
            Ok(Imported { kind: "agent".into(), id })
        }
        Content::Team { team } => {
            let name = Team::clean_name(&team.name)?;
            let color = match Tag::check_color(&team.color) {
                Ok(()) => team.color.clone(),
                Err(_) => Tag::COLORS[7].to_string(),
            };
            let lead = check_agent(&team.lead)?;
            let members = team.members.iter().map(|m| check_agent(&m.agent)).collect::<Result<Vec<_>, _>>()?;

            let lead_id = insert_agent(store, &team.lead, lead.0, lead.1, now)?;
            let team_id = uuid::Uuid::new_v4().to_string();
            store.insert_team(&Team {
                id: team_id.clone(),
                name,
                purpose: team.purpose.trim().to_string(),
                color,
                lead_id,
                mode: team.mode,
                flow: Flow::default(),
                collapsed: false,
                updated_at: now,
                preview: String::new(),
                unread: false,
                members: Vec::new(),
                activity: None,
            })?;
            let mut ids: Vec<(String, String)> = Vec::new();
            for (member, (name, config)) in team.members.iter().zip(members) {
                let id = insert_agent(store, &member.agent, name, config, now)?;
                store.set_bot_team(&id, Some(&team_id))?;
                store.set_team_role(&id, member.role.trim())?;
                ids.push((member.key.clone(), id));
            }
            let mut flow = team.flow.clone();
            for node in &mut flow.nodes {
                node.member_id = ids.iter().find(|(key, _)| *key == node.member_id).map(|(_, id)| id.clone()).unwrap_or_default();
            }
            let member_ids: Vec<String> = ids.into_iter().map(|(_, id)| id).collect();
            store.set_team_flow(&team_id, team.mode, &flow.normalized(&member_ids))?;
            Ok(Imported { kind: "team".into(), id: team_id })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{BotImage, FlowNode, Schedule};

    fn bot(id: &str, name: &str) -> Bot {
        Bot {
            id: id.into(),
            name: name.into(),
            avatar: Avatar::Image { image: BotImage::Bot03 },
            pinned: false,
            updated_at: 1,
            preview: "secret chat".into(),
            setup_state: SetupState::Done,
            config: AgentConfig {
                description: format!("{name} description"),
                instructions: format!("You are {name}."),
                web_access: true,
                model: Some("claude-opus-5-5".into()),
                workspace_folders: vec!["/definitely/not/here".into()],
                ..AgentConfig::default()
            },
            last_run_at: None,
            editing: false,
            unread: false,
            tags: Vec::new(),
            team_id: None,
            team_role: String::new(),
        }
    }

    #[test]
    fn an_agent_round_trips_with_its_config_and_tags() {
        let mut store = Store::open_in_memory().unwrap();
        let mut a = bot("a", "Researcher");
        a.config.schedule = Some(Schedule { task: "Brief me".into(), ..Schedule::default() });
        store.insert_bot(a.clone()).unwrap();
        let tag = store.insert_tag("Work").unwrap();
        store.set_tag_color(&tag.id, "#16B364").unwrap();
        store.set_bot_tag("a", &tag.id, true).unwrap();

        let export = export_bot(&store, "a").unwrap();
        let json = serde_json::to_string_pretty(&export).unwrap();
        assert!(json.contains(r#""kind": "agent""#));
        assert!(json.contains("You are Researcher."));
        assert!(!json.contains("secret chat"), "chats aren't exported");
        let parsed = parse(&json).unwrap();
        assert_eq!(parsed, export);

        let preview = preview(&parsed);
        assert_eq!((preview.kind.as_str(), preview.name.as_str()), ("agent", "Researcher"));
        assert_eq!(preview.missing_folders, ["/definitely/not/here"]);

        // Into another Kbot that already has a "work" tag.
        let mut other = Store::open_in_memory().unwrap();
        let work = other.insert_tag("work").unwrap();
        let imported = import(&mut other, &parsed).unwrap();
        assert_eq!(imported.kind, "agent");
        let b = other.bot(&imported.id).unwrap();
        assert_ne!(b.id, "a");
        assert_eq!(b.name, "Researcher");
        assert_eq!(b.setup_state, SetupState::Done);
        assert_eq!(b.preview, "");
        assert_eq!(b.tags, [work.id]);
        assert!(b.last_run_at.is_some(), "a job counts as run on import");
        assert_eq!(b.config, AgentConfig { workspace_folders: Vec::new(), ..a.config });
    }

    #[test]
    fn a_team_round_trips_with_members_roles_and_flow() {
        let mut store = Store::open_in_memory().unwrap();
        for (id, name) in [("lead", "Boss"), ("m1", "Finder"), ("m2", "Writer")] {
            store.insert_bot(bot(id, name)).unwrap();
        }
        let team = Team {
            id: "t".into(),
            name: "Sales".into(),
            purpose: "Find leads".into(),
            color: "#7C3AED".into(),
            lead_id: "lead".into(),
            mode: TeamMode::Flow,
            flow: Flow::default(),
            collapsed: true,
            updated_at: 1,
            preview: "secret".into(),
            unread: false,
            members: Vec::new(),
            activity: None,
        };
        store.insert_team(&team).unwrap();
        for (id, role) in [("m1", "Finds leads"), ("m2", "Writes emails")] {
            store.set_bot_team(id, Some("t")).unwrap();
            store.set_team_role(id, role).unwrap();
        }
        let node = |id: &str, member: &str, step: u32, after: &[&str]| FlowNode {
            id: id.into(),
            member_id: member.into(),
            step,
            after: after.iter().map(|a| a.to_string()).collect(),
            task: format!("task {id}"),
            ..FlowNode::default()
        };
        let flow = Flow { nodes: vec![node("n1", "m1", 0, &[]), node("n2", "m2", 1, &["n1"])], skip_unneeded: true };
        store.set_team_flow("t", TeamMode::Flow, &flow).unwrap();

        let export = export_team(&store, "t").unwrap();
        let Content::Team { team: shared } = &export.content else { panic!("not a team") };
        assert_eq!(shared.members.iter().map(|m| m.key.as_str()).collect::<Vec<_>>(), ["member1", "member2"]);
        assert_eq!(shared.flow.nodes[1].member_id, "member2");
        let parsed = parse(&serde_json::to_string(&export).unwrap()).unwrap();
        assert_eq!(preview(&parsed).agents.len(), 3);

        let mut other = Store::open_in_memory().unwrap();
        let imported = import(&mut other, &parsed).unwrap();
        assert_eq!(imported.kind, "team");
        let t = other.team(&imported.id).unwrap();
        assert_eq!((t.name.as_str(), t.purpose.as_str(), t.color.as_str()), ("Sales", "Find leads", "#7C3AED"));
        assert_eq!(t.mode, TeamMode::Flow);
        assert!(!t.collapsed);
        assert_eq!(other.bot(&t.lead_id).unwrap().name, "Boss");
        let members: Vec<Bot> = t.members.iter().map(|id| other.bot(id).unwrap()).collect();
        assert_eq!(members.iter().map(|b| (b.name.as_str(), b.team_role.as_str())).collect::<Vec<_>>(), [
            ("Finder", "Finds leads"),
            ("Writer", "Writes emails")
        ]);
        assert_eq!(t.flow.nodes.len(), 2);
        assert_eq!(t.flow.nodes[0].member_id, members[0].id);
        assert_eq!(t.flow.nodes[1].member_id, members[1].id);
        assert_eq!(t.flow.nodes[1].after, ["n1"]);
        assert!(t.flow.skip_unneeded);
    }

    #[test]
    fn bad_files_are_refused_before_anything_is_saved() {
        assert!(parse("not json").unwrap_err().contains("valid JSON"));
        assert!(parse(r#"{"name":"x"}"#).unwrap_err().contains("isn't a Kbot"));
        assert!(parse(r#"{"format":"kbot","version":99,"kind":"agent"}"#).unwrap_err().contains("newer version"));
        assert!(parse(r#"{"format":"kbot","version":1,"kind":"agent","agent":{"name":"x"}}"#).unwrap_err().contains("damaged"));

        // A member with a bad schedule stops the whole team.
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("lead", "Boss")).unwrap();
        let mut export = export_bot(&store, "lead").unwrap();
        let Content::Agent { agent } = export.content.clone() else { panic!() };
        let mut bad = agent.clone();
        bad.config.schedule = Some(Schedule { days: Vec::new(), ..Schedule::default() });
        export.content = Content::Team {
            team: TeamExport {
                name: "T".into(),
                purpose: String::new(),
                color: "nope".into(),
                mode: TeamMode::Auto,
                flow: Flow::default(),
                lead: agent,
                members: vec![MemberExport { key: "k".into(), role: String::new(), agent: bad }],
            },
        };
        let before = store.bots().len();
        assert!(import(&mut store, &export).unwrap_err().contains("schedule"));
        assert_eq!(store.bots().len(), before);
        assert!(store.teams().is_empty());
    }

    #[test]
    fn file_names_drop_unsafe_characters() {
        assert_eq!(file_name("Sales / Leads: 2026"), "Sales - Leads- 2026.json");
        assert_eq!(file_name(" .. "), "Kbot export.json");
    }
}
