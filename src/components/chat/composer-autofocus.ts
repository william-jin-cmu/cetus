/**
 * Click-to-focus for composers: a plain click on non-interactive chrome
 * (message text, empty pane space, headers, the sidebar's blank area) drops
 * the caret back into the nearest composer, and so does re-activating the
 * window with nothing focused. Interactive targets (buttons, links, fields,
 * terminals, editors), text selections, drags and anything layered on top
 * (dialogs, menus, popovers) are left alone.
 *
 * Several composers can be mounted at once (Threads: feed + docked thread),
 * so one shared listener picks the composer closest in the DOM to the click,
 * breaking ties toward the one the user typed in last.
 *
 * Typing `/` outside a field also jumps into a composer: the most recently
 * mounted one, so an open thread beats the feed behind it.
 */

import { FOCUS_TRIGGER_CHARS } from "@/components/chat/composer-utils";

type Entry = {
  root: HTMLElement;
  textarea: () => HTMLTextAreaElement | null;
  enabled: () => boolean;
  /** Called when a trigger key (`/`) is about to land focus in this composer. */
  onTrigger?: () => void;
};

const entries = new Set<Entry>();
let lastFocused: Entry | null = null;
let teardown: (() => void) | null = null;
let subscribers = 0;
let bareKey = false;

// When a hidden/background Electron window is summoned on macOS (global hotkey,
// Dock, Cmd+Tab), AppKit key-view traversal can trigger Chromium's
// SetInitialFocus(false), which moves focus to the very first tabbable element
// in DOM (the sidebar toggle button) with :focus-visible and opens its tooltip.
// Keep an activation window right after focus regain to intercept that
// unsolicited focus; any pointerdown or Tab keydown cancels it immediately.
const ACTIVATION_WINDOW_MS = 250;

/** True when the latest user input was an unmodified key pressed outside a
 *  field — keyboard navigation (Threads' J/K) that focus must not hijack. */
export function lastInputWasBareKey(): boolean {
  return bareKey;
}

/** Targets that own the click themselves. `[tabindex="-1"]` scrollers are
 *  deliberately not listed — clicking blank scroll space should refocus. */
const INTERACTIVE = [
  "a[href]",
  "button",
  "input",
  "textarea",
  "select",
  "label",
  "summary",
  "video",
  "audio",
  "iframe",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='option']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[role='slider']",
  "[role='textbox']",
  "[role='combobox']",
  "[role='listbox']",
  "[role='separator']",
  "[tabindex]:not([tabindex='-1'])",
  "[data-no-composer-focus]",
  ".xterm",
  ".cm-editor",
  ".monaco-editor",
].join(",");

/** Anything floating above the page: while one is open a click is about
 *  dismissing it, and Radix hands focus back to its trigger. Passive tooltips
 *  also mount in a popper wrapper, so exclude them. */
const OVERLAY =
  "[data-radix-popper-content-wrapper]:not(:has([data-slot='tooltip-content'])), [role='menu'][data-state='open'], [role='alertdialog'][data-state='open']";

const MODAL =
  "[role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']";

const WINDOW_OVERLAY = "[data-window-overlay]:not(.hidden)";

function isEditable(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    el.isContentEditable ||
    !!el.closest(".xterm")
  );
}

function isInViewport(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  return (
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight
  );
}

function isInsideTopModal(el: HTMLElement): boolean {
  const modals = document.querySelectorAll<HTMLElement>(MODAL);
  const top = modals[modals.length - 1];
  return !!top && top.contains(el);
}

function isCoveredByModalOrOverlay(el: HTMLElement): boolean {
  const windowOverlay = document.querySelector<HTMLElement>(WINDOW_OVERLAY);
  if (windowOverlay && !windowOverlay.contains(el)) return true;
  const modals = document.querySelectorAll<HTMLElement>(MODAL);
  const top = modals[modals.length - 1];
  return !!top && !top.contains(el);
}

function usable(entry: Entry): HTMLTextAreaElement | null {
  const ta = entry.textarea();
  if (!ta || !entry.enabled() || ta.disabled || !ta.isConnected) return null;
  if (ta.getClientRects().length === 0) return null;
  // Full-window overlays (Settings, Screen History) cover the shell underneath.
  const windowOverlay = document.querySelector<HTMLElement>(WINDOW_OVERLAY);
  if (windowOverlay && !windowOverlay.contains(entry.root)) return null;
  // Respect modal layering: with a dialog open only a composer inside the
  // topmost one qualifies; without one, composers inside dialogs don't.
  const dialogs = document.querySelectorAll<HTMLElement>(
    "[role='dialog'][data-state='open']",
  );
  const top = dialogs[dialogs.length - 1];
  if (top ? !top.contains(entry.root) : entry.root.closest("[role='dialog']"))
    return null;
  return ta;
}

function depth(node: Node | null): number {
  let d = 0;
  for (let n = node; n; n = n.parentNode) d++;
  return d;
}

/** Depth of the deepest common ancestor of `a` and `b` — larger = closer. */
function closeness(a: Node, b: Node): number {
  for (let n: Node | null = a; n; n = n.parentNode) {
    if (n.contains(b)) return depth(n);
  }
  return 0;
}

function pick(near: Node | null): HTMLTextAreaElement | null {
  let best: { entry: Entry; ta: HTMLTextAreaElement; score: number } | null =
    null;
  for (const entry of entries) {
    const ta = usable(entry);
    if (!ta) continue;
    const score = near ? closeness(entry.root, near) : 0;
    if (
      !best ||
      score > best.score ||
      (score === best.score && entry === lastFocused)
    )
      best = { entry, ta, score };
  }
  return best?.ta ?? null;
}

/** The newest usable composer — the one mounted last (a docked thread over
 *  the Threads feed). */
function newest(): { entry: Entry; ta: HTMLTextAreaElement } | null {
  let found: { entry: Entry; ta: HTMLTextAreaElement } | null = null;
  for (const entry of entries) {
    const ta = usable(entry);
    if (ta) found = { entry, ta };
  }
  return found;
}

function focus(ta: HTMLTextAreaElement) {
  if (document.activeElement === ta) return;
  // A textarea keeps its caret across blur, so this resumes where the user
  // left off.
  ta.focus({ preventScroll: true });
}

function install() {
  let down: { x: number; y: number } | null = null;
  let windowFocused =
    typeof document !== "undefined" ? document.hasFocus() : true;
  let activeBeforeBlur: HTMLElement | null = null;
  let activatingUntil = windowFocused
    ? performance.now() + ACTIVATION_WINDOW_MS
    : 0;
  let userFocusIntent = false;
  let pointerDown = false;
  let redirecting = false;

  const shouldSuppressActivationFocus = (target: HTMLElement): boolean => {
    if (isEditable(target)) return false;
    if (isInsideTopModal(target)) return false;
    if (document.querySelector(OVERLAY)) return false;
    if (target === activeBeforeBlur && isInViewport(target)) return false;
    return true;
  };

  const redirectActivationFocus = (unwanted: HTMLElement | null) => {
    redirecting = true;
    try {
      if (
        activeBeforeBlur &&
        activeBeforeBlur !== unwanted &&
        activeBeforeBlur.isConnected &&
        isEditable(activeBeforeBlur) &&
        !(activeBeforeBlur as HTMLInputElement).disabled &&
        activeBeforeBlur.getClientRects().length > 0 &&
        !isCoveredByModalOrOverlay(activeBeforeBlur)
      ) {
        activeBeforeBlur.focus({ preventScroll: true });
        return;
      }
      const ta = pick(null);
      if (ta) {
        focus(ta);
        return;
      }
      unwanted?.blur();
    } finally {
      redirecting = false;
    }
  };

  const settleActivationFocus = () => {
    if (userFocusIntent || pointerDown) return;
    if (document.querySelector(OVERLAY)) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      redirectActivationFocus(null);
      return;
    }
    if (
      active instanceof HTMLElement &&
      shouldSuppressActivationFocus(active)
    ) {
      redirectActivationFocus(active);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    bareKey =
      !e.metaKey && !e.ctrlKey && !e.altKey && !isEditable(e.target as Element);
    if (e.key === "Tab") {
      userFocusIntent = true;
      activatingUntil = 0;
    }
  };

  // Bubble phase, so anything that handles the key itself gets first say.
  const onTriggerKey = (e: KeyboardEvent) => {
    if (
      e.defaultPrevented ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.isComposing ||
      !FOCUS_TRIGGER_CHARS.has(e.key) ||
      isEditable(e.target as Element)
    )
      return;
    const target = newest();
    if (!target) return;
    e.preventDefault();
    target.entry.onTrigger?.();
    requestAnimationFrame(() => target.ta.focus({ preventScroll: true }));
  };

  const onPointerDown = (e: PointerEvent) => {
    bareKey = false;
    pointerDown = true;
    userFocusIntent = true;
    activatingUntil = 0;
    down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  };

  const onPointerEnd = () => {
    pointerDown = false;
  };

  const onClick = (e: MouseEvent) => {
    const start = down;
    down = null;
    // detail 0 = keyboard-activated click; leave keyboard users where they are.
    if (e.defaultPrevented || e.button !== 0 || e.detail === 0) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (
      start &&
      Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4
    )
      return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest(INTERACTIVE)) return;
    if (document.querySelector(OVERLAY)) return;
    // A click that just made (or extended) a selection is about copying or
    // quoting it, not typing.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    // Let the click's own handlers settle first; one that moved focus
    // somewhere editable (a rename field, a terminal) wins.
    requestAnimationFrame(() => {
      if (isEditable(document.activeElement)) return;
      if (document.querySelector(OVERLAY)) return;
      const live = window.getSelection();
      if (live && !live.isCollapsed && live.toString().trim()) return;
      const ta = pick(target);
      if (ta) focus(ta);
    });
  };

  const onWindowBlur = () => {
    windowFocused = false;
    activatingUntil = 0;
    userFocusIntent = false;
    pointerDown = false;
    const active = document.activeElement;
    activeBeforeBlur =
      active instanceof HTMLElement && active !== document.body ? active : null;
  };

  // Intercept Chromium's unsolicited SetInitialFocus(false) during window
  // activation before it reaches React's root listener (e.g. Radix Tooltip's
  // onFocus on the first focusable sidebar button).
  const onGuardFocusIn = (e: FocusEvent) => {
    if (redirecting || userFocusIntent || pointerDown) return;
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    const inActivationWindow =
      !windowFocused || performance.now() <= activatingUntil;
    if (!inActivationWindow) return;
    if (!shouldSuppressActivationFocus(target)) return;
    e.stopPropagation();
    redirectActivationFocus(target);
  };

  // Coming back to the window (summon hotkey, Cmd-Tab, Dock, clicking the
  // title bar) restores editable focus or lands in the composer instead of
  // leaving Chromium's initial focus on the first toolbar button.
  const onWindowFocus = () => {
    windowFocused = true;
    if (!pointerDown) {
      userFocusIntent = false;
      activatingUntil = performance.now() + ACTIVATION_WINDOW_MS;
    }
    requestAnimationFrame(settleActivationFocus);
  };

  const onFocusIn = (e: FocusEvent) => {
    for (const entry of entries) {
      if (entry.textarea() === e.target) {
        lastFocused = entry;
        return;
      }
    }
  };

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keydown", onTriggerKey);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", onPointerEnd, true);
  window.addEventListener("pointercancel", onPointerEnd, true);
  window.addEventListener("click", onClick);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("focusin", onGuardFocusIn, true);
  document.addEventListener("focusin", onFocusIn);

  if (windowFocused) {
    requestAnimationFrame(() => {
      if (userFocusIntent || pointerDown) return;
      if (document.querySelector(OVERLAY)) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        shouldSuppressActivationFocus(active)
      ) {
        redirectActivationFocus(active);
      }
    });
  }

  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keydown", onTriggerKey);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("click", onClick);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("focusin", onGuardFocusIn, true);
    document.removeEventListener("focusin", onFocusIn);
  };
}

function acquire(): () => void {
  subscribers++;
  teardown ??= install();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    subscribers = Math.max(0, subscribers - 1);
    if (subscribers === 0) {
      teardown?.();
      teardown = null;
    }
  };
}

/** Keep the window-activation focus guard installed for the lifetime of the
 *  main window, even on views without a mounted composer (Board, Automations). */
export function installMainWindowFocusGuard(): () => void {
  return acquire();
}

/** Register a mounted composer; returns the unregister function. */
export function registerComposerAutofocus(entry: Entry): () => void {
  entries.add(entry);
  const release = acquire();
  return () => {
    entries.delete(entry);
    if (lastFocused === entry) lastFocused = null;
    release();
  };
}
