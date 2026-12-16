import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentAction,
  ConfirmationRequest,
  DaemonToClientMessage,
  ScreenSnapshot,
} from "@openskydive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { ConfigManager, loadConfigFromEnv } from "../src/config.js";
import { LocalEscalationController } from "../src/engine/local-escalation.js";
import {
  MacroCompiler,
  computeMacroTokenSimilarity,
  normalizeMacroInstruction,
} from "../src/engine/macro-compiler.js";
import { Orchestrator } from "../src/engine/orchestrator.js";
import {
  DecisionProviderRouter,
  LocalMlxDecisionProvider,
  LocalMlxHttpError,
} from "../src/providers/decision.js";
import { OpenAISiwcClient } from "../src/providers/openai-siwc.js";
import {
  LocalMlxPlannerProvider,
  PlannerProviderRouter,
} from "../src/providers/planner.js";
import { createDaemonServer, type DaemonServerInstance } from "../src/server.js";

function makeSnapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    frameId: "m3-frame-1",
    timestampMs: Date.now(),
    display: {
      id: "main",
      widthPoints: 1440,
      heightPoints: 900,
      scaleFactor: 1,
      frame: { x: 0, y: 0, width: 1440, height: 900 },
      isCursorScreen: true,
    },
    activeAppBundleId: "com.apple.mail",
    activeAppName: "Mail",
    activeWindowTitle: "Compose Message",
    imageMimeType: "image/jpeg",
    redactedBundles: [],
    settled: true,
    axNodes: [
      {
        id: "to-field",
        role: "AXTextField",
        title: "To",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 100, width: 320, height: 32 },
        actions: [],
        source: "ax",
      },
      {
        id: "subject-field",
        role: "AXTextField",
        title: "Subject",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 150, width: 320, height: 32 },
        actions: [],
        source: "ax",
      },
      {
        id: "body-field",
        role: "AXTextArea",
        title: "Body",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 200, width: 320, height: 140 },
        actions: [],
        source: "ax",
      },
      {
        id: "send-btn",
        role: "AXButton",
        title: "Send",
        enabled: true,
        focused: false,
        bounds: { x: 460, y: 360, width: 88, height: 34 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "delete-btn",
        role: "AXButton",
        title: "Delete Draft",
        enabled: true,
        focused: false,
        bounds: { x: 560, y: 360, width: 110, height: 34 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "task-input",
        role: "AXTextField",
        title: "New Task",
        enabled: true,
        focused: false,
        bounds: { x: 160, y: 460, width: 300, height: 34 },
        actions: [],
        source: "ax",
      },
      {
        id: "add-task-btn",
        role: "AXButton",
        title: "Add Task",
        enabled: true,
        focused: false,
        bounds: { x: 480, y: 460, width: 100, height: 34 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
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

describe("Milestone 3: MacroCompiler & Compiled Macro Fast-Path", () => {
  it("auto-compiles after 2 runs, supports explicit compilation & JSON persistence, prefers matching appBundleId, and tracks hits", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "openskydive-macros-"));
    const persistPath = join(tempDir, "macros.json");

    try {
      const compiler = new MacroCompiler({ autoCompileThreshold: 2, persistPath });
      const stepsWithDone: AgentAction[] = [
        { type: "click", x: 310, y: 477, button: "left", clicks: 1, axNodeId: "task-input" },
        { type: "type", text: "Ship Milestone 3", submit: false, axNodeId: "task-input" },
        { type: "click", x: 530, y: 477, button: "left", clicks: 1, axNodeId: "add-task-btn" },
        { type: "done", summary: "Added task" },
      ];

      expect(normalizeMacroInstruction("Add Task: 'Ship Milestone 3'!")).toBe(
        "add task ship milestone 3",
      );
      expect(
        computeMacroTokenSimilarity(
          "compose email to bob subject daily standup update body ready",
          "please compose email to bob subject daily standup update body ready",
        ),
      ).toBeGreaterThanOrEqual(0.85);
      expect(
        computeMacroTokenSimilarity("add task buy milk", "add task buy eggs"),
      ).toBeLessThan(0.85);

      // Run 1: recorded but not yet auto-compiled
      const r1 = compiler.recordTrajectory({
        instruction: "add task 'Ship Milestone 3'",
        appBundleId: "com.openskydive.tasks",
        steps: stepsWithDone,
        totalLatencyMs: 320,
      });
      expect(r1.recorded).toBe(true);
      expect(r1.autoCompiled).toBe(false);
      expect(r1.trajectory?.steps).toHaveLength(3); // trailing done excluded
      expect(compiler.listMacros()).toHaveLength(0);
      expect(compiler.getLastTrajectory()?.steps).toHaveLength(3);

      // Run 2: hits autoCompileThreshold (2) -> automatically compiles!
      const r2 = compiler.recordTrajectory({
        instruction: "Add task Ship Milestone 3!",
        appBundleId: "com.openskydive.tasks",
        steps: stepsWithDone,
        totalLatencyMs: 280,
      });
      expect(r2.autoCompiled).toBe(true);
      expect(r2.macro).not.toBeNull();
      expect(r2.macro!.steps).toHaveLength(3);
      expect(compiler.listMacros()).toHaveLength(1);

      // Compile another macro with same trigger phrase for a different appBundleId to verify preference
      const mailMacro = compiler.compileMacro({
        name: "Mail Variant",
        triggerPhrases: ["add task 'Ship Milestone 3'"],
        appBundleId: "com.apple.mail",
        steps: [{ type: "hotkey", keys: ["Meta", "n"] }],
      });

      const matchStart = performance.now();
      const matchedMail = compiler.match("add task Ship Milestone 3", "com.apple.mail");
      const matchElapsed = performance.now() - matchStart;
      expect(matchElapsed).toBeLessThan(5);
      expect(matchedMail?.macro.id).toBe(mailMacro.id);
      expect(matchedMail?.score).toBe(1);

      const matchedTasks = compiler.match("add task Ship Milestone 3", "com.openskydive.tasks");
      expect(matchedTasks?.macro.id).toBe(r2.macro!.id);

      // Explicit compileFromLastTrajectory
      const explicit = compiler.compileFromLastTrajectory("My Explicit Macro");
      expect(explicit?.name).toBe("My Explicit Macro");

      // Record hits and verify running average latency
      const hit1 = compiler.recordHit(r2.macro!.id, 10);
      const hit2 = compiler.recordHit(r2.macro!.id, 20);
      expect(hit1?.hitCount).toBe(1);
      expect(hit2?.hitCount).toBe(2);
      expect(hit2?.avgLatencyMs).toBe(15);
      expect(compiler.getTotalHits()).toBe(2);

      // Verify JSON file persistence across fresh MacroCompiler instance
      const reloaded = new MacroCompiler({ persistPath });
      expect(reloaded.listMacros()).toHaveLength(3);
      expect(reloaded.getTotalHits()).toBe(2);
      expect(reloaded.deleteMacro(explicit!.id)).toBe(true);
      expect(reloaded.listMacros()).toHaveLength(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("replays auto-compiled multi-step workflow in <50ms with tier='macro_compiled', $0 cost, and 0 LLM calls", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());
    const macroCompiler = new MacroCompiler({ autoCompileThreshold: 2 });

    const reflexSpy = vi.spyOn(decisionRouter, "reflex");
    const planSpy = vi.spyOn(plannerRouter, "plan");

    const executed: AgentAction[] = [];
    const orch = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      macroCompiler,
      actionExecutor: async ({ action }) => {
        executed.push(action);
        return { ok: true };
      },
    });

    const snap = makeSnapshot();
    const instruction = "add task 'Daily M3 Benchmark'";

    // Run 1 & Run 2 execute via planner and auto-compile the macro
    const t1 = await orch.submitInstruction({ text: instruction, snapshot: snap });
    const t2 = await orch.submitInstruction({ text: instruction, snapshot: snap });
    expect(t1.status).toBe("completed");
    expect(t2.status).toBe("completed");
    expect(macroCompiler.listMacros()).toHaveLength(1);

    reflexSpy.mockClear();
    planSpy.mockClear();
    executed.length = 0;

    // Run 3 hits Step 0 macro fast-path (<50ms, 0 LLM/decision/planner calls, $0 cost)
    const start = performance.now();
    const t3 = await orch.submitInstruction({ text: instruction, snapshot: snap });
    const elapsedMs = performance.now() - start;

    expect(t3.status).toBe("completed");
    expect(elapsedMs).toBeLessThan(50);
    expect(reflexSpy).not.toHaveBeenCalled();
    expect(planSpy).not.toHaveBeenCalled();
    expect(executed).toHaveLength(3);

    const steps3 = orch.getTelemetry({ turnId: t3.turnId });
    expect(steps3).toHaveLength(3);
    expect(steps3.every((s) => s.tier === "macro_compiled")).toBe(true);
    expect(steps3.every((s) => s.provider === "macro-compiler")).toBe(true);
    expect(steps3.every((s) => s.costUsdEstimate === 0)).toBe(true);
    expect(macroCompiler.listMacros()[0].hitCount).toBe(1);
    expect(macroCompiler.getTotalHits()).toBe(1);

    orch.getAnnotationManager().dispose();
  });

  it("enforces Safety Firewall target-bound confirmation on EVERY step inside a compiled destructive macro", async () => {
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, new OpenAISiwcClient());
    const macroCompiler = new MacroCompiler();

    // Explicitly compile a destructive multi-step macro (type + click Delete Draft)
    macroCompiler.compileMacro({
      name: "Wipe Draft Macro",
      triggerPhrases: ["wipe current email draft"],
      appBundleId: "com.apple.mail",
      steps: [
        {
          type: "click",
          x: 260,
          y: 270,
          button: "left",
          clicks: 1,
          axNodeId: "body-field",
          label: "Body",
        },
        {
          type: "click",
          x: 615,
          y: 377,
          button: "left",
          clicks: 1,
          axNodeId: "delete-btn",
          label: "Delete Draft",
        },
      ],
    });

    const executed: AgentAction[] = [];
    const confirmations: ConfirmationRequest[] = [];

    const orch = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      macroCompiler,
      actionExecutor: async ({ action }) => {
        executed.push(action);
        return { ok: true };
      },
    });

    // First attempt: DENY destructive step inside compiled macro
    const unsubDeny = orch.subscribe((msg) => {
      if (msg.type === "request_confirmation") {
        confirmations.push(msg.confirmation);
        queueMicrotask(() => {
          orch.resolveConfirmation({
            confirmationId: msg.confirmation.confirmationId,
            approved: false,
          });
        });
      }
    });

    const deniedTurn = await orch.submitInstruction({
      text: "wipe current email draft",
      snapshot: makeSnapshot(),
    });
    unsubDeny();

    expect(deniedTurn.status).toBe("aborted");
    expect(deniedTurn.summary).toContain("denied");
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0].safety.category).toBe("destructive_delete");
    expect(executed).toHaveLength(1); // Safe step ran, destructive step halted!

    // Second attempt: APPROVE destructive step with matching target window
    executed.length = 0;
    const unsubApprove = orch.subscribe((msg) => {
      if (msg.type === "request_confirmation") {
        confirmations.push(msg.confirmation);
        queueMicrotask(() => {
          orch.resolveConfirmation({
            confirmationId: msg.confirmation.confirmationId,
            approved: true,
            currentActiveAppBundleId: "com.apple.mail",
            currentActiveWindowTitle: "Compose Message",
          });
        });
      }
    });

    const approvedTurn = await orch.submitInstruction({
      text: "wipe current email draft",
      snapshot: makeSnapshot(),
    });
    unsubApprove();

    expect(approvedTurn.status).toBe("completed");
    expect(executed).toHaveLength(2);
    const telemetry = orch.getTelemetry({ turnId: approvedTurn.turnId });
    expect(telemetry.every((s) => s.tier === "macro_compiled")).toBe(true);
    expect(telemetry[1].status).toBe("confirmed");

    orch.getAnnotationManager().dispose();
  });
});

describe("Milestone 3: Local MLX Providers & LocalEscalationController", () => {
  it("LocalMlxDecisionProvider calls /v1/systemone with qwen3-vl-2b-8bit-scorer and propagates HTTP 503", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          answers: [
            { id: "addressedToAgent", type: "noul", noul: 0.96, confidence: 0.96 },
            { id: "userInterrupted", type: "noul", noul: 0.01, confidence: 0.98 },
            { id: "uiSettled", type: "noul", noul: 0.94, confidence: 0.94 },
            { id: "stepSucceeded", type: "noul", noul: 0.05, confidence: 0.9 },
            { id: "needsConfirmation", type: "noul", noul: 0.1, confidence: 0.9 },
            { id: "recommendedTier", type: "choice", choice: "ax_direct_click", confidence: 0.93 },
            { id: "selectedAxNodeId", type: "choice", choice: "add-task-btn", confidence: 0.91 },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: "models unloaded" }, 503));

    const provider = new LocalMlxDecisionProvider({
      getBaseUrl: () => "http://127.0.0.1:8099",
      fetchFn: mockFetch,
    });

    const snap = makeSnapshot({ imageBase64: "iVBORw0KGgo=" });
    const reflex = await provider.reflex({
      instruction: "press the add task control",
      snapshot: snap,
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8099/v1/systemone");
    const reqBody = JSON.parse(String(init?.body)) as {
      model: string;
      state: Record<string, unknown>;
      questions: Array<{ id: string }>;
      assets: Array<{ type: string; data: string }>;
    };
    expect(reqBody.model).toBe("qwen3-vl-2b-8bit-scorer");
    expect(reqBody.state.activeAppBundleId).toBe("com.apple.mail");
    expect(reqBody.questions.length).toBeGreaterThanOrEqual(6);
    expect(reqBody.assets).toHaveLength(1);
    expect(reqBody.assets[0].data).toBe("iVBORw0KGgo=");

    expect(reflex.provider).toBe("local-mlx");
    expect(reflex.recommendedTier).toBe("ax_direct_click");
    expect(reflex.selectedAxNodeId).toBe("add-task-btn");
    expect(reflex.selectedAxConfidence).toBeCloseTo(0.91, 2);

    // HTTP 503 propagates cleanly as LocalMlxHttpError
    await expect(
      provider.ask({ type: "noul", instructions: "Settled?" }, { snapshot: snap }),
    ).rejects.toThrow(LocalMlxHttpError);
  });

  it("LocalMlxPlannerProvider calls /v1/chat/completions with mage-vl-cowork-4b and returns tier2_local_cua + $0 cost", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        model: "mage-vl-cowork-4b",
        choices: [
          {
            message: {
              content: JSON.stringify({
                actions: [
                  { type: "click", x: 310, y: 477, button: "left", clicks: 1, axNodeId: "task-input" },
                  { type: "type", text: "Offline MLX Task", submit: true, axNodeId: "task-input" },
                ],
              }),
            },
          },
        ],
      }),
    );

    const planner = new LocalMlxPlannerProvider({
      getBaseUrl: () => "http://127.0.0.1:8099",
      fetchFn: mockFetch,
    });

    const result = await planner.plan({
      instruction: "add task Offline MLX Task",
      snapshot: makeSnapshot(),
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8099/v1/chat/completions");
    const body = JSON.parse(String(init?.body)) as { model: string };
    expect(body.model).toBe("mage-vl-cowork-4b");

    expect(result.provider).toBe("local-mlx");
    expect(result.tier).toBe("tier2_local_cua");
    expect(result.costUsdEstimate).toBe(0);
    expect(result.actions).toHaveLength(2);
  });

  it("escalates to cloud when local MLX confidence < 0.78 and after 2 consecutive local failures", async () => {
    let mlxCalls = 0;
    let cloudCalls = 0;

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:8099/v1/systemone")) {
        mlxCalls++;
        if (mlxCalls === 1) {
          // Low confidence (< 0.78) -> must escalate to cloud!
          return jsonResponse({
            answers: [
              { id: "addressedToAgent", type: "noul", noul: 0.92, confidence: 0.92 },
              { id: "userInterrupted", type: "noul", noul: 0.02, confidence: 0.95 },
              { id: "uiSettled", type: "noul", noul: 0.9, confidence: 0.9 },
              { id: "stepSucceeded", type: "noul", noul: 0.05, confidence: 0.9 },
              { id: "needsConfirmation", type: "noul", noul: 0.05, confidence: 0.9 },
              { id: "recommendedTier", type: "choice", choice: "ax_direct_click", confidence: 0.62 },
              { id: "selectedAxNodeId", type: "choice", choice: "add-task-btn", confidence: 0.54 },
            ],
          });
        }
        // Subsequent calls return 503 to trigger 2-failure automatic cloud escalation
        return jsonResponse({ error: "sidecar busy / unloaded" }, 503);
      }

      if (url.startsWith("https://api.typesafe.ai/v1/systemone")) {
        cloudCalls++;
        return jsonResponse({
          answers: [
            { type: "noul", noul: 0.95, confidence: 0.95 },
            { type: "noul", noul: 0.02, confidence: 0.98 },
            { type: "noul", noul: 0.95, confidence: 0.95 },
            { type: "noul", noul: 0.05, confidence: 0.9 },
            { type: "noul", noul: 0.05, confidence: 0.9 },
            { type: "choice", choice: "ax_direct_click", confidence: 0.95 },
            { type: "choice", choice: "add-task-btn", confidence: 0.94 },
          ],
        });
      }

      return jsonResponse({ error: "unexpected" }, 404);
    });

    const configManager = new ConfigManager(
      loadConfigFromEnv(
        {},
        {
          localModelsEnabled: true,
          secrets: {
            LOCAL_MLX_URL: "http://127.0.0.1:8099",
            TYPESAFE_API_KEY: "ts-cloud-key",
          },
        },
      ),
    );
    const escalation = new LocalEscalationController({
      initialLocalModelsEnabled: true,
      confidenceThreshold: 0.78,
      fetchFn: mockFetch,
    });
    const router = new DecisionProviderRouter(configManager, mockFetch, escalation);

    // Local MLX is prioritized first when localModelsEnabled && LOCAL_MLX_URL && normal pressure
    expect(router.getOrderedProviders()[0].name).toBe("local-mlx");

    // 1. Confidence-gated escalation (< 0.78 -> seamless fallback to typesafe-jev)
    const r1 = await router.reflex({ instruction: "hit add task", snapshot: makeSnapshot() });
    expect(r1.provider).toBe("typesafe-jev");
    expect(mlxCalls).toBe(1);
    expect(cloudCalls).toBe(1);
    expect(escalation.getEscalationsCount()).toBe(1);
    expect(escalation.getLastEscalationReason()).toContain("below threshold");

    // 2. First HTTP 503 failure -> falls back to cloud, consecutiveLocalFailures = 1
    const r2 = await router.reflex({ instruction: "hit add task", snapshot: makeSnapshot() });
    expect(r2.provider).toBe("typesafe-jev");
    expect(mlxCalls).toBe(2);
    expect(cloudCalls).toBe(2);
    expect(escalation.getConsecutiveLocalFailures()).toBe(1);
    expect(escalation.getEscalationsCount()).toBe(2);

    // 3. Second consecutive HTTP 503 failure -> triggers automatic cloud escalation (>= 2)
    const r3 = await router.reflex({ instruction: "hit add task", snapshot: makeSnapshot() });
    expect(r3.provider).toBe("typesafe-jev");
    expect(mlxCalls).toBe(3);
    expect(cloudCalls).toBe(3);
    expect(escalation.getConsecutiveLocalFailures()).toBe(2);
    expect(escalation.isCloudEscalationForced()).toBe(true);
    expect(escalation.getEscalationsCount()).toBe(3);

    // 4. Fourth call bypasses local MLX completely until resetLocalFailures()
    const r4 = await router.reflex({ instruction: "hit add task", snapshot: makeSnapshot() });
    expect(r4.provider).toBe("typesafe-jev");
    expect(mlxCalls).toBe(3); // Did NOT hit broken local MLX!
    expect(cloudCalls).toBe(4);

    // Reset failures re-enables local-first routing
    escalation.resetLocalFailures();
    expect(escalation.isCloudEscalationForced()).toBe(false);
    expect(router.getOrderedProviders()[0].name).toBe("local-mlx");
  });

  it("handles memory_pressure critical -> calls /v1/unload -> disables local mode -> seamless fallback -> normal recovery calls /v1/reload", async () => {
    const calledEndpoints: string[] = [];
    let unloaded = false;

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      calledEndpoints.push(url);

      if (url.endsWith("/health")) {
        return jsonResponse({
          ok: true,
          backend: "mlx-metal",
          loaded_models: unloaded ? [] : ["qwen3-vl-2b-8bit-scorer", "mage-vl-cowork-4b"],
        });
      }
      if (url.endsWith("/v1/unload")) {
        unloaded = true;
        return jsonResponse({ ok: true, unloaded: true });
      }
      if (url.endsWith("/v1/reload")) {
        unloaded = false;
        return jsonResponse({
          ok: true,
          loaded_models: ["qwen3-vl-2b-8bit-scorer", "mage-vl-cowork-4b"],
        });
      }
      if (url.endsWith("/v1/systemone") && url.startsWith("http://127.0.0.1:8099")) {
        if (unloaded) return jsonResponse({ error: "unloaded" }, 503);
        return jsonResponse({
          answers: [
            { id: "addressedToAgent", type: "noul", noul: 0.95, confidence: 0.95 },
            { id: "userInterrupted", type: "noul", noul: 0.01, confidence: 0.98 },
            { id: "uiSettled", type: "noul", noul: 0.95, confidence: 0.95 },
            { id: "stepSucceeded", type: "noul", noul: 0.05, confidence: 0.9 },
            { id: "needsConfirmation", type: "noul", noul: 0.05, confidence: 0.9 },
            { id: "recommendedTier", type: "choice", choice: "system2_planner", confidence: 0.94 },
            { id: "selectedAxNodeId", type: "choice", choice: "NONE", confidence: 0.92 },
          ],
        });
      }
      if (url.endsWith("/v1/chat/completions") && url.startsWith("http://127.0.0.1:8099")) {
        if (unloaded) return jsonResponse({ error: "unloaded" }, 503);
        return jsonResponse({
          model: "mage-vl-cowork-4b",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  actions: [
                    { type: "click", x: 310, y: 477, button: "left", clicks: 1, axNodeId: "task-input" },
                    { type: "type", text: "Local MLX Run", submit: true, axNodeId: "task-input" },
                    { type: "done", summary: "Completed via local MLX" },
                  ],
                }),
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const configManager = new ConfigManager(
      loadConfigFromEnv(
        {},
        {
          localModelsEnabled: true,
          tier0Enabled: false,
          secrets: { LOCAL_MLX_URL: "http://127.0.0.1:8099" },
        },
      ),
    );
    const localEscalation = new LocalEscalationController({
      initialLocalModelsEnabled: true,
      fetchFn: mockFetch,
      onLocalModelsEnabledChange: (enabled) => {
        configManager.update({ localModelsEnabled: enabled });
      },
    });
    const decisionRouter = new DecisionProviderRouter(configManager, mockFetch, localEscalation);
    const plannerRouter = new PlannerProviderRouter(
      configManager,
      new OpenAISiwcClient({ fetchFn: mockFetch }),
      mockFetch,
      localEscalation,
    );

    const orch = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      localEscalation,
      actionExecutor: async () => ({ ok: true }),
    });

    // 1. Normal pressure: runs through local MLX (tier2_local_cua) and records localHitsCount
    const health = await localEscalation.checkMlxHealth("http://127.0.0.1:8099");
    expect(health.healthy).toBe(true);
    expect(health.backend).toBe("mlx-metal");
    expect(health.loadedModels).toContain("mage-vl-cowork-4b");

    const localTurn = await orch.submitInstruction({
      text: "add task 'Local MLX Run'",
      snapshot: makeSnapshot(),
    });
    expect(localTurn.status).toBe("completed");
    const localSteps = orch.getTelemetry({ turnId: localTurn.turnId });
    expect(localSteps[0].tier).toBe("tier2_local_cua");
    expect(localSteps[0].provider).toBe("local-mlx");
    expect(localEscalation.getLocalHitsCount()).toBeGreaterThanOrEqual(2);

    // 2. Critical memory pressure: unloads MLX and disables local mode immediately
    const critRes = await orch.handleMemoryPressure("critical", 310);
    expect(critRes.localModelsEnabled).toBe(false);
    expect(critRes.unloaded).toBe(true);
    expect(configManager.getConfig().localModelsEnabled).toBe(false);
    expect(calledEndpoints).toContain("http://127.0.0.1:8099/v1/unload");

    // 3. Subsequent turn seamlessly falls back to deterministic local-planner without hitting MLX
    const preFallbackCalls = calledEndpoints.length;
    const fallbackTurn = await orch.submitInstruction({
      text: "add task 'Cloud Fallback Task'",
      snapshot: makeSnapshot(),
    });
    expect(fallbackTurn.status).toBe("completed");
    expect(calledEndpoints.length).toBe(preFallbackCalls);
    expect(orch.getTelemetry({ turnId: fallbackTurn.turnId })[0].provider).toBe("local-planner");

    // 4. Recovery to "normal" sends /v1/reload and restores localModelsEnabled
    const recoverRes = await orch.handleMemoryPressure("normal", 5400);
    expect(recoverRes.localModelsEnabled).toBe(true);
    expect(recoverRes.reloaded).toBe(true);
    expect(configManager.getConfig().localModelsEnabled).toBe(true);
    expect(calledEndpoints).toContain("http://127.0.0.1:8099/v1/reload");

    // Next turn resumes local MLX execution
    const resumedTurn = await orch.submitInstruction({
      text: "add task 'Resumed Local MLX'",
      snapshot: makeSnapshot(),
    });
    expect(resumedTurn.status).toBe("completed");
    expect(orch.getTelemetry({ turnId: resumedTurn.turnId })[0].provider).toBe("local-mlx");

    orch.getAnnotationManager().dispose();
  });
});

describe("Milestone 3: REST & WebSocket Endpoints (/api/macros, /api/local/*)", () => {
  let daemon: DaemonServerInstance | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
  });

  it("exposes /api/macros CRUD, /api/macros/compile, /api/local/status, /api/local/memory-pressure, and WS memory_pressure", async () => {
    let sidecarLoaded = ["qwen3-vl-2b-8bit-scorer", "mage-vl-cowork-4b"];
    const sidecarCalls: string[] = [];

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      sidecarCalls.push(url);
      if (url.endsWith("/health")) {
        return jsonResponse({
          ok: true,
          backend: "mlx-apple-silicon",
          loaded_models: sidecarLoaded,
        });
      }
      if (url.endsWith("/v1/unload")) {
        sidecarLoaded = [];
        return jsonResponse({ ok: true, unloaded: true });
      }
      if (url.endsWith("/v1/reload")) {
        sidecarLoaded = ["qwen3-vl-2b-8bit-scorer", "mage-vl-cowork-4b"];
        return jsonResponse({ ok: true, loaded_models: sidecarLoaded });
      }
      if (url.endsWith("/v1/systemone")) {
        return jsonResponse({
          answers: [
            { id: "addressedToAgent", type: "noul", noul: 0.95, confidence: 0.95 },
            { id: "userInterrupted", type: "noul", noul: 0.01, confidence: 0.98 },
            { id: "uiSettled", type: "noul", noul: 0.95, confidence: 0.95 },
            { id: "stepSucceeded", type: "noul", noul: 0.05, confidence: 0.9 },
            { id: "needsConfirmation", type: "noul", noul: 0.05, confidence: 0.9 },
            { id: "recommendedTier", type: "choice", choice: "system2_planner", confidence: 0.93 },
            { id: "selectedAxNodeId", type: "choice", choice: "NONE", confidence: 0.92 },
          ],
        });
      }
      if (url.endsWith("/v1/chat/completions")) {
        return jsonResponse({
          model: "mage-vl-cowork-4b",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  actions: [
                    { type: "click", x: 310, y: 477, button: "left", clicks: 1, axNodeId: "task-input" },
                    { type: "type", text: "Server M3 Task", submit: true, axNodeId: "task-input" },
                    { type: "done", summary: "Added task via local MLX" },
                  ],
                }),
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const config = loadConfigFromEnv(
      {},
      {
        localModelsEnabled: true,
        secrets: { LOCAL_MLX_URL: "http://127.0.0.1:8095" },
      },
    );

    daemon = await createDaemonServer({
      port: 0,
      host: "127.0.0.1",
      config,
      fetchFn: mockFetch,
      actionExecutor: async () => ({ ok: true }),
    });

    const consoleClient = await connectWs(`${daemon.wsUrl}?role=console`);

    // 1. Initial GET /api/macros is empty and compile without trajectory returns 400
    const initialMacros = (await fetch(`${daemon.url}/api/macros`).then((r) => r.json())) as {
      ok: boolean;
      macros: unknown[];
      lastTrajectory: unknown;
    };
    expect(initialMacros).toEqual({ ok: true, macros: [], lastTrajectory: null });

    const emptyCompile = await fetch(`${daemon.url}/api/macros/compile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyCompile.status).toBe(400);

    // 2. Run a multi-step instruction -> records lastTrajectory -> compile via POST /api/macros/compile
    const turnRes = (await fetch(`${daemon.url}/api/instruct?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "add task 'Server M3 Task'",
        snapshot: makeSnapshot(),
      }),
    }).then((r) => r.json())) as { ok: boolean; turn: { status: string; turnId: number } };
    expect(turnRes.ok).toBe(true);
    expect(turnRes.turn.status).toBe("completed");

    const compileLast = (await fetch(`${daemon.url}/api/macros/compile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Add Server M3 Task" }),
    }).then((r) => r.json())) as { ok: boolean; macro: { id: string; name: string; steps: unknown[] } };
    expect(compileLast.ok).toBe(true);
    expect(compileLast.macro.name).toBe("Add Server M3 Task");
    expect(compileLast.macro.steps).toHaveLength(2);

    // Replay same instruction -> hits compiled macro and increments macroHitsCount
    const replayRes = (await fetch(`${daemon.url}/api/instruct?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "add task 'Server M3 Task'",
        snapshot: makeSnapshot(),
      }),
    }).then((r) => r.json())) as { ok: boolean; turn: { turnId: number; status: string } };
    expect(replayRes.turn.status).toBe("completed");

    // 3. Explicit macro compilation via POST /api/macros/compile + DELETE /api/macros?id=...
    const explicitMacro = (await fetch(`${daemon.url}/api/macros/compile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Quick Save",
        triggerPhrases: ["quick save workflow"],
        appBundleId: "com.apple.mail",
        steps: [
          { type: "hotkey", keys: ["Meta", "s"] },
          { type: "wait", ms: 20 },
        ],
      }),
    }).then((r) => r.json())) as { ok: boolean; macro: { id: string } };
    expect(explicitMacro.ok).toBe(true);

    const delRes = (await fetch(
      `${daemon.url}/api/macros?id=${encodeURIComponent(explicitMacro.macro.id)}`,
      { method: "DELETE" },
    ).then((r) => r.json())) as { ok: boolean; deleted: boolean };
    expect(delRes).toEqual({ ok: true, deleted: true });

    // 4. GET /api/local/status refreshes /health and reports localHitsCount + macroHitsCount
    const localStatus = (await fetch(`${daemon.url}/api/local/status`).then((r) => r.json())) as {
      ok: boolean;
      localModelsEnabled: boolean;
      memoryPressure: string;
      mlxUrl: string;
      mlxHealthy: boolean;
      mlxBackend: string;
      mlxLoadedModels: string[];
      escalationsCount: number;
      localHitsCount: number;
      macroHitsCount: number;
      lastEscalationReason: string | null;
    };
    expect(localStatus.ok).toBe(true);
    expect(localStatus.localModelsEnabled).toBe(true);
    expect(localStatus.memoryPressure).toBe("normal");
    expect(localStatus.mlxUrl).toBe("http://127.0.0.1:8095");
    expect(localStatus.mlxHealthy).toBe(true);
    expect(localStatus.mlxBackend).toBe("mlx-apple-silicon");
    expect(localStatus.mlxLoadedModels).toContain("mage-vl-cowork-4b");
    expect(localStatus.localHitsCount).toBeGreaterThanOrEqual(2);
    expect(localStatus.macroHitsCount).toBe(1);

    // 5. POST /api/local/memory-pressure ("critical") -> calls /v1/unload, disables localModelsEnabled, broadcasts WS status
    const critResp = (await fetch(`${daemon.url}/api/local/memory-pressure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level: "critical", freeRamMb: 256 }),
    }).then((r) => r.json())) as {
      ok: boolean;
      localModelsEnabled: boolean;
      memoryPressure: string;
      unloaded: boolean;
    };
    expect(critResp.ok).toBe(true);
    expect(critResp.localModelsEnabled).toBe(false);
    expect(critResp.memoryPressure).toBe("critical");
    expect(critResp.unloaded).toBe(true);
    expect(sidecarCalls).toContain("http://127.0.0.1:8095/v1/unload");

    await waitFor(() =>
      consoleClient.messages.find(
        (m) => m.type === "status" && m.localModelsEnabled === false,
      ),
    );

    // 6. WS memory_pressure ("normal") -> calls /v1/reload, restores localModelsEnabled, broadcasts WS status
    consoleClient.ws.send(
      JSON.stringify({ type: "memory_pressure", level: "normal", freeRamMb: 6000 }),
    );
    await waitFor(() =>
      consoleClient.messages.find(
        (m) =>
          m.type === "status" &&
          m.localModelsEnabled === true &&
          (m.message ?? "").includes("Memory pressure normal"),
      ),
    );
    expect(sidecarCalls).toContain("http://127.0.0.1:8095/v1/reload");

    const afterStatus = (await fetch(`${daemon.url}/api/local/status`).then((r) => r.json())) as {
      localModelsEnabled: boolean;
      memoryPressure: string;
      mlxLoadedModels: string[];
    };
    expect(afterStatus.localModelsEnabled).toBe(true);
    expect(afterStatus.memoryPressure).toBe("normal");
    expect(afterStatus.mlxLoadedModels).toContain("qwen3-vl-2b-8bit-scorer");

    consoleClient.ws.close();
  });

  it("does not falsely escalate unsettled UI or ambient speech, escalates low tier confidence, recovers after failure cooldown, and blocks cross-app macro misfires", () => {
    let now = 1_000_000;
    const escalation = new LocalEscalationController({
      confidenceThreshold: 0.78,
      maxConsecutiveFailures: 2,
      failureCooldownMs: 30_000,
      nowFn: () => now,
    });

    // Unsettled UI (uiSettled=0.22) with high model confidence should NOT escalate
    expect(
      escalation.shouldEscalateDecision({
        provider: "local-mlx",
        latencyMs: 12,
        addressedToAgent: 0.96,
        userInterrupted: 0.02,
        uiSettled: 0.22,
        stepSucceeded: 0.05,
        needsConfirmation: 0.05,
        recommendedTier: "system2_planner",
        recommendedTierConfidence: 0.9,
      }),
    ).toEqual({ escalate: false });

    // Ambient speech (addressedToAgent=0.08) with high model confidence should NOT escalate
    expect(
      escalation.shouldEscalateDecision({
        provider: "local-mlx",
        latencyMs: 10,
        addressedToAgent: 0.08,
        userInterrupted: 0.02,
        uiSettled: 0.95,
        stepSucceeded: 0.05,
        needsConfirmation: 0.05,
        recommendedTier: "system2_planner",
        recommendedTierConfidence: 0.92,
      }),
    ).toEqual({ escalate: false });

    // Genuine low tier confidence (0.42 < 0.78) SHOULD escalate
    const lowConf = escalation.shouldEscalateDecision({
      provider: "local-mlx",
      latencyMs: 14,
      addressedToAgent: 0.95,
      userInterrupted: 0.02,
      uiSettled: 0.95,
      stepSucceeded: 0.05,
      needsConfirmation: 0.05,
      recommendedTier: "system2_planner",
      recommendedTierConfidence: 0.42,
    });
    expect(lowConf.escalate).toBe(true);
    expect(lowConf.reason).toContain("0.42");

    // Failure latch forces cloud escalation until cooldown expires, then half-opens
    escalation.recordLocalFailure("timeout 1");
    escalation.recordLocalFailure("timeout 2");
    expect(escalation.isCloudEscalationForced()).toBe(true);
    now += 29_999;
    expect(escalation.isCloudEscalationForced()).toBe(true);
    now += 1;
    expect(escalation.isCloudEscalationForced()).toBe(false);

    // Cross-app macro mismatch must NOT execute hardcoded coordinates in another app
    const compiler = new MacroCompiler();
    compiler.compileMacro({
      name: "Mail Archive",
      triggerPhrases: ["archive current thread"],
      appBundleId: "com.apple.mail",
      steps: [{ type: "click", x: 120, y: 80, button: "left", clicks: 1, label: "Archive" }],
    });
    expect(compiler.match("archive current thread", "com.apple.mail")).not.toBeNull();
    expect(compiler.match("archive current thread", "com.tinyspeck.slackmacgap")).toBeNull();
  });
});
