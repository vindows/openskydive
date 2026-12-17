import type {
  AgentAction,
  ConfirmationRequest,
  DaemonToClientMessage,
  ScreenSnapshot,
} from "@openskydive/protocol";
import { describe, expect, it, vi } from "vitest";
import { ConfigManager, loadConfigFromEnv } from "../src/config.js";
import { Orchestrator } from "../src/engine/orchestrator.js";
import { DecisionProviderRouter } from "../src/providers/decision.js";
import { OpenAISiwcClient } from "../src/providers/openai-siwc.js";
import { PlannerProviderRouter } from "../src/providers/planner.js";

function makeMailSnapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    frameId: "frame-orch-1",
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
        bounds: { x: 100, y: 100, width: 300, height: 30 },
        actions: [],
        source: "ax",
      },
      {
        id: "subject-field",
        role: "AXTextField",
        title: "Subject",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 150, width: 300, height: 30 },
        actions: [],
        source: "ax",
      },
      {
        id: "body-field",
        role: "AXTextArea",
        title: "Body",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 200, width: 300, height: 150 },
        actions: [],
        source: "ax",
      },
      {
        id: "send-btn",
        role: "AXButton",
        title: "Send",
        enabled: true,
        focused: false,
        bounds: { x: 450, y: 380, width: 80, height: 32 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
    ...overrides,
  };
}

function createTestOrchestrator(
  events: DaemonToClientMessage[],
  executedActions: AgentAction[],
  options: { delayMs?: number; maxBatchSize?: number } = {},
): Orchestrator {
  const configManager = new ConfigManager(
    loadConfigFromEnv({}, { maxBatchSize: options.maxBatchSize ?? 8 }),
  );
  const siwcClient = new OpenAISiwcClient();
  const decisionRouter = new DecisionProviderRouter(configManager);
  const plannerRouter = new PlannerProviderRouter(configManager, siwcClient);

  return new Orchestrator({
    configManager,
    decisionRouter,
    plannerRouter,
    onEvent: (msg) => events.push(msg),
    actionExecutor: async ({ action, signal }) => {
      if (options.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("Executor aborted"));
            },
            { once: true },
          );
        });
      }
      executedActions.push(action);
      return { ok: true };
    },
  });
}

describe("Orchestrator observe-act-verify loop", () => {
  it("runs multi-step compose email, pauses for confirmation on Send, and completes upon approval", async () => {
    const events: DaemonToClientMessage[] = [];
    const executed: AgentAction[] = [];
    const orch = createTestOrchestrator(events, executed);

    let capturedConfirmation: ConfirmationRequest | null = null;
    orch.subscribe((msg) => {
      if (msg.type === "request_confirmation") {
        capturedConfirmation = msg.confirmation;
        // Approve asynchronously on next microtask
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

    const turn = await orch.submitInstruction({
      text: "compose email to bob@example.com subject Hello body Ship it and send",
      snapshot: makeMailSnapshot(),
    });

    expect(turn.status).toBe("completed");
    expect(capturedConfirmation).not.toBeNull();
    expect(capturedConfirmation!.safety.category).toBe("external_comm");
    expect(executed.map((a) => a.type)).toEqual([
      "click",
      "type",
      "click",
      "type",
      "click",
      "type",
      "click",
    ]);
    expect(executed[6]).toMatchObject({ type: "click", axNodeId: "send-btn" });
    expect(orch.getTelemetry({ turnId: turn.turnId }).some((s) => s.status === "confirmed")).toBe(
      true,
    );
  });

  it("rejects stale confirmation when active window drifts before approval", async () => {
    const events: DaemonToClientMessage[] = [];
    const executed: AgentAction[] = [];
    const orch = createTestOrchestrator(events, executed);

    orch.subscribe((msg) => {
      if (msg.type === "request_confirmation") {
        queueMicrotask(() => {
          // Simulate focus shifting to Terminal right before user clicked Approve
          orch.updateSnapshot(
            makeMailSnapshot({
              activeAppBundleId: "com.apple.Terminal",
              activeAppName: "Terminal",
              activeWindowTitle: "zsh - production",
            }),
          );
          orch.resolveConfirmation({
            confirmationId: msg.confirmation.confirmationId,
            approved: true,
            currentActiveAppBundleId: "com.apple.Terminal",
            currentActiveWindowTitle: "zsh - production",
          });
        });
      }
    });

    const turn = await orch.submitInstruction({
      text: "click Send",
      snapshot: makeMailSnapshot(),
    });

    expect(turn.status).toBe("aborted");
    expect(turn.summary).toContain("Confirmation rejected");
    expect(executed).toHaveLength(0);
    expect(orch.getTelemetry({ turnId: turn.turnId })[0]?.status).toBe("denied");
  });

  it("aborts immediately (<5ms) on human_takeover", async () => {
    const events: DaemonToClientMessage[] = [];
    const executed: AgentAction[] = [];
    const orch = createTestOrchestrator(events, executed, { delayMs: 500 });

    const turnPromise = orch.submitInstruction({
      text: "compose email to bob@example.com subject Slow body Waiting",
      snapshot: makeMailSnapshot(),
    });

    // Wait briefly for executor to start, then trigger physical mouse takeover
    await new Promise((r) => setTimeout(r, 20));
    const abortStart = performance.now();
    const abortedId = orch.abortCurrentTurn("physical_mouse");
    const abortDurationMs = performance.now() - abortStart;

    const turn = await turnPromise;
    expect(abortedId).toBe(turn.turnId);
    expect(abortDurationMs).toBeLessThan(5);
    expect(turn.status).toBe("aborted");
    expect(orch.getState()).toBe("paused_takeover");
  });

  it("halts autonomous actions and redacts snapshot when privacy blackout app is active", async () => {
    const events: DaemonToClientMessage[] = [];
    const executed: AgentAction[] = [];
    const orch = createTestOrchestrator(events, executed);

    const turn = await orch.submitInstruction({
      text: "click Copy Password",
      snapshot: makeMailSnapshot({
        activeAppBundleId: "com.1password.1password",
        activeAppName: "1Password",
        activeWindowTitle: "Personal Vault",
        imageBase64: "c2VjcmV0LXBpeGVscw==",
      }),
    });

    expect(turn.status).toBe("aborted");
    expect(turn.summary).toContain("Privacy blackout active");
    expect(executed).toHaveLength(0);

    const stored = orch.getLatestSnapshot();
    expect(stored?.imageBase64).toBeUndefined();
    expect(stored?.axNodes).toEqual([]);
    expect(stored?.activeWindowTitle).toBe("[REDACTED]");
    expect(stored?.redactedBundles).toContain("com.1password.1password");
  });

  it("aborts pure-local multi-step canvas shapes mid-batch on human_takeover with zero trailing actions", async () => {
    const events: DaemonToClientMessage[] = [];
    const executed: AgentAction[] = [];
    const configManager = new ConfigManager(loadConfigFromEnv({}, { maxBatchSize: 8 }));
    const siwcClient = new OpenAISiwcClient();
    const decisionRouter = new DecisionProviderRouter(configManager);
    const plannerRouter = new PlannerProviderRouter(configManager, siwcClient);

    const orch = new Orchestrator({
      configManager,
      decisionRouter,
      plannerRouter,
      onEvent: (msg) => events.push(msg),
      actionExecutor: async ({ action, signal }) => {
        if (action.type === "wait") {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, action.ms);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("Wait aborted"));
              },
              { once: true },
            );
          });
        }
        executed.push(action);
        return { ok: true };
      },
    });

    const canvasSnap = makeMailSnapshot({
      activeAppBundleId: "com.google.Chrome",
      activeAppName: "Google Chrome",
      activeWindowTitle: "Skydive Canvas Studio",
      activeUrl: "http://127.0.0.1:4800/canvas",
      axNodes: [],
    });

    const turnPromise = orch.submitInstruction({
      text: "Click multi-step canvas shapes",
      snapshot: canvasSnap,
    });

    // Wait briefly so orchestrator enters acting on the first wait(150)
    await new Promise((r) => setTimeout(r, 25));
    expect(orch.getState()).toBe("acting");

    const abortedId = orch.abortCurrentTurn("physical_mouse");
    const turn = await turnPromise;
    const countAtAbort = executed.length;

    await new Promise((r) => setTimeout(r, 200));
    expect(abortedId).toBe(turn.turnId);
    expect(turn.status).toBe("aborted");
    expect(orch.getState()).toBe("paused_takeover");
    expect(executed.length).toBe(countAtAbort);
    expect(executed.filter((a) => a.type === "click")).toHaveLength(0);
  });

  it("aborts in-flight remote reflex and planner HTTP calls immediately via AbortSignal", async () => {
    let observedSignal: AbortSignal | undefined;
    const hangingFetch: typeof fetch = (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        if (observedSignal?.aborted) {
          reject(new Error("AbortError"));
          return;
        }
        observedSignal?.addEventListener(
          "abort",
          () => reject(new Error("AbortError: fetch aborted")),
          { once: true },
        );
      });
    };

    // 1. Abort during remote decisionRouter.reflex HTTP call
    const cm1 = new ConfigManager(
      loadConfigFromEnv({}, { secrets: { TYPESAFE_API_KEY: "ts-test-key" } }),
    );
    const orch1 = new Orchestrator({
      configManager: cm1,
      decisionRouter: new DecisionProviderRouter(cm1, hangingFetch),
      plannerRouter: new PlannerProviderRouter(cm1, new OpenAISiwcClient({ fetchFn: hangingFetch }), hangingFetch),
    });

    const turn1Promise = orch1.submitInstruction({
      text: "compose email to bob@example.com subject Abort body Test",
      snapshot: makeMailSnapshot(),
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    const t0 = performance.now();
    orch1.abortCurrentTurn("physical_mouse");
    const turn1 = await turn1Promise;
    const elapsedMs = performance.now() - t0;

    expect(observedSignal?.aborted).toBe(true);
    expect(turn1.status).toBe("aborted");
    expect(elapsedMs).toBeLessThan(25);
    expect(orch1.getState()).toBe("paused_takeover");

    // 2. Abort during remote plannerRouter.plan HTTP call (with local heuristic reflex)
    observedSignal = undefined;
    const cm2 = new ConfigManager(
      loadConfigFromEnv(
        {},
        {
          preferredDecisionProvider: "local-heuristic",
          preferredPlannerProvider: "deepseek",
          secrets: { DEEPSEEK_API_KEY: "ds-test-key" },
        },
      ),
    );
    const orch2 = new Orchestrator({
      configManager: cm2,
      decisionRouter: new DecisionProviderRouter(cm2, hangingFetch),
      plannerRouter: new PlannerProviderRouter(cm2, new OpenAISiwcClient({ fetchFn: hangingFetch }), hangingFetch),
    });

    const turn2Promise = orch2.submitInstruction({
      text: "compose email to bob@example.com subject Abort2 body Test",
      snapshot: makeMailSnapshot(),
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    const t1 = performance.now();
    orch2.abortCurrentTurn("stop_button");
    const turn2 = await turn2Promise;
    const elapsedMs2 = performance.now() - t1;

    expect(observedSignal?.aborted).toBe(true);
    expect(turn2.status).toBe("aborted");
    expect(elapsedMs2).toBeLessThan(25);
    expect(orch2.getState()).toBe("paused_takeover");
  });

  it("spoken_answer_only delegates to System 2 Vision LLM when configured and synthesizes rich offline summary otherwise", async () => {
    // 1. Offline mode (no external planner): includes visible AX labels + helpful account hint
    const offlineCm = new ConfigManager(
      loadConfigFromEnv({}, { preferredDecisionProvider: "local-heuristic", secrets: {} }),
    );
    const offlineOrch = new Orchestrator({
      configManager: offlineCm,
      decisionRouter: new DecisionProviderRouter(offlineCm),
      plannerRouter: new PlannerProviderRouter(offlineCm, new OpenAISiwcClient()),
    });

    const offlineTurn = await offlineOrch.submitInstruction({
      text: "What's on my screen right now?",
      snapshot: makeMailSnapshot(),
    });
    expect(offlineTurn.status).toBe("completed");
    expect(offlineTurn.summary).toContain("Mail");
    expect(offlineTurn.summary).toContain("Send");
    expect(offlineTurn.summary).toContain("Menu Bar");

    // 2. Configured external planner: delegates spoken screen question to System 2 instead of hardcoded stub
    const visionFetch: typeof fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  actions: [
                    { type: "speak", text: "You have an email draft ready to send in Mail." },
                    { type: "done", summary: "You have an email draft ready to send in Mail." },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const onlineCm = new ConfigManager(
      loadConfigFromEnv(
        {},
        {
          preferredDecisionProvider: "local-heuristic",
          preferredPlannerProvider: "deepseek",
          secrets: { DEEPSEEK_API_KEY: "ds-test-key" },
        },
      ),
    );
    const onlineOrch = new Orchestrator({
      configManager: onlineCm,
      decisionRouter: new DecisionProviderRouter(onlineCm),
      plannerRouter: new PlannerProviderRouter(
        onlineCm,
        new OpenAISiwcClient({ fetchFn: visionFetch }),
        visionFetch,
      ),
    });

    const onlineTurn = await onlineOrch.submitInstruction({
      text: "What's on my screen right now?",
      snapshot: makeMailSnapshot(),
    });
    expect(onlineTurn.status).toBe("completed");
    expect(onlineTurn.summary).toContain("email draft ready to send");
    expect(visionFetch).toHaveBeenCalledTimes(1);
  });

  it("clears transient cursor_point overlay annotations as soon as a click turn completes", async () => {
    const cm = new ConfigManager(
      loadConfigFromEnv({}, { preferredDecisionProvider: "local-heuristic", preferredPlannerProvider: "local-planner" }),
    );
    const orch = new Orchestrator({
      configManager: cm,
      decisionRouter: new DecisionProviderRouter(cm),
      plannerRouter: new PlannerProviderRouter(cm, new OpenAISiwcClient()),
    });

    const turn = await orch.submitInstruction({
      text: "click Save Draft",
      snapshot: makeMailSnapshot(),
    });
    expect(turn.status).toBe("completed");
    const remaining = orch.getAnnotationManager().getAnnotations();
    expect(remaining.some((a) => a.kind === "cursor_point")).toBe(false);
  });
});
