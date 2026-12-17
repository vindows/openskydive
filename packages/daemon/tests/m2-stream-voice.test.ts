import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentAction,
  DaemonToClientMessage,
  OverlayAnnotation,
  ScreenSnapshot,
} from "@openskydive/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ConfigManager, loadConfigFromEnv } from "../src/config.js";
import { AnnotationManager } from "../src/engine/annotations.js";
import {
  ClaudeCliWorker,
  EscapeHatchRegistry,
  buildSanitizedClaudeEnv,
  escapeAppleScriptString,
} from "../src/engine/escape-hatches.js";
import { FrameStreamEngine, computeChangedTileRatio } from "../src/engine/frame-stream.js";
import { Orchestrator } from "../src/engine/orchestrator.js";
import { VoiceStreamEngine, extractPivotedInstruction } from "../src/engine/voice-stream.js";
import {
  DecisionProviderRouter,
  LocalHeuristicDecisionProvider,
} from "../src/providers/decision.js";
import { OpenAISiwcClient } from "../src/providers/openai-siwc.js";
import { LocalDeterministicPlannerProvider, PlannerProviderRouter } from "../src/providers/planner.js";
import { createDaemonServer, type DaemonServerInstance } from "../src/server.js";

function makeSnapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    frameId: "m2-frame-1",
    timestampMs: Date.now(),
    display: {
      id: "main",
      widthPoints: 1440,
      heightPoints: 900,
      scaleFactor: 1,
      frame: { x: 0, y: 0, width: 1440, height: 900 },
      isCursorScreen: true,
    },
    activeAppBundleId: "com.openskydive.workspace",
    activeAppName: "Workspace",
    activeWindowTitle: "Inbox",
    imageMimeType: "image/jpeg",
    redactedBundles: [],
    settled: true,
    axNodes: [
      {
        id: "tab-tasks",
        role: "AXButton",
        title: "Tasks",
        enabled: true,
        focused: false,
        bounds: { x: 40, y: 40, width: 90, height: 32 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "task-input",
        role: "AXTextField",
        title: "New Task",
        enabled: true,
        focused: false,
        bounds: { x: 160, y: 120, width: 320, height: 36 },
        actions: [],
        source: "ax",
      },
      {
        id: "btn-add-task",
        role: "AXButton",
        title: "Add Task",
        enabled: true,
        focused: false,
        bounds: { x: 500, y: 120, width: 100, height: 36 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "btn-save",
        role: "AXButton",
        title: "Save Draft",
        enabled: true,
        focused: false,
        bounds: { x: 200, y: 260, width: 110, height: 36 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
    ...overrides,
  };
}

function makePatternImageBase64(fillByte: number, byteLen = 1024, mutateFirstBytes = 0): string {
  const buf = Buffer.alloc(byteLen, fillByte);
  for (let i = 0; i < mutateFirstBytes && i < byteLen; i++) {
    buf[i] = (fillByte + 77) & 0xff;
  }
  return buf.toString("base64");
}

function connectWs(url: string): Promise<{ ws: WebSocket; messages: DaemonToClientMessage[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: DaemonToClientMessage[] = [];
    ws.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString("utf-8")) as DaemonToClientMessage);
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });
}

async function waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Milestone 2: FrameStreamEngine", () => {
  it("enforces bounded ring buffer capacity, computes FPS, and slices filmstrip chronologically", () => {
    const stream = new FrameStreamEngine({ capacity: 6 });
    const baseTs = 1_700_000_000_000;

    for (let i = 0; i < 10; i++) {
      stream.ingest(
        makeSnapshot({
          frameId: `f-${i}`,
          timestampMs: baseTs + i * 100, // 10 fps
          imageBase64: makePatternImageBase64(10),
        }),
        baseTs + i * 100,
      );
    }

    const metrics = stream.getMetrics(baseTs + 950);
    expect(metrics.bufferSize).toBe(6);
    expect(metrics.capacity).toBe(6);
    expect(metrics.totalFramesIngested).toBe(10);
    expect(metrics.estimatedFps).toBeCloseTo(10, 1);
    expect(metrics.settled).toBe(true);

    const strip = stream.getFilmstrip(3);
    expect(strip.map((e) => e.snapshot.frameId)).toEqual(["f-7", "f-8", "f-9"]);
  });

  it("computes real changedTileRatio from both visual pixel tiles and AX-node diffs, and fires onSettled + waitForSettle", async () => {
    const settledEvents: ScreenSnapshot[] = [];
    const stream = new FrameStreamEngine({
      capacity: 24,
      settleThreshold: 0.02,
      settleConsecutiveFrames: 2,
      onSettled: (snap) => settledEvents.push(snap),
    });

    const imgA = makePatternImageBase64(0x11, 1024);
    const imgB = makePatternImageBase64(0x11, 1024, 256); // 8 of 32 tiles changed = 0.25

    // Frame 1: initial baseline (settled)
    const f1 = stream.ingest(makeSnapshot({ frameId: "f1", imageBase64: imgA }));
    expect(f1.changedTileRatio).toBe(0);
    expect(f1.settled).toBe(true);

    // Frame 2: visual pixel spike -> unsettled
    const f2 = stream.ingest(makeSnapshot({ frameId: "f2", imageBase64: imgB }));
    expect(f2.changedTileRatio).toBeCloseTo(0.25, 2);
    expect(f2.settled).toBe(false);
    expect(stream.isSettled()).toBe(false);

    // Start waiting for settle before quiet frames arrive
    const waitPromise = stream.waitForSettle(1000);

    // Frame 3: first quiet frame after spike (1 of 2 required)
    const f3 = stream.ingest(makeSnapshot({ frameId: "f3", imageBase64: imgB }));
    expect(f3.changedTileRatio).toBe(0);
    expect(f3.settled).toBe(false);
    expect(settledEvents).toHaveLength(0);

    // Frame 4: second consecutive quiet frame -> settles immediately!
    const f4 = stream.ingest(makeSnapshot({ frameId: "f4", imageBase64: imgB }));
    expect(f4.changedTileRatio).toBe(0);
    expect(f4.settled).toBe(true);

    const waitResult = await waitPromise;
    expect(waitResult.settled).toBe(true);
    expect(waitResult.timedOut).toBe(false);
    expect(waitResult.snapshot?.frameId).toBe("f4");
    expect(waitResult.waitedMs).toBeLessThan(200);
    expect(settledEvents).toHaveLength(1);
    expect(settledEvents[0].frameId).toBe("f4");

    // AX-node diff without image change also registers above threshold
    const axChangedSnap = makeSnapshot({
      frameId: "f5",
      imageBase64: imgB,
      axNodes: makeSnapshot().axNodes.map((n) =>
        n.id === "task-input" ? { ...n, value: "Updated via DOM" } : n,
      ),
    });
    const ratio = computeChangedTileRatio(f4.snapshot, axChangedSnap);
    expect(ratio).toBeGreaterThanOrEqual(0.2);
  });

  it("settles immediately on 1 quiet frame when native shell explicitly provides settled=true and changedTileRatio <= settleThreshold", async () => {
    const settledEvents: ScreenSnapshot[] = [];
    const stream = new FrameStreamEngine({
      capacity: 12,
      settleThreshold: 0.02,
      settleConsecutiveFrames: 2,
      onSettled: (snap) => settledEvents.push(snap),
    });

    // Moving frame explicitly marked unsettled by native SCStreamCaptureEngine
    const moving = stream.ingest(
      makeSnapshot({
        frameId: "native-moving-1",
        changedTileRatio: 0.28,
        settled: false,
      }),
    );
    expect(moving.settled).toBe(false);
    expect(stream.isSettled()).toBe(false);

    const waitPromise = stream.waitForSettle(1000);

    // High ratio with settled=true must NOT falsely settle
    const bogus = stream.ingest(
      makeSnapshot({
        frameId: "native-bogus-2",
        changedTileRatio: 0.15,
        settled: true,
      }),
    );
    expect(bogus.settled).toBe(false);
    expect(settledEvents).toHaveLength(0);

    // Single explicit GPU-verified settled frame (changedTileRatio <= settleThreshold) settles in 1 frame
    const explicitQuiet = stream.ingest(
      makeSnapshot({
        frameId: "native-settled-3",
        changedTileRatio: 0.008,
        settled: true,
      }),
    );
    expect(explicitQuiet.settled).toBe(true);
    expect(stream.isSettled()).toBe(true);
    expect(settledEvents).toHaveLength(1);
    expect(settledEvents[0].frameId).toBe("native-settled-3");

    const waitResult = await waitPromise;
    expect(waitResult.settled).toBe(true);
    expect(waitResult.timedOut).toBe(false);
    expect(waitResult.snapshot?.frameId).toBe("native-settled-3");
  });
});

describe("Milestone 2: VoiceStreamEngine & LocalHeuristicDecisionProvider", () => {
  it("classifies ambient chatter, directed commands, and barge-in pivots accurately in LocalHeuristicDecisionProvider", async () => {
    const heuristic = new LocalHeuristicDecisionProvider();
    const snap = makeSnapshot();

    for (const ambient of [
      "hey Sarah did you see the game",
      "pass the coffee",
      "what's for lunch",
    ]) {
      const res = await heuristic.reflex({ instruction: ambient, snapshot: snap });
      expect(res.addressedToAgent, `ambient: ${ambient}`).toBeLessThan(0.35);
    }

    for (const directed of [
      "click Save Draft",
      "add task 'Ship M2'",
      "compose email to alice@example.com subject Hi body Hello",
      "open mail",
      "switch to tasks",
      "hey skydive open safari",
    ]) {
      const res = await heuristic.reflex({ instruction: directed, snapshot: snap });
      expect(res.addressedToAgent, `directed: ${directed}`).toBeGreaterThanOrEqual(0.9);
    }

    for (const pivot of [
      "wait, stop that and switch to tasks and add task 'Pivoted live'",
      "actually open Notes instead",
      "stop that",
      "change it to Safari",
      "instead click Save Draft",
    ]) {
      const res = await heuristic.reflex({ instruction: pivot, snapshot: snap });
      expect(res.userInterrupted, `pivot: ${pivot}`).toBeGreaterThanOrEqual(0.9);
    }

    expect(
      extractPivotedInstruction(
        "wait, stop that and switch to tasks and add task 'Pivoted live'",
      ),
    ).toBe("switch to tasks and add task 'Pivoted live'");
  });

  it("drops ambient speech in hands_free mode, accepts directed commands, handles partial_voice speculative prep, and executes mid-flight barge-in pivots", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());

    const executed: Array<{ turnId: number; action: AgentAction }> = [];
    let slowFirstTurn = true;

    const orchestrator = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      actionExecutor: async ({ turnId, action, signal }) => {
        if (slowFirstTurn && turnId === 1) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 600);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("Aborted by barge_in"));
              },
              { once: true },
            );
          });
        }
        executed.push({ turnId, action });
        return { ok: true };
      },
    });
    orchestrator.updateSnapshot(makeSnapshot());

    const prewarmed: string[] = [];
    const voice = new VoiceStreamEngine({
      decisionRouter,
      orchestrator,
      initialMode: "hands_free",
      onSpeculativePrep: (hint) => {
        prewarmed.push(hint.target);
      },
    });

    // 1. Hands-free ambient rejection (zero turns started)
    const ambient1 = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.12,
      transcriptPartial: "hey Sarah did you see the game",
      isFinal: true,
    });
    const ambient2 = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.11,
      transcriptPartial: "pass the coffee",
      isFinal: true,
    });
    expect(ambient1.action).toBe("ignored_ambient");
    expect(ambient2.action).toBe("ignored_ambient");
    expect(voice.getMetrics().ignoredAmbientCount).toBe(2);
    expect(orchestrator.getTurnHistory()).toHaveLength(0);

    // 2. Partial voice speculative prep (no actions executed until finalized!)
    const partial = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.25,
      transcriptPartial: "open mail and...",
      isFinal: false,
    });
    expect(partial.action).toBe("speculative_prep");
    expect(partial.speculativePrep?.target).toBe("Mail");
    expect(prewarmed).toEqual(["Mail"]);
    expect(voice.getMetrics().speculativePrepCount).toBe(1);
    expect(voice.getMetrics().lastSpeculativePrep?.target).toBe("Mail");
    expect(executed).toHaveLength(0);

    // 3. Start a slow active turn (Turn 1), then mid-flight barge-in pivot to tasks!
    const slowTurnPromise = orchestrator.submitInstruction({
      text: "click Save Draft",
      source: "voice",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(orchestrator.getActiveTurnId()).toBe(1);

    slowFirstTurn = false;
    const bargeOutcome = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.4,
      transcriptPartial: "wait, stop that and switch to tasks and add task 'Pivoted live'",
      isFinal: true,
    });

    expect(bargeOutcome.action).toBe("barge_in_pivot");
    expect(bargeOutcome.abortedTurnId).toBe(1);
    expect(bargeOutcome.cleanedInstruction).toBe(
      "switch to tasks and add task 'Pivoted live'",
    );
    expect(voice.getMetrics().bargeInCount).toBe(1);

    const abortedTurn = await slowTurnPromise;
    expect(abortedTurn.status).toBe("aborted");

    const pivotedTurn = await bargeOutcome.turnPromise!;
    expect(pivotedTurn.status).toBe("completed");
    expect(pivotedTurn.instruction).toBe("switch to tasks and add task 'Pivoted live'");
    expect(
      executed.some((e) => e.turnId === pivotedTurn.turnId && e.action.type === "type" && e.action.text === "Pivoted live"),
    ).toBe(true);

    // 4. Directed command acceptance in hands_free mode
    const directed = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.3,
      transcriptPartial: "hey skydive, click Save Draft",
      isFinal: true,
    });
    expect(directed.action).toBe("submitted");
    expect(directed.cleanedInstruction).toBe("click Save Draft");
    const directedTurn = await directed.turnPromise!;
    expect(directedTurn.status).toBe("completed");
  });

  it("handles 'Task Board' AX link and /tasks open_url fallback in compound and standalone navigation", async () => {
    const planner = new LocalDeterministicPlannerProvider();

    // 1. Standalone navigation matches expanded hints ("Task Board", "Mail Client", "Canvas Studio", "1Password")
    const navNodesSnap = makeSnapshot({
      activeUrl: "http://127.0.0.1:4800/canvas",
      axNodes: [
        {
          id: "nav-mail",
          role: "link",
          title: "Mail Client",
          enabled: true,
          focused: false,
          bounds: { x: 20, y: 12, width: 90, height: 28 },
          actions: ["press"],
          source: "cdp",
        },
        {
          id: "nav-tasks",
          role: "link",
          title: "Task Board",
          enabled: true,
          focused: false,
          bounds: { x: 120, y: 12, width: 90, height: 28 },
          actions: ["press"],
          source: "cdp",
        },
        {
          id: "nav-vault",
          role: "link",
          title: "1Password",
          enabled: true,
          focused: false,
          bounds: { x: 220, y: 12, width: 90, height: 28 },
          actions: ["press"],
          source: "cdp",
        },
      ],
    });

    const openTasksPlan = await planner.plan({
      instruction: "open tasks",
      snapshot: navNodesSnap,
    });
    expect(openTasksPlan.actions).toHaveLength(1);
    expect(openTasksPlan.actions[0]).toMatchObject({ type: "click", axNodeId: "nav-tasks" });

    const switchMailPlan = await planner.plan({
      instruction: "switch to mail",
      snapshot: navNodesSnap,
    });
    expect(switchMailPlan.actions[0]).toMatchObject({ type: "click", axNodeId: "nav-mail" });

    const openVaultPlan = await planner.plan({
      instruction: "open vault",
      snapshot: navNodesSnap,
    });
    expect(openVaultPlan.actions[0]).toMatchObject({ type: "click", axNodeId: "nav-vault" });

    // 2. When no matching AX nav node exists on an http(s) page, emit open_url instead of no-op focus_app
    const bareCanvasSnap = makeSnapshot({
      activeUrl: "http://127.0.0.1:4800/canvas",
      axNodes: [],
    });

    const openTasksFallback = await planner.plan({
      instruction: "open tasks and add task 'Pivoted live'",
      snapshot: bareCanvasSnap,
    });
    expect(openTasksFallback.actions).toEqual([
      { type: "open_url", url: "http://127.0.0.1:4800/tasks" },
    ]);

    const openMailFallback = await planner.plan({
      instruction: "switch to mail",
      snapshot: bareCanvasSnap,
    });
    expect(openMailFallback.actions).toEqual([
      { type: "open_url", url: "http://127.0.0.1:4800/mail" },
    ]);

    // 3. Full observe-act loop: navigates from /canvas (clicking "Task Board") first, then types & adds task on /tasks
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());

    const tasksPageSnap = makeSnapshot({
      activeUrl: "http://127.0.0.1:4800/tasks",
      activeWindowTitle: "Skydive Tasks — Board",
      axNodes: [
        {
          id: "nav-tasks",
          role: "link",
          title: "Task Board",
          enabled: true,
          focused: false,
          bounds: { x: 120, y: 12, width: 90, height: 28 },
          actions: ["press"],
          source: "cdp",
        },
        {
          id: "task-title",
          role: "textbox",
          title: "Task title",
          enabled: true,
          focused: false,
          bounds: { x: 160, y: 140, width: 420, height: 36 },
          actions: ["focus", "setValue"],
          source: "cdp",
        },
        {
          id: "add-task-btn",
          role: "button",
          title: "Add Task",
          enabled: true,
          focused: false,
          bounds: { x: 600, y: 140, width: 120, height: 36 },
          actions: ["press"],
          source: "cdp",
        },
      ],
    });

    const executed: AgentAction[] = [];
    const orchestrator = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      actionExecutor: async ({ action }) => {
        executed.push(action);
        if (action.type === "click" && action.axNodeId === "nav-tasks") {
          return { ok: true, snapshotAfter: tasksPageSnap };
        }
        return { ok: true };
      },
    });

    const turn = await orchestrator.submitInstruction({
      text: "open tasks and add task 'Pivoted live'",
      snapshot: navNodesSnap,
    });

    expect(turn.status).toBe("completed");
    expect(executed[0]).toMatchObject({ type: "click", axNodeId: "nav-tasks" });
    expect(executed.some((a) => a.type === "type" && a.text === "Pivoted live")).toBe(true);
    expect(executed.some((a) => a.type === "click" && a.axNodeId === "add-task-btn")).toBe(true);

    orchestrator.getAnnotationManager().dispose();
  });

  it("accepts post-barge-in cleaned transcript after recent human_takeover without self-aborting on reflex.userInterrupted", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());

    const executed: Array<{ turnId: number; action: AgentAction }> = [];
    const events: DaemonToClientMessage[] = [];
    let holdFirstTurn = true;

    const tasksSnap = makeSnapshot({
      activeUrl: "http://127.0.0.1:4800/tasks",
      axNodes: [
        {
          id: "task-title",
          role: "textbox",
          title: "Task title",
          enabled: true,
          focused: false,
          bounds: { x: 160, y: 140, width: 420, height: 36 },
          actions: ["focus", "setValue"],
          source: "cdp",
        },
        {
          id: "add-task-btn",
          role: "button",
          title: "Add Task",
          enabled: true,
          focused: false,
          bounds: { x: 600, y: 140, width: 120, height: 36 },
          actions: ["press"],
          source: "cdp",
        },
      ],
    });

    const orchestrator = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      onEvent: (msg) => events.push(msg),
      actionExecutor: async ({ turnId, action, signal }) => {
        if (holdFirstTurn && turnId === 1) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 600);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("Aborted by human_takeover"));
              },
              { once: true },
            );
          });
        }
        executed.push({ turnId, action });
        return { ok: true };
      },
    });
    orchestrator.updateSnapshot(tasksSnap);

    const voice = new VoiceStreamEngine({
      decisionRouter,
      orchestrator,
      initialMode: "hands_free",
    });

    // Start Turn 1, then abort via human_takeover BEFORE final audio chunk arrives (macOS race)
    const turn1Promise = orchestrator.submitInstruction({
      text: "add task 'Old task'",
      source: "voice",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(orchestrator.getActiveTurnId()).toBe(1);

    holdFirstTurn = false;
    orchestrator.abortCurrentTurn("physical_mouse");
    const turn1 = await turn1Promise;
    expect(turn1.status).toBe("aborted");
    expect(orchestrator.getActiveTurnId()).toBeNull();
    expect(voice.getLastVoiceBargeInMs()).not.toBeNull();

    // Final transcript arrives within 2,500 ms AND contains "Wait" inside the task title
    const pivotOutcome = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.45,
      transcriptPartial: "wait, stop that and open tasks and add task 'Wait for CI'",
      isFinal: true,
    });

    expect(pivotOutcome.action).toBe("barge_in_pivot");
    expect(pivotOutcome.cleanedInstruction).toBe("open tasks and add task 'Wait for CI'");
    expect(voice.getMetrics().bargeInCount).toBe(1);

    const pivotedTurn = await pivotOutcome.turnPromise!;
    expect(pivotedTurn.status).toBe("completed");
    expect(
      executed.some(
        (e) => e.turnId === pivotedTurn.turnId && e.action.type === "type" && e.action.text === "Wait for CI",
      ),
    ).toBe(true);

    // Verify ignored_ambient emits idle status event when no turn is active
    events.length = 0;
    const ambientOutcome = await voice.ingestAudioChunk({
      pcm16Base64: "",
      rmsLevel: 0.14,
      transcriptPartial: "pass the coffee",
      isFinal: true,
    });
    expect(ambientOutcome.action).toBe("ignored_ambient");
    expect(
      events.some(
        (e) =>
          e.type === "status" &&
          e.state === "idle" &&
          e.message === "Ignored ambient speech",
      ),
    ).toBe(true);

    orchestrator.getAnnotationManager().dispose();
  });
});

describe("Milestone 2: AnnotationManager & Multi-step Orchestrator Checklists", () => {
  it("supports progressive checklist check-off, automatic TTL expiry, and clearAnnotation", async () => {
    const broadcasts: OverlayAnnotation[][] = [];
    const manager = new AnnotationManager({
      onChange: (anns) => broadcasts.push(anns),
    });

    manager.addAnnotation({
      id: "chk-1",
      kind: "checklist",
      x: 1000,
      y: 24,
      text: "Launch Sequence",
      items: [
        { id: "s1", text: "Open Tasks", checked: false },
        { id: "s2", text: "Type item", checked: false },
      ],
      color: "#3B82F6",
      dismissible: true,
    });

    const updated = manager.updateChecklistItem("chk-1", "s1", true);
    expect(updated?.items?.[0].checked).toBe(true);
    expect(updated?.items?.[1].checked).toBe(false);

    // TTL expiry
    manager.addAnnotation({
      id: "ephemeral-label",
      kind: "label",
      x: 100,
      y: 100,
      text: "Fades quickly",
      color: "#10B981",
      ttlMs: 50,
      dismissible: true,
    });
    expect(manager.getCount()).toBe(2);

    await new Promise((r) => setTimeout(r, 85));
    expect(manager.getAnnotation("ephemeral-label")).toBeUndefined();
    expect(manager.getCount()).toBe(1);

    // Clear single and clear all
    manager.clearAnnotation("chk-1");
    expect(manager.getCount()).toBe(0);
    expect(broadcasts.length).toBeGreaterThanOrEqual(4);

    manager.dispose();
  });

  it("auto-emits live checklist + vector target overlays on multi-step Orchestrator turns and checks off each step", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());
    const events: DaemonToClientMessage[] = [];

    const orchestrator = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      onEvent: (msg) => events.push(msg),
      actionExecutor: async () => ({ ok: true }),
    });

    const turn = await orchestrator.submitInstruction({
      text: "add task 'Demo Checklist'",
      snapshot: makeSnapshot(),
    });

    expect(turn.status).toBe("completed");

    const overlayUpdates = events.filter(
      (m): m is Extract<DaemonToClientMessage, { type: "overlay_update" }> =>
        m.type === "overlay_update",
    );
    expect(overlayUpdates.length).toBeGreaterThan(0);

    // Verify circle, arrow, label, and checklist annotations were emitted
    const allKinds = new Set(
      overlayUpdates.flatMap((u) => u.annotations.map((a) => a.kind)),
    );
    expect(allKinds.has("checklist")).toBe(true);
    expect(allKinds.has("circle")).toBe(true);
    expect(allKinds.has("arrow")).toBe(true);
    expect(allKinds.has("label")).toBe(true);

    // Final checklist state should have every step checked off
    const finalChecklist = orchestrator
      .getAnnotations()
      .find((a) => a.kind === "checklist" && a.id === `checklist-turn-${turn.turnId}`);
    expect(finalChecklist).toBeDefined();
    expect(finalChecklist!.backgroundColor).toBe("#0F172AE0");
    expect(finalChecklist!.items!.length).toBeGreaterThanOrEqual(2);
    expect(finalChecklist!.items!.every((item) => item.checked)).toBe(true);

    orchestrator.getAnnotationManager().dispose();
  });

  it("waits briefly on FrameStreamEngine settle ticks after multi-step batches and emits System 1 reflex telemetry", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());
    const frameStream = new FrameStreamEngine({ settleConsecutiveFrames: 2 });

    const orchestrator = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      frameStream,
      actionExecutor: async ({ action }) => {
        if (action.type === "click") {
          // Simulate a visual transition spike followed shortly by two quiet frames
          orchestrator.updateSnapshot(
            makeSnapshot({ frameId: "spike-1", imageBase64: makePatternImageBase64(0x99, 1024, 512) }),
          );
          setTimeout(() => {
            orchestrator.updateSnapshot(
              makeSnapshot({ frameId: "quiet-1", imageBase64: makePatternImageBase64(0x99, 1024, 512) }),
            );
            orchestrator.updateSnapshot(
              makeSnapshot({ frameId: "quiet-2", imageBase64: makePatternImageBase64(0x99, 1024, 512) }),
            );
          }, 15);
        }
        return { ok: true };
      },
    });

    const turn = await orchestrator.submitInstruction({
      text: "add task 'Settle Check'",
      snapshot: makeSnapshot({ frameId: "base-0", imageBase64: makePatternImageBase64(0x10, 1024) }),
    });

    expect(turn.status).toBe("completed");
    const telemetry = orchestrator.getTelemetry({ turnId: turn.turnId });
    expect(
      telemetry.some(
        (s) => s.tier === "tier1_system1_decision" && s.provider === "frame-stream-settle",
      ),
    ).toBe(true);

    orchestrator.getAnnotationManager().dispose();
  });
});

describe("Milestone 2: EscapeHatchRegistry & ClaudeCliWorker", () => {
  it("strictly escapes AppleScript inputs to prevent injection and rejects unsafe URL protocols", () => {
    const registry = new EscapeHatchRegistry();

    const malicious = 'Safari" to do shell script "rm -rf /"\n';
    const focusScript = registry.focusAppScript(malicious);
    expect(focusScript).toBe(
      'tell application "Safari\\" to do shell script \\"rm -rf /\\"" to activate',
    );
    expect(focusScript.split("\n")).toHaveLength(1);

    expect(escapeAppleScriptString('line1\nline2\\path "quoted"')).toBe(
      'line1\\nline2\\\\path \\"quoted\\"',
    );

    const draftScript = registry.newMailDraftScript({
      to: 'alice@example.com"\n',
      subject: 'Hello "Team"',
      body: "Line 1\nLine 2\\end",
    });
    expect(draftScript).toContain('subject:"Hello \\"Team\\""');
    expect(draftScript).toContain('content:"Line 1\\nLine 2\\\\end"');
    expect(draftScript).toContain('address:"alice@example.com\\""');
    expect(draftScript).not.toMatch(/\bsend\b/i);

    expect(registry.openUrlScript("https://example.com/path?q=1")).toBe(
      'open location "https://example.com/path?q=1"',
    );
    expect(() => registry.openUrlScript("javascript:alert(1)")).toThrow(/Disallowed URL protocol/);
    expect(() => registry.openUrlScript("file:///etc/passwd")).toThrow(/Disallowed URL protocol/);
  });

  it("strips ANTHROPIC_API_KEY in subscription mode and executes mock claude binary with stream-json + AbortSignal", async () => {
    const sanitized = buildSanitizedClaudeEnv(
      {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
        HOME: "/tmp/home",
      },
      { subscriptionMode: true },
    );
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.HOME).toBe("/tmp/home");

    const apiKeyPreserved = buildSanitizedClaudeEnv(
      { ANTHROPIC_API_KEY: "sk-ant-keep" },
      { subscriptionMode: false },
    );
    expect(apiKeyPreserved.ANTHROPIC_API_KEY).toBe("sk-ant-keep");

    // Create a temporary executable mock `claude` script to verify child env & stream-json parsing
    const tempDir = mkdtempSync(join(tmpdir(), "openskydive-claude-test-"));
    const mockBin = join(tempDir, "claude");
    writeFileSync(
      mockBin,
      [
        `#!${process.execPath}`,
        `const args = process.argv.slice(2);`,
        `console.log(JSON.stringify({ type: "init", hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY), args }));`,
        `console.log(JSON.stringify({ type: "result", text: "done" }));`,
      ].join("\n"),
      "utf-8",
    );
    chmodSync(mockBin, 0o755);

    try {
      const worker = new ClaudeCliWorker({
        subscriptionMode: true,
        binaryResolver: () => mockBin,
        baseEnv: {
          ...process.env,
          ANTHROPIC_API_KEY: "sk-ant-secret-must-not-leak",
        },
      });

      const status = worker.getStatus();
      expect(status.available).toBe(true);
      expect(status.binaryPath).toBe(mockBin);
      expect(status.complianceNote).toContain("ANTHROPIC_API_KEY");
      expect(status.complianceNote).toContain(".credentials.json");

      const result = await worker.runSubtask("Summarize repo", tempDir);
      expect(result.ok).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.events).toHaveLength(2);
      expect(result.events[0]).toMatchObject({
        type: "init",
        hasApiKey: false,
        args: ["-p", "Summarize repo", "--output-format", "stream-json"],
      });

      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const abortedRes = await worker.runSubtask("Cancelled", tempDir, alreadyAborted.signal);
      expect(abortedRes.ok).toBe(false);
      expect(abortedRes.aborted).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Milestone 2: REST & WebSocket Endpoints", () => {
  let daemon: DaemonServerInstance | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
  });

  it("exposes /api/stream/status, /api/annotations CRUD, /api/voice/mode, /api/worker/claude-cli, and WS audio_chunk + clear_annotation", async () => {
    daemon = await createDaemonServer({ port: 0, host: "127.0.0.1" });

    const actuator = await connectWs(`${daemon.wsUrl}?role=actuator`);
    const consoleClient = await connectWs(`${daemon.wsUrl}?role=console`);

    actuator.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as DaemonToClientMessage;
      if (msg.type === "execute_actions") {
        actuator.ws.send(
          JSON.stringify({
            type: "action_result",
            turnId: msg.turnId,
            actionIndex: 0,
            ok: true,
          }),
        );
      }
    });

    // Stream frame over WS so FrameStreamEngine records metrics
    actuator.ws.send(
      JSON.stringify({
        type: "frame_update",
        snapshot: makeSnapshot({ frameId: "ws-m2-1", imageBase64: makePatternImageBase64(0x22) }),
      }),
    );
    await waitFor(() =>
      consoleClient.messages.find(
        (m) => m.type === "frame_update" && m.snapshot.frameId === "ws-m2-1",
      ),
    );

    // 1. GET /api/stream/status
    const streamStatus = (await fetch(`${daemon.url}/api/stream/status`).then((r) =>
      r.json(),
    )) as {
      ok: boolean;
      frameStream: { totalFramesIngested: number; bufferSize: number };
      voiceStream: { mode: string };
      annotationsCount: number;
      claudeCli: { available: boolean; complianceNote: string };
    };
    expect(streamStatus.ok).toBe(true);
    expect(streamStatus.frameStream.totalFramesIngested).toBe(1);
    expect(streamStatus.frameStream.bufferSize).toBe(1);
    expect(streamStatus.voiceStream.mode).toBe("push_to_talk");
    expect(streamStatus.annotationsCount).toBe(0);
    expect(typeof streamStatus.claudeCli.available).toBe("boolean");

    // 2. POST /api/annotations + GET /api/annotations + DELETE /api/annotations?id=...
    const invalidAnn = await fetch(`${daemon.url}/api/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "bad", kind: "unknown_shape" }),
    });
    expect(invalidAnn.status).toBe(400);

    const postAnn = (await fetch(`${daemon.url}/api/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "ann-circle-1",
        kind: "circle",
        x: 240,
        y: 360,
        width: 48,
        height: 48,
        color: "#3B82F6",
      }),
    }).then((r) => r.json())) as { ok: boolean; annotations: OverlayAnnotation[] };
    expect(postAnn.ok).toBe(true);
    expect(postAnn.annotations).toHaveLength(1);

    await waitFor(() =>
      consoleClient.messages.find(
        (m) =>
          m.type === "overlay_update" &&
          m.annotations.some((a) => a.id === "ann-circle-1"),
      ),
    );

    const getAnns = (await fetch(`${daemon.url}/api/annotations`).then((r) => r.json())) as {
      ok: boolean;
      annotations: OverlayAnnotation[];
    };
    expect(getAnns.ok).toBe(true);
    expect(getAnns.annotations.map((a) => a.id)).toEqual(["ann-circle-1"]);

    // Add a second annotation and clear the first via WS clear_annotation
    await fetch(`${daemon.url}/api/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "ann-label-2",
        kind: "label",
        x: 400,
        y: 120,
        text: "Target",
      }),
    });

    consoleClient.ws.send(
      JSON.stringify({ type: "clear_annotation", annotationId: "ann-circle-1" }),
    );
    await waitFor(() => {
      const updates = consoleClient.messages.filter(
        (m): m is Extract<DaemonToClientMessage, { type: "overlay_update" }> =>
          m.type === "overlay_update",
      );
      const last = updates[updates.length - 1];
      return last && last.annotations.length === 1 && last.annotations[0].id === "ann-label-2"
        ? last
        : undefined;
    });

    // DELETE /api/annotations?id=ann-label-2
    const delRes = (await fetch(`${daemon.url}/api/annotations?id=ann-label-2`, {
      method: "DELETE",
    }).then((r) => r.json())) as { ok: boolean; clearedId: string | null; annotations: OverlayAnnotation[] };
    expect(delRes.ok).toBe(true);
    expect(delRes.clearedId).toBe("ann-label-2");
    expect(delRes.annotations).toHaveLength(0);

    // 3. POST /api/voice/mode
    const invalidMode = await fetch(`${daemon.url}/api/voice/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "telepathy" }),
    });
    expect(invalidMode.status).toBe(400);

    const modeRes = (await fetch(`${daemon.url}/api/voice/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "hands_free" }),
    }).then((r) => r.json())) as { ok: boolean; mode: string };
    expect(modeRes.ok).toBe(true);
    expect(modeRes.mode).toBe("hands_free");

    // 4. WS audio_chunk in hands_free mode rejects ambient chatter and runs directed command
    consoleClient.ws.send(
      JSON.stringify({
        type: "audio_chunk",
        pcm16Base64: "",
        rmsLevel: 0.15,
        transcriptPartial: "what's for lunch",
        isFinal: true,
      }),
    );

    await waitFor(async () => {
      const st = (await fetch(`${daemon!.url}/api/stream/status`).then((r) => r.json())) as {
        voiceStream: { ignoredAmbientCount: number };
      };
      return st.voiceStream.ignoredAmbientCount === 1 ? true : undefined;
    });

    const ambientIdleStatus = await waitFor(() =>
      consoleClient.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "status" }> =>
          m.type === "status" && m.state === "idle" && m.message === "Ignored ambient speech",
      ),
    );
    expect(ambientIdleStatus.state).toBe("idle");
    expect(ambientIdleStatus.message).toBe("Ignored ambient speech");

    consoleClient.ws.send(
      JSON.stringify({
        type: "audio_chunk",
        pcm16Base64: "",
        rmsLevel: 0.28,
        transcriptPartial: "click Save Draft",
        isFinal: true,
      }),
    );

    const completedVoiceTurn = await waitFor(() =>
      consoleClient.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "turn_completed" }> =>
          m.type === "turn_completed" && m.status === "completed",
      ),
    );
    expect(completedVoiceTurn.stepsExecuted).toBe(1);

    // 4b. Empty finalized audio chunk must return daemon state from listening -> idle
    const beforeEmptyCancelIdx = consoleClient.messages.length;
    consoleClient.ws.send(
      JSON.stringify({
        type: "audio_chunk",
        pcm16Base64: "",
        rmsLevel: 0.25,
        isFinal: false,
      }),
    );
    await waitFor(() =>
      consoleClient.messages
        .slice(beforeEmptyCancelIdx)
        .find(
          (m): m is Extract<DaemonToClientMessage, { type: "status" }> =>
            m.type === "status" && m.state === "listening",
        ),
    );
    const afterListeningIdx = consoleClient.messages.length;
    consoleClient.ws.send(
      JSON.stringify({
        type: "audio_chunk",
        pcm16Base64: "",
        rmsLevel: 0,
        isFinal: true,
      }),
    );
    const emptyCancelIdle = await waitFor(() =>
      consoleClient.messages
        .slice(afterListeningIdx)
        .find(
          (m): m is Extract<DaemonToClientMessage, { type: "status" }> =>
            m.type === "status" && m.state === "idle" && m.message === "Idle",
        ),
    );
    expect(emptyCancelIdle.state).toBe("idle");

    // 5. GET /api/worker/claude-cli
    const claudeRes = (await fetch(`${daemon.url}/api/worker/claude-cli`).then((r) =>
      r.json(),
    )) as {
      ok: boolean;
      available: boolean;
      binaryPath: string | null;
      complianceNote: string;
    };
    expect(claudeRes.ok).toBe(true);
    expect(typeof claudeRes.available).toBe("boolean");
    expect(claudeRes.complianceNote).toContain("ANTHROPIC_API_KEY");

    actuator.ws.close();
    consoleClient.ws.close();
  });
});
