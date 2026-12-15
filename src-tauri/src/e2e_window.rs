//! E2E-001 / E2E-002: keeps the app out of the way while the desktop e2e tests run.
//!
//! Notifications (E2E-002, every OS): an e2e build never shows an OS
//! notification. `agent::notify` records each one it would have shown as a
//! JSON line in `<KBOT_DATA_DIR>/notifications.jsonl` instead, so a test can
//! check it was sent. Every other build notifies as before.
//!
//! The window (E2E-001): only an e2e build (`--features e2e`) on macOS does anything here: it runs as an
//! accessory app from launch (no Dock icon, never made the active app), and its
//! main window is fully transparent, lets clicks through, has no shadow, stays
//! out of Mission Control and window cycling, and sits as far left as macOS
//! allows. The window stays shown at its normal size, so WebKit keeps rendering
//! it and the WebDriver tests drive it as before. Every other build leaves the
//! app as it was.

/// Whether this build keeps the app out of view: e2e builds on macOS only.
/// Read by the tests, which check that a normal build never does.
#[allow(dead_code)]
pub const HIDES_APP: bool = cfg!(all(feature = "e2e", target_os = "macos"));

/// Whether this build shows OS notifications. e2e builds (every OS) only
/// record them (E2E-002), so `npm run test:e2e` never puts a banner on screen.
pub const SHOWS_NOTIFICATIONS: bool = !cfg!(feature = "e2e");

/// Where an e2e build records the notifications it didn't show, in KBOT_DATA_DIR.
pub const NOTIFICATIONS_FILE: &str = "notifications.jsonl";

/// One line of NOTIFICATIONS_FILE: `{"title":…,"body":…}` and a newline.
pub fn notification_record(title: &str, body: &str) -> String {
    let mut line = serde_json::json!({ "title": title, "body": body }).to_string();
    line.push('\n');
    line
}

/// Appends a notification that wasn't shown to `dir/NOTIFICATIONS_FILE`. The
/// whole line goes in one write on an append-only file, so records from two
/// runs notifying at once never mix.
pub fn record_notification(dir: &std::path::Path, title: &str, body: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(NOTIFICATIONS_FILE))?;
    file.write_all(notification_record(title, body).as_bytes())
}

/// Gap, in logical pixels, between the hidden window's right edge and the
/// leftmost display. macOS keeps part of a window on a display, so this only
/// moves it as far left as allowed; transparency is what hides it.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(dead_code))]
const GAP: f64 = 1_000.0;

/// The logical x that puts a window `width` wide fully to the left of every
/// display, whose left edges (logical) are `display_lefts`.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(dead_code))]
pub fn offscreen_x(display_lefts: &[f64], width: f64) -> f64 {
    let leftmost = display_lefts.iter().copied().fold(0.0_f64, f64::min);
    leftmost - width - GAP
}

/// The hidden window's `alphaValue`: fully transparent.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(dead_code))]
const ALPHA: f64 = 0.0;

// NSWindowCollectionBehavior bits (AppKit, NSWindow.h).
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(dead_code))]
mod bits {
    pub const MANAGED: usize = 1 << 2;
    pub const TRANSIENT: usize = 1 << 3;
    pub const STATIONARY: usize = 1 << 4;
    pub const PARTICIPATES_IN_CYCLE: usize = 1 << 5;
    pub const IGNORES_CYCLE: usize = 1 << 6;
}
use bits::*;

/// `current` collection behavior turned into one that keeps the window out of
/// Mission Control / Exposé (transient) and out of ⌘` window cycling.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(dead_code))]
pub fn hidden_collection_behavior(current: usize) -> usize {
    (current & !(MANAGED | STATIONARY | PARTICIPATES_IN_CYCLE)) | TRANSIENT | IGNORES_CYCLE
}

/// Called on the builder before the app starts: an e2e build doesn't make
/// itself the active app at launch.
pub fn builder<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    #[cfg(all(feature = "e2e", target_os = "macos"))]
    let builder = builder.activate_ignoring_other_apps(false);
    builder
}

/// Called on the built app before `run`. `setup` runs only after macOS has
/// finished launching the app, by which time it would already have shown as a
/// regular app (Dock icon) for a moment; set here, the policy is applied as
/// the launch finishes.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(unused_variables))]
pub fn before_run(app: &mut tauri::App) {
    #[cfg(all(feature = "e2e", target_os = "macos"))]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

/// Called from `setup`, after the config's windows exist.
#[cfg_attr(not(all(feature = "e2e", target_os = "macos")), allow(unused_variables))]
pub fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    #[cfg(all(feature = "e2e", target_os = "macos"))]
    {
        use objc2::runtime::AnyObject;
        use objc2::{msg_send, sel};
        use tauri::Manager;

        // Again here in case anything reset it during launch.
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        let Some(window) = app.get_webview_window("main") else {
            return Ok(());
        };
        // Invisible and click-through, but still shown at its normal size.
        window.set_ignore_cursor_events(true)?;
        window.set_shadow(false)?;
        let ns_window = window.ns_window()? as *const AnyObject;
        if let Some(ns_window) = unsafe { ns_window.as_ref() } {
            unsafe {
                let _: () = msg_send![ns_window, setAlphaValue: ALPHA];
                let behavior: usize = msg_send![ns_window, collectionBehavior];
                let _: () =
                    msg_send![ns_window, setCollectionBehavior: hidden_collection_behavior(behavior)];
            }
        }
        let scale = window.scale_factor()?;
        let lefts: Vec<f64> = app
            .available_monitors()?
            .iter()
            .map(|m| m.position().to_logical::<f64>(m.scale_factor()).x)
            .collect();
        let width = window.outer_size()?.to_logical::<f64>(scale).width;
        let y = window.outer_position()?.to_logical::<f64>(scale).y;
        window.set_position(tauri::LogicalPosition::new(offscreen_x(&lefts, width), y))?;
        // WebKit throttles timers and pauses rendering in windows it thinks
        // nobody can see; an off-screen or transparent window counts. Turn
        // that off so the tests see the page behave as it does on screen.
        // Private WebKit API, so only when this WebKit has it.
        window.with_webview(|webview| unsafe {
            let view = webview.inner() as *const AnyObject;
            let Some(view) = view.as_ref() else { return };
            let sel = sel!(_setWindowOcclusionDetectionEnabled:);
            let has: bool = msg_send![view, respondsToSelector: sel];
            if has {
                let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: false];
            }
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_e2e_builds_on_macos_hide_the_app() {
        // `cargo test` (no features) must report a normal build.
        #[cfg(not(feature = "e2e"))]
        const { assert!(!HIDES_APP, "a normal build must keep the Dock icon and the window on screen") };
        #[cfg(all(feature = "e2e", target_os = "macos"))]
        const { assert!(HIDES_APP) };
        #[cfg(all(feature = "e2e", not(target_os = "macos")))]
        const { assert!(!HIDES_APP) };
    }

    #[test]
    fn only_e2e_builds_skip_notifications() {
        // `cargo test` (no features) must report a build that notifies (AC-2).
        #[cfg(not(feature = "e2e"))]
        const { assert!(SHOWS_NOTIFICATIONS, "a normal build must still show notifications") };
        // An e2e build never shows one, on every OS (AC-1).
        #[cfg(feature = "e2e")]
        const { assert!(!SHOWS_NOTIFICATIONS, "an e2e build must never show a notification") };
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn parse(line: &str) -> (String, String) {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        (v["title"].as_str().unwrap().to_string(), v["body"].as_str().unwrap().to_string())
    }

    #[test]
    fn notification_record_is_one_json_line() {
        let title = "Bot \"A\"";
        let body = "line1\nline2 \u{2014} m\u{1ead}t kh\u{1ea9}u";
        let line = notification_record(title, body);
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1, "the record must stay on one line: {line:?}");
        assert_eq!(parse(line.trim_end()), (title.to_string(), body.to_string()));
    }

    #[test]
    fn record_notification_appends_in_order() {
        let dir = temp_dir();
        let read = || std::fs::read_to_string(dir.join(NOTIFICATIONS_FILE)).unwrap();
        record_notification(&dir, "A", "one").unwrap();
        record_notification(&dir, "B", "two").unwrap();
        let lines: Vec<(String, String)> = read().lines().map(parse).collect();
        assert_eq!(lines, vec![("A".into(), "one".into()), ("B".into(), "two".into())]);

        record_notification(&dir, "C", "three").unwrap();
        record_notification(&dir, "D", "four").unwrap();
        let lines: Vec<(String, String)> = read().lines().map(parse).collect();
        assert_eq!(lines.len(), 4, "the file must be appended, never truncated");
        assert_eq!(lines[0], ("A".into(), "one".into()));
        assert_eq!(lines[3], ("D".into(), "four".into()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn record_notification_reports_an_unwritable_folder() {
        let missing = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        assert!(record_notification(&missing, "A", "one").is_err());

        let dir = temp_dir();
        std::fs::create_dir(dir.join(NOTIFICATIONS_FILE)).unwrap();
        assert!(record_notification(&dir, "A", "one").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn hidden_window_is_left_of_the_main_display() {
        let x = offscreen_x(&[0.0], 1198.0);
        assert!(x + 1198.0 < 0.0);
        assert_eq!(x, -2198.0);
    }

    #[test]
    fn hidden_window_is_left_of_a_display_placed_left_of_the_main_one() {
        // Main display at 0, a second one 2560 wide to its left, a third to the right.
        let x = offscreen_x(&[0.0, -2560.0, 1728.0], 1198.0);
        assert!(x + 1198.0 < -2560.0);
    }

    #[test]
    fn no_displays_reported_still_moves_the_window_off_the_origin() {
        let x = offscreen_x(&[], 860.0);
        assert!(x + 860.0 < 0.0);
    }

    #[test]
    fn hidden_window_is_fully_transparent() {
        assert_eq!(ALPHA, 0.0);
    }

    #[test]
    fn hidden_window_leaves_mission_control_and_window_cycling() {
        let b = hidden_collection_behavior(0);
        assert_eq!(b & TRANSIENT, TRANSIENT);
        assert_eq!(b & IGNORES_CYCLE, IGNORES_CYCLE);
    }

    #[test]
    fn hidden_window_drops_conflicting_behaviors_and_keeps_others() {
        const FULL_SCREEN_PRIMARY: usize = 1 << 7;
        let b = hidden_collection_behavior(MANAGED | STATIONARY | PARTICIPATES_IN_CYCLE | FULL_SCREEN_PRIMARY);
        assert_eq!(b & (MANAGED | STATIONARY | PARTICIPATES_IN_CYCLE), 0);
        assert_eq!(b & FULL_SCREEN_PRIMARY, FULL_SCREEN_PRIMARY);
        assert_eq!(b, TRANSIENT | IGNORES_CYCLE | FULL_SCREEN_PRIMARY);
    }
}
