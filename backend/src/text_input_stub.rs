//! Non-macOS fallback for features that synthesize keyboard input on macOS.

pub(crate) fn copy_selection_via_clipboard() -> Option<String> {
    None
}

pub(crate) fn clipboard_file_paths() -> Vec<String> {
    Vec::new()
}
