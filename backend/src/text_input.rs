//! macOS clipboard & keyboard synthesis helpers (`copy_selection_via_clipboard`,
//! `clipboard_file_paths`).
//! Requires the Accessibility trust the launcher gesture already needs.

use std::ffi::c_void;

// Post synthetic events at the session level (kCGSessionEventTap).
const SESSION_EVENT_TAP: u32 = 1;
// kCGEventFlagMaskCommand.
const FLAG_COMMAND: u64 = 0x0010_0000;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreateKeyboardEvent(
        source: *const c_void,
        keycode: u16,
        keydown: bool,
    ) -> *const c_void;
    fn CGEventSetFlags(event: *const c_void, flags: u64);
    fn CGEventPost(tap: u32, event: *const c_void);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: *const c_void);
}

// Virtual keycode for 'c' (ANSI keyboard).
#[cfg(target_os = "macos")]
const KEYCODE_C: u16 = 0x08;
#[cfg(target_os = "macos")]
const COPY_SELECTION_POLL_MS: u64 = 10;
#[cfg(target_os = "macos")]
const COPY_SELECTION_MAX_POLLS: usize = 8;

/// Synthesize a ⌘C to the focused app.
#[cfg(target_os = "macos")]
fn synth_cmd_c() {
    unsafe {
        for down in [true, false] {
            let event = CGEventCreateKeyboardEvent(std::ptr::null(), KEYCODE_C, down);
            if event.is_null() {
                continue;
            }
            CGEventSetFlags(event, FLAG_COMMAND);
            CGEventPost(SESSION_EVENT_TAP, event);
            CFRelease(event);
        }
    }
}

/// Grab the focused app's current selection by synthesizing ⌘C, reading the
/// pasteboard, then restoring it. Returns None when nothing was selected —
/// detected via the pasteboard's `changeCount`, so an unchanged clipboard is
/// never mistaken for the selection. The original clipboard (every type) is saved
/// and restored, so the user's clipboard survives. This is the universal
/// selection-capture path (web pages, Electron, chat apps, terminals) used when
/// the non-invasive AX read comes up empty — the same approach PopClip/Raycast
/// fall back to. macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn copy_selection_via_clipboard() -> Option<String> {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use std::ffi::CStr;
    use std::os::raw::c_char;
    use std::time::Instant;

    unsafe {
        let started = Instant::now();
        let pb_cls = AnyClass::get(c"NSPasteboard")?;
        let pb: *mut AnyObject = msg_send![pb_cls, generalPasteboard];
        if pb.is_null() {
            return None;
        }
        let before: isize = msg_send![pb, changeCount];
        let snapshot_started = Instant::now();
        let saved = snapshot_pasteboard(pb);
        let snapshot_ms = snapshot_started.elapsed().as_millis();

        let copy_started = Instant::now();
        synth_cmd_c();

        // Wait (bounded) for the app to service the copy; break the instant the
        // pasteboard changes. Most apps respond in tens of ms. This runs on the
        // launcher first-paint path, so keep the miss case below a frame-budget
        // multiple instead of waiting hundreds of ms when there is no selection.
        let mut text: Option<String> = None;
        let mut copied = false;
        for _ in 0..COPY_SELECTION_MAX_POLLS {
            std::thread::sleep(std::time::Duration::from_millis(COPY_SELECTION_POLL_MS));
            let now: isize = msg_send![pb, changeCount];
            if now == before {
                continue;
            }
            copied = true;
            let ty = ns_string("public.utf8-plain-text");
            let s: *mut AnyObject = msg_send![pb, stringForType: ty];
            if !s.is_null() {
                let c: *const c_char = msg_send![s, UTF8String];
                if !c.is_null() {
                    text = Some(CStr::from_ptr(c).to_string_lossy().into_owned());
                }
            }
            break;
        }
        let copy_wait_ms = copy_started.elapsed().as_millis();
        // Only disturbed the clipboard if a copy actually landed — restore then.
        let restore_started = Instant::now();
        if copied {
            restore_pasteboard(pb, &saved);
        }
        let restore_ms = restore_started.elapsed().as_millis();
        release_snapshot(saved);
        let selected = text.filter(|t| !t.trim().is_empty());
        tracing::info!(
            "copy_selection_via_clipboard: copied={copied} text_len={} snapshot={snapshot_ms}ms wait={copy_wait_ms}ms restore={restore_ms}ms total={}ms",
            selected.as_ref().map(|t| t.len()).unwrap_or(0),
            started.elapsed().as_millis()
        );
        selected
    }
}

/// Absolute filesystem paths of any `public.file-url` items on the general
/// pasteboard — i.e. a file copied in Finder. Empty when the clipboard holds no
/// file URLs (raw image/text). Each URL is percent-decoded to a real path via
/// NSURL. Read-only: never mutates the pasteboard.
#[cfg(target_os = "macos")]
pub(crate) fn clipboard_file_paths() -> Vec<String> {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use std::ffi::CStr;
    use std::os::raw::c_char;

    let mut out: Vec<String> = Vec::new();
    unsafe {
        let (Some(pb_cls), Some(url_cls)) =
            (AnyClass::get(c"NSPasteboard"), AnyClass::get(c"NSURL"))
        else {
            return out;
        };
        let pb: *mut AnyObject = msg_send![pb_cls, generalPasteboard];
        if pb.is_null() {
            return out;
        }
        let items: *mut AnyObject = msg_send![pb, pasteboardItems];
        if items.is_null() {
            return out;
        }
        let count: isize = msg_send![items, count];
        let ty = ns_string("public.file-url");
        for i in 0..count {
            let item: *mut AnyObject = msg_send![items, objectAtIndex: i];
            if item.is_null() {
                continue;
            }
            let s: *mut AnyObject = msg_send![item, stringForType: ty];
            if s.is_null() {
                continue;
            }
            // `public.file-url` is a percent-encoded `file://` string; round-trip
            // through NSURL so `path` hands back the decoded filesystem path.
            let url: *mut AnyObject = msg_send![url_cls, URLWithString: s];
            if url.is_null() {
                continue;
            }
            let path_obj: *mut AnyObject = msg_send![url, path];
            if path_obj.is_null() {
                continue;
            }
            let c: *const c_char = msg_send![path_obj, UTF8String];
            if c.is_null() {
                continue;
            }
            let p = CStr::from_ptr(c).to_string_lossy().into_owned();
            if !p.is_empty() {
                out.push(p);
            }
        }
    }
    out
}

#[cfg(target_os = "macos")]
unsafe fn ns_string(s: &str) -> *mut objc2::runtime::AnyObject {
    use objc2::msg_send;
    use objc2::runtime::AnyClass;
    let cls = AnyClass::get(c"NSString").expect("NSString class");
    let bytes = s.as_ptr() as *const c_void;
    msg_send![cls, stringWithBytes: bytes, length: s.len(), encoding: 4usize]
}

/// Retain and return every (type, data) pair currently on the pasteboard so it
/// can be written back verbatim after we clobber it with the selection.
#[cfg(target_os = "macos")]
unsafe fn snapshot_pasteboard(
    pb: *mut objc2::runtime::AnyObject,
) -> Vec<(
    *mut objc2::runtime::AnyObject,
    *mut objc2::runtime::AnyObject,
)> {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    let mut out: Vec<(*mut AnyObject, *mut AnyObject)> = Vec::new();
    let items: *mut AnyObject = msg_send![pb, pasteboardItems];
    if items.is_null() {
        return out;
    }
    let count: isize = msg_send![items, count];
    for i in 0..count {
        let item: *mut AnyObject = msg_send![items, objectAtIndex: i];
        if item.is_null() {
            continue;
        }
        let types: *mut AnyObject = msg_send![item, types];
        if types.is_null() {
            continue;
        }
        let tcount: isize = msg_send![types, count];
        for j in 0..tcount {
            let ty: *mut AnyObject = msg_send![types, objectAtIndex: j];
            if ty.is_null() {
                continue;
            }
            let data: *mut AnyObject = msg_send![item, dataForType: ty];
            if data.is_null() {
                continue;
            }
            // Retain so they outlive clearContents / the autorelease pool.
            let _: *mut AnyObject = msg_send![ty, retain];
            let _: *mut AnyObject = msg_send![data, retain];
            out.push((ty, data));
        }
    }
    out
}

/// Write the saved (type, data) pairs back onto the pasteboard.
#[cfg(target_os = "macos")]
unsafe fn restore_pasteboard(
    pb: *mut objc2::runtime::AnyObject,
    saved: &[(
        *mut objc2::runtime::AnyObject,
        *mut objc2::runtime::AnyObject,
    )],
) {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    let _: isize = msg_send![pb, clearContents];
    if saved.is_empty() {
        return;
    }
    let Some(item_cls) = AnyClass::get(c"NSPasteboardItem") else {
        return;
    };
    let item: *mut AnyObject = msg_send![item_cls, alloc];
    let item: *mut AnyObject = msg_send![item, init];
    if item.is_null() {
        return;
    }
    for (ty, data) in saved {
        let _: bool = msg_send![item, setData: *data, forType: *ty];
    }
    let Some(arr_cls) = AnyClass::get(c"NSArray") else {
        let _: () = msg_send![item, release];
        return;
    };
    let arr: *mut AnyObject = msg_send![arr_cls, arrayWithObject: item];
    let _: bool = msg_send![pb, writeObjects: arr];
    let _: () = msg_send![item, release];
}

#[cfg(target_os = "macos")]
unsafe fn release_snapshot(
    saved: Vec<(
        *mut objc2::runtime::AnyObject,
        *mut objc2::runtime::AnyObject,
    )>,
) {
    use objc2::msg_send;
    for (ty, data) in saved {
        let _: () = msg_send![ty, release];
        let _: () = msg_send![data, release];
    }
}
