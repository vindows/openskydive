import type { ScreenSnapshot } from "@openskydive/protocol";
import { describe, expect, it } from "vitest";
import { matchTier0 } from "../src/engine/tier0.js";

function makeSnapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    frameId: "frame-1",
    timestampMs: Date.now(),
    display: {
      id: "display-1",
      widthPoints: 1440,
      heightPoints: 900,
      scaleFactor: 2,
      frame: { x: 0, y: 0, width: 1440, height: 900 },
      isCursorScreen: true,
    },
    activeAppBundleId: "com.apple.Safari",
    activeAppName: "Safari",
    activeWindowTitle: "OpenSkydive Demo",
    imageMimeType: "image/jpeg",
    redactedBundles: [],
    settled: true,
    axNodes: [
      {
        id: "btn-submit",
        role: "AXButton",
        title: "Submit Form",
        enabled: true,
        focused: false,
        bounds: { x: 200, y: 300, width: 120, height: 40 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "chk-remember",
        role: "AXCheckBox",
        title: "Remember me",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 250, width: 20, height: 20 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "link-settings",
        role: "AXLink",
        title: "Account Settings",
        enabled: true,
        focused: false,
        bounds: { x: 400, y: 50, width: 100, height: 24 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "btn-disabled",
        role: "AXButton",
        title: "Disabled Action",
        enabled: false,
        focused: false,
        bounds: { x: 500, y: 500, width: 80, height: 30 },
        actions: [],
        source: "ax",
      },
    ],
    ...overrides,
  };
}

describe("Tier 0 deterministic fast-path", () => {
  it("matches exact AX button clicks in under 50ms with center coordinates", () => {
    const match = matchTier0("click Submit Form", makeSnapshot());
    expect(match).not.toBeNull();
    expect(match?.rule).toBe("ax_click");
    expect(match?.latencyMs).toBeLessThan(50);
    expect(match?.actions).toHaveLength(1);
    expect(match?.actions[0]).toMatchObject({
      type: "click",
      x: 260,
      y: 320,
      axNodeId: "btn-submit",
      button: "left",
      clicks: 1,
    });
  });

  it("matches fuzzy AX labels and skips disabled nodes", () => {
    const fuzzy = matchTier0("click Acount Setings link", makeSnapshot());
    expect(fuzzy).not.toBeNull();
    expect(fuzzy?.matchedNode?.id).toBe("link-settings");

    const disabled = matchTier0("click Disabled Action", makeSnapshot());
    expect(disabled).toBeNull();
  });

  it("handles app switching with known bundle IDs", () => {
    const match = matchTier0("switch to Mail", makeSnapshot());
    expect(match).not.toBeNull();
    expect(match?.rule).toBe("focus_app");
    expect(match?.actions[0]).toEqual({
      type: "focus_app",
      appName: "Mail",
      bundleId: "com.apple.mail",
    });

    const remindersMatch = matchTier0("open Apple Reminders", makeSnapshot());
    expect(remindersMatch).not.toBeNull();
    expect(remindersMatch?.rule).toBe("focus_app");
    expect(remindersMatch?.actions[0]).toEqual({
      type: "focus_app",
      appName: "Reminders",
      bundleId: "com.apple.reminders",
    });

    const politeReminders = matchTier0("Can you open the Apple reminders app?", makeSnapshot());
    expect(politeReminders).not.toBeNull();
    expect(politeReminders?.rule).toBe("focus_app");
    expect(politeReminders?.actions[0]).toEqual({
      type: "focus_app",
      appName: "Reminders",
      bundleId: "com.apple.reminders",
    });
  });

  it("never false-matches single-char shortcut badges like ⌘N against visual questions", () => {
    const snap = makeSnapshot({
      axNodes: [
        {
          id: "btn-new-chat",
          role: "AXButton",
          title: "",
          description: "⌘N",
          enabled: true,
          focused: false,
          bounds: { x: 40, y: 120, width: 160, height: 32 },
          actions: ["AXPress"],
          source: "ax",
        },
      ],
    });
    expect(matchTier0("What what do you see on the screen?", snap)).toBeNull();
  });

  it("handles URL opening and normalizes bare domains", () => {
    const match = matchTier0("go to github.com/openskydive", makeSnapshot());
    expect(match).not.toBeNull();
    expect(match?.rule).toBe("open_url");
    expect(match?.actions[0]).toEqual({
      type: "open_url",
      url: "https://github.com/openskydive",
    });
  });

  it("maps common hotkeys for macOS and Linux", () => {
    const macSave = matchTier0("save", makeSnapshot(), { platform: "darwin" });
    expect(macSave?.rule).toBe("hotkey");
    expect(macSave?.actions[0]).toEqual({ type: "hotkey", keys: ["Meta", "s"] });

    const linuxCopy = matchTier0("copy", makeSnapshot(), { platform: "linux" });
    expect(linuxCopy?.rule).toBe("hotkey");
    expect(linuxCopy?.actions[0]).toEqual({ type: "hotkey", keys: ["Control", "c"] });
  });

  it("maps directional scroll commands deterministically at display center", () => {
    const down = matchTier0("scroll down", makeSnapshot());
    expect(down).not.toBeNull();
    expect(down?.rule).toBe("scroll");
    expect(down?.actions[0]).toEqual({
      type: "scroll",
      x: 720,
      y: 450,
      deltaX: 0,
      deltaY: 300,
    });

    const politeUp = matchTier0("Can you scroll up a bit?", makeSnapshot());
    expect(politeUp?.rule).toBe("scroll");
    expect(politeUp?.actions[0]).toEqual({
      type: "scroll",
      x: 720,
      y: 450,
      deltaX: 0,
      deltaY: -300,
    });
  });

  it("returns null for multi-step or open-ended instructions so Tier 1/2 take over", () => {
    const snap = makeSnapshot();
    expect(matchTier0("compose email to bob@example.com subject Hi body Hello and send", snap)).toBeNull();
    expect(matchTier0("add task Buy groceries", snap)).toBeNull();
    expect(matchTier0("type hello into search box", snap)).toBeNull();
    expect(matchTier0("what is currently on my screen?", snap)).toBeNull();
  });
});
