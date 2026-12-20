mod agent;
mod antigravity;
mod claude;
mod codex;
mod commands;
mod connectors;
mod e2e_faults;
mod e2e_window;
mod events;
mod gmail;
#[cfg(test)]
mod gmail_fake;
mod google;
mod job_emails;
mod mcp_server;
mod memory;
mod migrate;
mod models;
mod runs;
mod scheduler;
mod setup;
mod sharing;
mod store;
mod teams;

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::Manager;

pub struct AppState {
    pub store: Mutex<store::Store>,
    /// Where the database and the bots' working directories live.
    pub data_dir: PathBuf,
    pub runs: runs::Runs,
    /// Teams working on a request.
    pub teams: teams::Teams,
    pub claude: claude::Claude,
    pub codex: codex::Codex,
    pub antigravity: antigravity::Antigravity,
    /// The bot or team whose chat is on screen in the focused window, if any; its
    /// job results aren't marked unread.
    pub viewing: Mutex<Option<String>>,
    /// Memory compactions in flight and failures in a row (TASK-005).
    pub memory: memory::Compactions,
    /// Google sign-in, the keychain and the access token (TASK-018).
    pub google: google::Google,
    /// The Gmail reader and its app-wide request slots (TASK-020).
    pub gmail: gmail::Gmail,
    /// Kbot's MCP server for the bots' Gmail tools (TASK-022); no port if it didn't start.
    pub mcp: mcp_server::McpInfo,
    /// The Gmail line last shown per bot (TASK-023), so it isn't repeated every run.
    pub gmail_notices: agent::GmailNotices,
}

const SETTINGS_MENU_ID: &str = "settings";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // Opens Google's sign-in page from Rust (TASK-018); not granted to the webview.
        .plugin(tauri_plugin_opener::init());
    // WebDriver server on TAURI_WEBDRIVER_PORT, used by the e2e tests in `e2e/`.
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    // An e2e build on macOS runs without a Dock icon, focus or a window in view.
    let builder = e2e_window::builder(builder);

    let mut app = builder
        .setup(|app| {
            e2e_window::setup(app)?;
            // Lets e2e tests run against a throwaway database. Honored in every
            // build, so the tests never open the real one even if they launch a
            // non-e2e binary; an e2e build refuses to start without it.
            let dir = match std::env::var_os("KBOT_DATA_DIR") {
                Some(dir) => PathBuf::from(dir),
                None if cfg!(feature = "e2e") => return Err("e2e builds need KBOT_DATA_DIR".into()),
                None => app.path().app_data_dir()?,
            };
            let store = store::Store::open(dir.clone())?;
            let handle = app.handle().clone();
            let open_url: google::Opener = std::sync::Arc::new(move |url: &str| {
                use tauri_plugin_opener::OpenerExt;
                handle.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
            });
            let google = google::Google::for_app(&dir, open_url);
            // TASK-022: bound before `manage` so the port is known. A failure
            // is logged and the app runs without the Gmail tools.
            let mcp = mcp_server::open();
            app.manage(AppState {
                store: Mutex::new(store),
                data_dir: dir,
                runs: runs::Runs::default(),
                teams: teams::Teams::default(),
                claude: claude::Claude::default(),
                codex: codex::Codex::default(),
                antigravity: antigravity::Antigravity::default(),
                viewing: Mutex::new(None),
                memory: memory::Compactions::default(),
                google,
                gmail: gmail::Gmail::for_app(),
                mcp: mcp_server::McpInfo { port: mcp.as_ref().map(|(_, port)| *port) },
                gmail_notices: agent::GmailNotices::default(),
            });
            if let Some((listener, _)) = mcp {
                tauri::async_runtime::spawn(mcp_server::serve(listener, mcp_server::AppDeps(app.handle().clone())));
            }
            // Undo steps owed when Kbot last quit are lost: never use a
            // refresh token the connector row doesn't name (TASK-018, review r3).
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                let changed = || events::connectors_changed(&handle);
                if let Err(e) = connectors::recover(&state.store, &state.google, &changed).await {
                    eprintln!("Gmail connector check at startup: {e}");
                }
            });
            // Restores the Dock badge for results left unread last time.
            events::bots_changed(app.handle());
            scheduler::start(app.handle().clone());
            // The standard macOS menu bar, plus Kbot > Settings… (⌘,).
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
                let menu = Menu::default(app.handle())?;
                if let Some(app_menu) = menu.items()?.first().and_then(|m| m.as_submenu()) {
                    let settings = MenuItem::with_id(app, SETTINGS_MENU_ID, "Settings…", true, Some("CmdOrCtrl+,"))?;
                    // Below "About Kbot" and its separator.
                    app_menu.insert_items(&[&settings, &PredefinedMenuItem::separator(app)?], 2)?;
                }
                app.set_menu(menu)?;
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id() == SETTINGS_MENU_ID {
                events::open_settings(app);
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_bots,
            commands::get_messages,
            commands::create_bot,
            commands::send_message,
            commands::set_computer_control,
            commands::answer_permission,
            commands::claude_status,
            commands::codex_status,
            commands::codex_models,
            commands::antigravity_status,
            commands::antigravity_models,
            commands::running_bots,
            commands::cancel_run,
            commands::ensure_setup,
            commands::answer_setup,
            commands::skip_setup,
            commands::exit_setup,
            commands::redo_setup,
            commands::clear_chat,
            commands::delete_bot,
            commands::update_bot_config,
            commands::rename_bot,
            commands::list_tags,
            commands::create_tag,
            commands::rename_tag,
            commands::set_tag_color,
            commands::delete_tag,
            commands::set_bot_tag,
            commands::run_now,
            commands::set_viewing,
            commands::get_app_settings,
            commands::update_app_settings,
            commands::get_sidebar_tag,
            commands::set_sidebar_tag,
            commands::list_teams,
            commands::create_team,
            commands::update_team,
            commands::set_team_collapsed,
            commands::add_team_member,
            commands::create_team_member,
            commands::set_member_role,
            commands::remove_team_member,
            commands::make_lead,
            commands::disband_team,
            commands::send_team_message,
            commands::pause_team,
            commands::edit_team_plan,
            commands::answer_team_task,
            commands::export_bot,
            commands::export_team,
            commands::read_import,
            commands::import_kbot,
            commands::bot_memory,
            commands::add_memory_item,
            commands::update_memory_item,
            commands::delete_memory_item,
            commands::set_memory_summary,
            commands::forget_memory,
            commands::flush_memory,
            commands::undo_memory,
            commands::remember,
            commands::connectors,
            commands::import_google_client,
            commands::import_google_client_file,
            commands::open_connector_help,
            commands::connect_gmail,
            commands::cancel_connect,
            commands::disconnect_gmail,
            commands::remove_google_client,
            commands::gmail_permissions,
            commands::set_gmail_permission,
            // E2E-003: drives a token refresh in e2e tests; absent from release builds.
            #[cfg(feature = "e2e")]
            commands::e2e_gmail_access_token,
            // TASK-020: the Gmail reader against the fake Google; absent from release builds.
            #[cfg(feature = "e2e")]
            commands::e2e_gmail_search,
            #[cfg(feature = "e2e")]
            commands::e2e_gmail_thread,
            #[cfg(feature = "e2e")]
            commands::e2e_gmail_message,
            // TASK-021: runs a job as the scheduler would; absent from release builds.
            #[cfg(feature = "e2e")]
            commands::e2e_run_scheduled,
            // TASK-022: act as a running bot's CLI against the MCP server; absent from release builds.
            #[cfg(feature = "e2e")]
            commands::e2e_mcp_url,
            #[cfg(feature = "e2e")]
            commands::e2e_mcp_start_run,
            #[cfg(feature = "e2e")]
            commands::e2e_mcp_end_run,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    // An e2e build on macOS starts as an accessory app (no Dock icon).
    e2e_window::before_run(&mut app);
    app.run(|app, event| {
        // A compaction cut short writes nothing; its messages stay pending.
        if let tauri::RunEvent::Exit = event
            && let Some(state) = app.try_state::<AppState>()
        {
            memory::quit(&state.memory);
        }
    });
}
