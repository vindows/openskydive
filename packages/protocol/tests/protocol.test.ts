import { describe, expect, it } from "vitest";
import {
  ActionSchema,
  ClientToDaemonMessageSchema,
  ConfirmationRequestSchema,
  DaemonToClientMessageSchema,
  OverlayAnnotationSchema,
  ScreenSnapshotSchema,
  type AgentAction,
  type ClientToDaemonMessage,
  type ConfirmationRequest,
  type DaemonToClientMessage,
  type OverlayAnnotation,
  type ScreenSnapshot,
} from "../src/index.js";

function makeValidSnapshot(): ScreenSnapshot {
  return ScreenSnapshotSchema.parse({
    frameId: "frame-001",
    timestampMs: 1734290000000,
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
    activeWindowTitle: "OpenSkydive Console",
    activeUrl: "https://example.com/app",
    imageBase64: "iVBORw0KGgoAAAANSUhEUg==",
    imageMimeType: "image/png",
    imageWidthPx: 2880,
    imageHeightPx: 1800,
    redactedBundles: [],
    axNodes: [
      {
        id: "btn-1",
        role: "AXButton",
        title: "Continue",
        value: "ready",
        description: "Primary action button",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 200, width: 120, height: 36 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
    changedTileRatio: 0.25,
    settled: true,
  });
}

function makeValidAnnotation(): OverlayAnnotation {
  return OverlayAnnotationSchema.parse({
    id: "ann-1",
    kind: "checklist",
    x: 40,
    y: 60,
    width: 280,
    height: 160,
    text: "Steps",
    items: [
      { id: "step-1", text: "Locate button", checked: true },
      { id: "step-2", text: "Click button", checked: false },
    ],
    color: "#3B82F6",
    backgroundColor: "#0F172A",
    ttlMs: 5000,
    dismissible: true,
  });
}

function roundTrip<T>(schema: { parse: (input: unknown) => T }, value: unknown): T {
  const first = schema.parse(value);
  const serialized = JSON.parse(JSON.stringify(first)) as unknown;
  const second = schema.parse(serialized);
  expect(second).toEqual(first);
  return second;
}

describe("@openskydive/protocol Zod schemas", () => {
  it("round-trips ScreenSnapshotSchema with full fields and defaults", () => {
    const full = makeValidSnapshot();
    const parsedFull = roundTrip(ScreenSnapshotSchema, full);
    expect(parsedFull.frameId).toBe("frame-001");
    expect(parsedFull.axNodes).toHaveLength(1);

    const minimal = roundTrip(ScreenSnapshotSchema, {
      frameId: "frame-min",
      timestampMs: 1734290000100,
      display: {
        id: "primary",
        widthPoints: 1280,
        heightPoints: 800,
        frame: { x: 0, y: 0, width: 1280, height: 800 },
      },
      activeAppBundleId: "com.apple.finder",
      activeAppName: "Finder",
    });

    expect(minimal.display.scaleFactor).toBe(1);
    expect(minimal.display.isCursorScreen).toBe(false);
    expect(minimal.activeWindowTitle).toBe("");
    expect(minimal.imageMimeType).toBe("image/jpeg");
    expect(minimal.redactedBundles).toEqual([]);
    expect(minimal.axNodes).toEqual([]);
    expect(minimal.settled).toBe(true);

    expect(
      ScreenSnapshotSchema.safeParse({
        ...minimal,
        changedTileRatio: 1.5,
      }).success,
    ).toBe(false);
  });

  it("round-trips every ActionSchema variant and rejects invalid actions", () => {
    const actions: AgentAction[] = [
      { type: "click", x: 100, y: 200, button: "left", clicks: 2, axNodeId: "btn-1", label: "Save", speed: "fast" },
      { type: "move", x: 320, y: 240, speed: "deliberate" },
      { type: "drag", fromX: 10, fromY: 20, toX: 300, toY: 400, speed: "balanced" },
      { type: "scroll", x: 500, y: 400, deltaX: 0, deltaY: -240 },
      { type: "type", text: "hello world", submit: true, axNodeId: "txt-1" },
      { type: "hotkey", keys: ["Meta", "s"] },
      { type: "focus_app", appName: "Mail", bundleId: "com.apple.mail" },
      { type: "open_url", url: "https://openskydive.dev/docs" },
      { type: "shell", command: "ls -la", cwd: "/tmp" },
      { type: "applescript", script: 'tell application "Finder" to activate' },
      { type: "wait", ms: 150 },
      { type: "annotate", annotation: makeValidAnnotation() },
      { type: "speak", text: "Done saving draft." },
      { type: "done", summary: "Completed workflow" },
    ];

    for (const action of actions) {
      const parsed = roundTrip(ActionSchema, action);
      expect(parsed.type).toBe(action.type);
    }

    // Defaults applied on partial click/scroll/type
    const defaultClick = ActionSchema.parse({ type: "click", x: 10, y: 20 });
    expect(defaultClick).toEqual({ type: "click", x: 10, y: 20, button: "left", clicks: 1 });

    // Invalid payloads rejected
    expect(ActionSchema.safeParse({ type: "open_url", url: "not-a-url" }).success).toBe(false);
    expect(ActionSchema.safeParse({ type: "wait", ms: 5 }).success).toBe(false);
    expect(ActionSchema.safeParse({ type: "wait", ms: 20000 }).success).toBe(false);
    expect(ActionSchema.safeParse({ type: "hotkey", keys: [] }).success).toBe(false);
    expect(ActionSchema.safeParse({ type: "unknown_action" }).success).toBe(false);
  });

  it("round-trips OverlayAnnotationSchema for all kinds and defaults", () => {
    const kinds: OverlayAnnotation["kind"][] = [
      "cursor_point",
      "circle",
      "box",
      "arrow",
      "label",
      "checklist",
    ];

    for (const kind of kinds) {
      const parsed = roundTrip(OverlayAnnotationSchema, {
        id: `ann-${kind}`,
        kind,
        x: 50,
        y: 80,
        toX: kind === "arrow" ? 200 : undefined,
        toY: kind === "arrow" ? 180 : undefined,
        text: `Annotation ${kind}`,
      });
      expect(parsed.kind).toBe(kind);
      expect(parsed.color).toBe("#3B82F6");
      expect(parsed.dismissible).toBe(true);
    }

    expect(
      OverlayAnnotationSchema.safeParse({ id: "bad", kind: "polygon", x: 0, y: 0 }).success,
    ).toBe(false);
  });

  it("round-trips ConfirmationRequestSchema with safety metadata and targetPoint", () => {
    const request: ConfirmationRequest = {
      confirmationId: "conf-123",
      turnId: 7,
      action: { type: "click", x: 450, y: 380, button: "left", clicks: 1, axNodeId: "send-btn", label: "Send" },
      safety: {
        risk: "high",
        requiresConfirmation: true,
        reason: 'External communication action detected on target "Send"',
        category: "external_comm",
        targetFingerprint: "a".repeat(64),
      },
      targetPoint: { x: 450, y: 380 },
      activeAppBundleId: "com.apple.mail",
      activeWindowTitle: "Compose Message",
      createdAtMs: 1734290000500,
    };

    const parsed = roundTrip(ConfirmationRequestSchema, request);
    expect(parsed.confirmationId).toBe("conf-123");
    expect(parsed.safety.category).toBe("external_comm");

    expect(
      ConfirmationRequestSchema.safeParse({
        ...request,
        safety: { ...request.safety, risk: "extreme" },
      }).success,
    ).toBe(false);
  });

  it("round-trips ClientToDaemonMessageSchema including register and all message types", () => {
    const snapshot = makeValidSnapshot();
    const messages: ClientToDaemonMessage[] = [
      { type: "register", role: "actuator" },
      { type: "register", role: "console", clientName: "web-console" },
      { type: "submit_instruction", text: "click Continue", source: "text", snapshot, maxSteps: 8 },
      { type: "frame_update", snapshot },
      {
        type: "audio_chunk",
        pcm16Base64: "AAAA",
        sampleRateHz: 16000,
        transcriptPartial: "click",
        isFinal: false,
        rmsLevel: 0.42,
      },
      { type: "human_takeover", reason: "physical_mouse", timestampMs: 1734290001000 },
      {
        type: "confirmation_response",
        confirmationId: "conf-123",
        approved: true,
        currentActiveAppBundleId: "com.apple.mail",
        currentActiveWindowTitle: "Compose Message",
      },
      {
        type: "action_result",
        turnId: 3,
        actionIndex: 0,
        ok: true,
        snapshotAfter: snapshot,
      },
      { type: "memory_pressure", level: "warning", freeRamMb: 1024 },
      { type: "clear_annotation", annotationId: "ann-1" },
    ];

    for (const msg of messages) {
      const parsed = roundTrip(ClientToDaemonMessageSchema, msg);
      expect(parsed.type).toBe(msg.type);
    }

    expect(
      ClientToDaemonMessageSchema.safeParse({ type: "register", role: "admin" }).success,
    ).toBe(false);
    expect(
      ClientToDaemonMessageSchema.safeParse({ type: "submit_instruction", text: "hi", maxSteps: 99 }).success,
    ).toBe(false);
  });

  it("round-trips DaemonToClientMessageSchema including frame_update and all message types", () => {
    const snapshot = makeValidSnapshot();
    const annotation = makeValidAnnotation();
    const messages: DaemonToClientMessage[] = [
      { type: "frame_update", snapshot },
      { type: "turn_started", turnId: 1, instruction: "click Continue" },
      {
        type: "execute_actions",
        turnId: 1,
        tier: "tier0_deterministic",
        actions: [
          { type: "click", x: 160, y: 218, button: "left", clicks: 1, axNodeId: "btn-1" },
          { type: "speak", text: "Clicked Continue" },
        ],
      },
      {
        type: "request_confirmation",
        confirmation: {
          confirmationId: "conf-456",
          turnId: 2,
          action: { type: "shell", command: "rm -rf /tmp/test" },
          safety: {
            risk: "high",
            requiresConfirmation: true,
            reason: "Dangerous shell pattern detected (rm -rf)",
            category: "shell_danger",
            targetFingerprint: "b".repeat(64),
          },
          activeAppBundleId: "com.apple.Terminal",
          activeWindowTitle: "zsh",
          createdAtMs: 1734290002000,
        },
      },
      { type: "overlay_update", annotations: [annotation] },
      {
        type: "telemetry",
        step: {
          turnId: 1,
          stepIndex: 0,
          tier: "tier0_deterministic",
          provider: "tier0",
          model: "deterministic:ax_click",
          latencyMs: 1.2,
          costUsdEstimate: 0,
          action: { type: "click", x: 160, y: 218, button: "left", clicks: 1 },
          status: "executed",
          timestampMs: 1734290002100,
        },
      },
      {
        type: "status",
        state: "acting",
        turnId: 1,
        message: "Executing click",
        localModelsEnabled: true,
      },
      {
        type: "turn_completed",
        turnId: 1,
        status: "completed",
        summary: "Clicked Continue",
        totalLatencyMs: 42,
        stepsExecuted: 1,
      },
    ];

    for (const msg of messages) {
      const parsed = roundTrip(DaemonToClientMessageSchema, msg);
      expect(parsed.type).toBe(msg.type);
    }

    expect(
      DaemonToClientMessageSchema.safeParse({ type: "status", state: "bogus" }).success,
    ).toBe(false);
    expect(
      DaemonToClientMessageSchema.safeParse({ type: "frame_update" }).success,
    ).toBe(false);
  });
});
