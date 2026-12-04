import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  installMainWindowFocusGuard,
  registerComposerAutofocus,
} from "./composer-autofocus.ts";

const GLOBALS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "requestAnimationFrame",
  "performance",
];

let originals;
let now;
let rafQueue;
let winListeners;
let docListeners;
let hasFocus;
let activeEl;
let queryMap;
let queryAllMap;
let cleanups;

class FakeElement {
  constructor(tagName, opts = {}) {
    this.tagName = tagName.toUpperCase();
    this.isConnected = opts.isConnected ?? true;
    this.disabled = opts.disabled ?? false;
    this.isContentEditable = opts.isContentEditable ?? false;
    this._rect = opts.rect ?? {
      left: 10,
      top: 10,
      right: 100,
      bottom: 40,
      width: 90,
      height: 30,
    };
    this._closest = opts.closest ?? (() => null);
    this._contains = opts.contains ?? ((n) => n === this);
    this.parentNode = opts.parentNode ?? null;
    this.focusCalls = 0;
    this.blurCalls = 0;
  }
  getClientRects() {
    return this._rect.width > 0 && this._rect.height > 0 ? [this._rect] : [];
  }
  getBoundingClientRect() {
    return this._rect;
  }
  closest(sel) {
    return this._closest(sel);
  }
  contains(node) {
    return this._contains(node);
  }
  focus() {
    this.focusCalls++;
    activeEl = this;
    dispatchFocusIn(this);
  }
  blur() {
    this.blurCalls++;
    if (activeEl === this) activeEl = document.body;
  }
}

class FakeHTMLElement extends FakeElement {}

function addListener(map, type, fn, capture = false) {
  const key = `${type}:${capture ? "1" : "0"}`;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(fn);
}

function removeListener(map, type, fn, capture = false) {
  const key = `${type}:${capture ? "1" : "0"}`;
  map.get(key)?.delete(fn);
}

function fire(map, type, event, capture = false) {
  const key = `${type}:${capture ? "1" : "0"}`;
  for (const fn of [...(map.get(key) ?? [])]) fn(event);
}

function dispatchWindowEvent(type, extra = {}) {
  let stopped = false;
  const event = {
    type,
    stopPropagation() {
      stopped = true;
    },
    preventDefault() {},
    ...extra,
  };
  fire(winListeners, type, event, true);
  if (!stopped) fire(winListeners, type, event, false);
  return { event, stopped };
}

function dispatchFocusIn(target) {
  let stopped = false;
  const event = {
    type: "focusin",
    target,
    stopPropagation() {
      stopped = true;
    },
  };
  // Window capture runs before React's root focusin delegation.
  fire(winListeners, "focusin", event, true);
  if (!stopped) {
    fire(docListeners, "focusin", event, true);
    fire(docListeners, "focusin", event, false);
    fire(winListeners, "focusin", event, false);
  }
  return { stopped };
}

function flushRaf() {
  const pending = rafQueue.splice(0);
  for (const cb of pending) cb(now);
}

beforeEach(() => {
  originals = GLOBALS.map((k) =>
    Object.getOwnPropertyDescriptor(globalThis, k),
  );
  now = 1000;
  rafQueue = [];
  winListeners = new Map();
  docListeners = new Map();
  hasFocus = true;
  queryMap = new Map();
  queryAllMap = new Map();
  cleanups = [];

  const body = new FakeHTMLElement("body");
  activeEl = body;

  const values = {
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    performance: { now: () => now },
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: (t, fn, c) => addListener(winListeners, t, fn, !!c),
      removeEventListener: (t, fn, c) =>
        removeListener(winListeners, t, fn, !!c),
      getSelection: () => null,
    },
    document: {
      body,
      get activeElement() {
        return activeEl;
      },
      hasFocus: () => hasFocus,
      querySelector: (sel) => queryMap.get(sel) ?? null,
      querySelectorAll: (sel) => queryAllMap.get(sel) ?? [],
      addEventListener: (t, fn, c) => addListener(docListeners, t, fn, !!c),
      removeEventListener: (t, fn, c) =>
        removeListener(docListeners, t, fn, !!c),
    },
  };

  for (const key of GLOBALS) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: values[key],
    });
  }
});

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  GLOBALS.forEach((key, i) => {
    if (originals[i]) Object.defineProperty(globalThis, key, originals[i]);
    else delete globalThis[key];
  });
});

function track(fn) {
  cleanups.push(fn);
  return fn;
}

describe("composer-autofocus window activation guard", () => {
  test("intercepts Chromium SetInitialFocus on toggle-sidebar button and redirects to composer", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    // Window blurs while nothing is focused, then is summoned via global hotkey.
    activeEl = document.body;
    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");

    // Chromium fires SetInitialFocus(false) on the first tabbable DOM button.
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);

    expect(stopped).toBe(true);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.focusCalls).toBe(1);

    unregComposer();
    unregGuard();
  });

  test("intercepts SetInitialFocus even when focusin arrives right before window focus", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    activeEl = textarea;
    hasFocus = false;
    dispatchWindowEvent("blur");

    // SetInitialFocus arrives before window "focus".
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);

    expect(stopped).toBe(true);
    expect(document.activeElement).toBe(textarea);

    hasFocus = true;
    dispatchWindowEvent("focus");
    flushRaf();
    expect(document.activeElement).toBe(textarea);

    unregComposer();
    unregGuard();
  });

  test("restores previous editable element (e.g. terminal) instead of composer", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const xtermInput = new FakeHTMLElement("textarea", {
      closest: (sel) => (sel === ".xterm" ? {} : null),
    });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    activeEl = xtermInput;
    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);

    expect(stopped).toBe(true);
    expect(document.activeElement).toBe(xtermInput);
    expect(textarea.focusCalls).toBe(0);

    unregComposer();
    unregGuard();
  });

  test("blurs bogus initial focus on views with no composer (Board / Automations)", () => {
    const sidebarBtn = new FakeHTMLElement("button");
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    activeEl = document.body;
    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);

    expect(stopped).toBe(true);
    expect(sidebarBtn.blurCalls).toBe(1);
    expect(document.activeElement).toBe(document.body);

    unregGuard();
  });

  test("ignores lingering modifier keydown from summon hotkey", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    activeEl = document.body;
    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");
    // Replayed Meta keydown from holding Cmd in the summon hotkey.
    dispatchWindowEvent("keydown", { key: "Meta", metaKey: true });

    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);
    expect(stopped).toBe(true);
    expect(document.activeElement).toBe(textarea);

    unregComposer();
    unregGuard();
  });

  test("preserves intentional Tab focus onto the sidebar toggle button", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    hasFocus = false;
    dispatchWindowEvent("blur");
    hasFocus = true;
    dispatchWindowEvent("focus");

    // User intentionally presses Tab right after summoning.
    dispatchWindowEvent("keydown", { key: "Tab" });
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);

    expect(stopped).toBe(false);
    expect(document.activeElement).toBe(sidebarBtn);

    flushRaf();
    expect(document.activeElement).toBe(sidebarBtn);

    unregComposer();
    unregGuard();
  });

  test("preserves direct mouse click on the sidebar toggle button in an unfocused window", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const sidebarBtn = new FakeHTMLElement("button");
    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");
    dispatchWindowEvent("pointerdown", { button: 0, clientX: 20, clientY: 20 });
    activeEl = sidebarBtn;
    const { stopped } = dispatchFocusIn(sidebarBtn);
    dispatchWindowEvent("pointerup");

    expect(stopped).toBe(false);
    expect(document.activeElement).toBe(sidebarBtn);

    flushRaf();
    expect(document.activeElement).toBe(sidebarBtn);

    unregComposer();
    unregGuard();
  });

  test("does not steal focus into a composer hidden behind a window overlay (Settings)", () => {
    const root = new FakeHTMLElement("div");
    const textarea = new FakeHTMLElement("textarea", { parentNode: root });
    const backBtn = new FakeHTMLElement("button");
    const settingsOverlay = new FakeHTMLElement("div", {
      contains: (n) => n === backBtn,
    });
    queryMap.set("[data-window-overlay]:not(.hidden)", settingsOverlay);

    const unregComposer = track(registerComposerAutofocus({
      root,
      textarea: () => textarea,
      enabled: () => true,
    }));
    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    activeEl = document.body;
    hasFocus = false;
    dispatchWindowEvent("blur");

    hasFocus = true;
    dispatchWindowEvent("focus");
    activeEl = backBtn;
    const { stopped } = dispatchFocusIn(backBtn);

    expect(stopped).toBe(true);
    expect(backBtn.blurCalls).toBe(1);
    expect(textarea.focusCalls).toBe(0);

    unregComposer();
    unregGuard();
  });

  test("leaves modal dialog focus untouched", () => {
    const dialogBtn = new FakeHTMLElement("button");
    const dialog = new FakeHTMLElement("div", {
      contains: (n) => n === dialogBtn,
    });
    queryAllMap.set(
      "[role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']",
      [dialog],
    );

    const unregGuard = track(installMainWindowFocusGuard());
    flushRaf();

    hasFocus = false;
    dispatchWindowEvent("blur");
    hasFocus = true;
    dispatchWindowEvent("focus");

    activeEl = dialogBtn;
    const { stopped } = dispatchFocusIn(dialogBtn);
    expect(stopped).toBe(false);
    expect(document.activeElement).toBe(dialogBtn);

    unregGuard();
  });
});
