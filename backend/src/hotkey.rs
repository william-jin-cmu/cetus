//! macOS-only global launcher gesture, detected with a CGEventTap.
//!
//! The OS hotkey API (RegisterHotKey, what Electron's `globalShortcut`
//! wraps) can only register a modifier + a
//! non-modifier key. The launcher wants a *modifier-only* gesture — hold both
//! ⌘ keys, or double-tap ⌘ — so we listen to raw `FlagsChanged` events with a
//! listen-only event tap instead.
//!
//! Left/right ⌘ are told apart via the device-dependent flag bits macOS sets on
//! the event: `0x8` = left ⌘, `0x10` = right ⌘. A listen-only tap doesn't alter
//! the event stream but still requires the process to be trusted for
//! Accessibility, so we wait for trust before installing it.

use crate::quick::{self, QuickRuntime};
use core_foundation::base::TCFType;
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::runloop::{kCFRunLoopCommonModes, CFRunLoop};
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::event::{
    CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventType, EventField,
};
use host::AppHandle;
use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::rc::Rc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

const LCMD: u64 = 0x0000_0008; // NX_DEVICELCMDKEYMASK
const RCMD: u64 = 0x0000_0010; // NX_DEVICERCMDKEYMASK
const DEV_LALT: u64 = 0x0000_0020; // NX_DEVICELALTKEYMASK (left ⌥)
const DEV_RALT: u64 = 0x0000_0040; // NX_DEVICERALTKEYMASK (right ⌥)

// Double-tap tuning.
const MAX_TAP_HOLD: Duration = Duration::from_millis(400);
const MAX_TAP_GAP: Duration = Duration::from_millis(500);

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    // Re-arm an event tap the OS disabled (after a callback timeout, heavy
    // load, or sleep/wake). `tap` is a CFMachPortRef passed as an opaque ptr.
    fn CGEventTapEnable(tap: *const c_void, enable: bool);
    // Live modifier-flag state for the whole session, independent of any event.
    // After the OS disables the tap we lose the FlagsChanged edges that fired
    // while it was dead, so we read the real state to resync on re-arm.
    fn CGEventSourceFlagsState(state_id: u32) -> u64;
}

// kCGEventSourceStateCombinedSessionState — the state every app sees.
const COMBINED_SESSION_STATE: u32 = 0;

/// Whether this process is trusted for Accessibility. `prompt` triggers the
/// system permission dialog (and adds cetus to the list) when not yet trusted.
pub fn is_trusted(prompt: bool) -> bool {
    unsafe {
        let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
        let value = if prompt {
            CFBoolean::true_value()
        } else {
            CFBoolean::false_value()
        };
        let pairs = [(key.as_CFType(), value.as_CFType())];
        let opts = CFDictionary::from_CFType_pairs(&pairs);
        AXIsProcessTrustedWithOptions(opts.as_concrete_TypeRef())
    }
}

/// Spawn the gesture listener on a dedicated thread. Blocks (inside the thread)
/// until Accessibility is granted, then installs the tap and runs its run loop
/// forever.
pub fn spawn_listener(app: AppHandle, runtime: QuickRuntime) {
    let _ = std::thread::Builder::new()
        .name("cetus-hotkey".into())
        .spawn(move || {
            wait_for_trust(&runtime);
            run_tap(app, runtime);
        });
}

/// Block until Accessibility is granted. The system prompt is only surfaced
/// while the launcher is enabled, so a user who turns it off isn't nagged; we
/// still poll silently so granting access later starts the tap without a
/// restart.
fn wait_for_trust(runtime: &QuickRuntime) {
    let mut prompted = false;
    loop {
        if is_trusted(false) {
            return;
        }
        if runtime.enabled.load(Ordering::Relaxed) && !prompted {
            is_trusted(true); // shows the system dialog once
            prompted = true;
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Double-tap tracker for a single modifier. Used twice: once for ⌘ (the
/// primary launcher gesture) and once for ⌥ (the secondary, no-screenshot
/// trigger). `mod_down` is the tracked modifier, whichever this instance owns.
#[derive(Default)]
struct DoubleState {
    mod_down: bool,
    press_at: Option<Instant>,
    last_tap: Option<Instant>,
    /// A non-modifier key (or an extra modifier) was seen during this hold, so
    /// it's a real shortcut, not a clean tap.
    dirty: bool,
}

fn run_tap(app: AppHandle, runtime: QuickRuntime) {
    let was_both = Cell::new(false);
    let was_both_opt = Cell::new(false);
    let dbl = RefCell::new(DoubleState::default());
    let alt = RefCell::new(DoubleState::default());
    let enabled = runtime.enabled.clone();
    let act_both = runtime.act_both.clone();
    let act_both_opt = runtime.act_both_opt.clone();
    let act_double_cmd = runtime.act_double_cmd.clone();
    let act_double_opt = runtime.act_double_opt.clone();
    let cb_app = app.clone();
    // The OS disables a tap on callback timeout / heavy load / sleep-wake and
    // delivers a TapDisabled* event. We must re-arm it via the mach port, which
    // we only have *after* the tap is built — share it through this cell, set
    // below and read inside the callback (same thread, so Rc<Cell> is fine).
    let port: Rc<Cell<*const c_void>> = Rc::new(Cell::new(std::ptr::null()));
    let cb_port = port.clone();

    let tap = CGEventTap::new(
        CGEventTapLocation::Session,
        CGEventTapPlacement::HeadInsertEventTap,
        CGEventTapOptions::ListenOnly,
        vec![CGEventType::FlagsChanged, CGEventType::KeyDown],
        move |_proxy, event_type, event| {
            // Re-arm if the system disabled us — do this regardless of the
            // enabled toggle so the tap survives for when it's switched back on.
            if matches!(
                event_type,
                CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
            ) {
                let p = cb_port.get();
                if !p.is_null() {
                    unsafe { CGEventTapEnable(p, true) };
                }
                let bits = unsafe { CGEventSourceFlagsState(COMBINED_SESSION_STATE) };
                *dbl.borrow_mut() = DoubleState::default();
                *alt.borrow_mut() = DoubleState::default();
                was_both.set((bits & LCMD != 0) && (bits & RCMD != 0));
                was_both_opt.set((bits & DEV_LALT != 0) && (bits & DEV_RALT != 0));
                tracing::warn!("cetus: event tap was disabled by the OS; re-armed and resynced");
                return None;
            }
            if matches!(event_type, CGEventType::KeyDown) {
                // Feed the screen-context capture's trigger clock (commit /
                // typing-burst timestamps only — see input_signals.rs for the
                // privacy contract). Before the launcher-enabled gate: capture
                // wants these signals even when the launcher gesture is off.
                crate::input_signals::note_key_down(
                    event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE),
                    event.get_flags().bits(),
                );
            }
            if !enabled.load(Ordering::Relaxed) {
                was_both.set(false);
                return None;
            }
            if matches!(event_type, CGEventType::KeyDown) {
                // A real keystroke while ⌘ (or ⌥) is held disqualifies that
                // double-tap — it's a shortcut chord, not a clean tap.
                if dbl.borrow().mod_down {
                    dbl.borrow_mut().dirty = true;
                }
                if alt.borrow().mod_down {
                    alt.borrow_mut().dirty = true;
                }
                return None;
            }

            // FlagsChanged.
            let bits = event.get_flags().bits();
            // Set to the resolved launcher action when a gesture completes.
            let mut fire: Option<u8> = None;

            // Each gesture's action ([`ACT_NONE`] disarms its detector).
            let act_both = act_both.load(Ordering::Relaxed);
            let act_bopt = act_both_opt.load(Ordering::Relaxed);
            let act_dcmd = act_double_cmd.load(Ordering::Relaxed);
            let act_dopt = act_double_opt.load(Ordering::Relaxed);

            // --- both-⌘: rising edge of "left AND right ⌘ held" ---
            let both = (bits & LCMD != 0) && (bits & RCMD != 0);
            if both && !was_both.get() {
                was_both.set(true);
                if act_both != quick::ACT_NONE {
                    fire = Some(act_both);
                }
            } else if !both {
                was_both.set(false);
            }

            // --- both-⌥: rising edge of "left AND right ⌥ held" ---
            let both_opt = (bits & DEV_LALT != 0) && (bits & DEV_RALT != 0);
            if both_opt && !was_both_opt.get() {
                was_both_opt.set(true);
                if act_bopt != quick::ACT_NONE {
                    fire = Some(act_bopt);
                }
            } else if !both_opt {
                was_both_opt.set(false);
            }

            // --- double-tap ⌘ ---
            let cmd_any = (bits & (LCMD | RCMD)) != 0;
            if act_dcmd != quick::ACT_NONE {
                let mut d = dbl.borrow_mut();
                // Holding *both* ⌘ keys is the both-⌘ gesture, not a single-⌘
                // tap — dirty this hold so the two ⌘ gestures can coexist.
                if both {
                    d.dirty = true;
                }
                if cmd_any && !d.mod_down {
                    d.mod_down = true;
                    d.press_at = Some(Instant::now());
                    d.dirty = both;
                } else if !cmd_any && d.mod_down {
                    d.mod_down = false;
                    let brief = d
                        .press_at
                        .map(|t| t.elapsed() < MAX_TAP_HOLD)
                        .unwrap_or(false);
                    if brief && !d.dirty {
                        let now = Instant::now();
                        match d.last_tap.take() {
                            Some(prev) if now.duration_since(prev) < MAX_TAP_GAP => {
                                fire = Some(act_dcmd);
                            }
                            _ => d.last_tap = Some(now),
                        }
                    } else {
                        d.last_tap = None;
                    }
                } else if d.mod_down {
                    // Another modifier toggled while ⌘ held — not a clean tap.
                    d.dirty = true;
                }
            }

            // --- double-tap right ⌥ ---
            if act_dopt != quick::ACT_NONE {
                let alt_any = (bits & DEV_RALT) != 0;
                let mut a = alt.borrow_mut();
                // Holding *both* ⌥ keys is the both-⌥ gesture, not a single-⌥
                // tap — dirty this hold so the two ⌥ gestures can coexist.
                if both_opt {
                    a.dirty = true;
                }
                if alt_any && !a.mod_down {
                    a.mod_down = true;
                    a.press_at = Some(Instant::now());
                    a.dirty = both_opt;
                } else if !alt_any && a.mod_down {
                    a.mod_down = false;
                    let brief = a
                        .press_at
                        .map(|t| t.elapsed() < MAX_TAP_HOLD)
                        .unwrap_or(false);
                    if brief && !a.dirty {
                        let now = Instant::now();
                        match a.last_tap.take() {
                            Some(prev) if now.duration_since(prev) < MAX_TAP_GAP => {
                                fire = Some(act_dopt);
                            }
                            _ => a.last_tap = Some(now),
                        }
                    } else {
                        a.last_tap = None;
                    }
                } else if a.mod_down {
                    a.dirty = true;
                }
            }

            if let Some(action) = fire {
                trigger(&cb_app, action);
            }
            None
        },
    );

    let tap = match tap {
        Ok(t) => t,
        Err(_) => {
            tracing::warn!("cetus: failed to create CGEventTap (Accessibility?)");
            return;
        }
    };

    let source = match tap.mach_port.create_runloop_source(0) {
        Ok(s) => s,
        Err(_) => {
            tracing::warn!("cetus: failed to create run loop source for event tap");
            return;
        }
    };
    // Hand the callback the mach port so it can re-arm the tap on disable.
    port.set(tap.mach_port.as_concrete_TypeRef() as *const c_void);
    let current = CFRunLoop::get_current();
    unsafe {
        current.add_source(&source, kCFRunLoopCommonModes);
    }
    tap.enable();
    tracing::info!("cetus: launcher gesture listener active");
    CFRunLoop::run_current();
}

fn trigger(app: &AppHandle, action: u8) {
    let app = app.clone();
    host::async_runtime::spawn(async move {
        if action == quick::ACT_SHOT {
            // Contextful mode goes through region-select first: drag to snip,
            // click for the full screen, Esc to cancel.
            crate::snip::begin(&app).await;
        } else {
            quick::open_panel(&app, false).await;
        }
    });
}
