//! e2e-only fault injection (`--features e2e`, TASK-015). Lets e2e tests make
//! one command fail on purpose; a no-op in every other build. Also the file
//! "picked" in place of the native file dialog (TASK-019).

use std::path::Path;
#[cfg(any(test, feature = "e2e"))]
use std::path::PathBuf;

/// The error used when the test's file is empty.
const DEFAULT_MESSAGE: &str = "e2e: the save failed on purpose";

/// The error the next `update_bot_config` should fail with, if a test asked
/// for one: `KBOT_E2E_FAIL_CONFIG_SAVE` names a file; when it exists it is
/// removed and its text (trimmed; a default if empty) is the error. Fails
/// once per file written. Any `update_bot_config` uses it up (the chip's
/// picks and the Settings panel's Save alike), so a test writes the file
/// right before the save it wants to fail. Always `None` without the `e2e`
/// feature, even when the variable is set.
pub fn config_save_failure() -> Option<String> {
    #[cfg(feature = "e2e")]
    if let Some(path) = std::env::var_os("KBOT_E2E_FAIL_CONFIG_SAVE") {
        return take_failure(Path::new(&path));
    }
    None
}

/// e2e builds: the file **Import client JSON…** / **Change…** use instead of
/// opening the native dialog (WebDriver can't drive it). Read on every call,
/// so a test can swap the file between steps.
#[cfg(feature = "e2e")]
pub fn picked_client_file() -> Option<PathBuf> {
    pick(std::env::var_os("KBOT_E2E_PICK_FILE"))
}

/// `KBOT_E2E_PICK_FILE`'s value as a pick: the named file if it exists; a
/// cancelled dialog (`None`) when the variable is unset or the file is gone.
#[cfg(any(test, feature = "e2e"))]
fn pick(var: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let path = PathBuf::from(var?);
    path.exists().then_some(path)
}

/// Removes `file` and returns its message, or `None` if it isn't there.
#[cfg_attr(not(any(test, feature = "e2e")), allow(dead_code))]
fn take_failure(file: &Path) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    // Only the caller that removes it fails, so it fails exactly once; a file
    // that can't be removed never fails a save (no stuck failure).
    std::fs::remove_file(file).ok()?;
    let text = text.trim();
    Some(if text.is_empty() {
        DEFAULT_MESSAGE.to_string()
    } else {
        text.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A fresh, empty temp folder for one test.
    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn pick_is_the_named_file_when_it_exists() {
        let dir = temp_dir();
        let file = dir.join("client.json");
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(pick(Some(file.clone().into_os_string())), Some(file.clone()));
        std::fs::remove_file(&file).unwrap();
        assert_eq!(pick(Some(file.into_os_string())), None, "a missing file is a cancelled dialog");
        assert_eq!(pick(None), None, "unset is a cancelled dialog");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_file_is_no_failure() {
        let dir = temp_dir();
        assert_eq!(take_failure(&dir.join("fail-save")), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn file_text_is_the_error_and_it_fails_once() {
        let dir = temp_dir();
        let file = dir.join("fail-save");
        std::fs::write(&file, "disk full\n").unwrap();
        assert_eq!(take_failure(&file).as_deref(), Some("disk full"));
        assert!(!file.exists(), "the file is used up");
        assert_eq!(take_failure(&file), None, "the next save goes through");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn empty_file_gives_the_default_message() {
        let dir = temp_dir();
        let file = dir.join("fail-save");
        for text in ["", "  \n\t"] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(
                take_failure(&file).as_deref(),
                Some(DEFAULT_MESSAGE),
                "file text {text:?}"
            );
            assert!(!file.exists());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
