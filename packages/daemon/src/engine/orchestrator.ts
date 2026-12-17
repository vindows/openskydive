import { randomUUID } from "node:crypto";
import type {
  AgentAction,
  ConfirmationRequest,
  DaemonToClientMessage,
  ExecutionTier,
  MemoryPressureLevel,
  OverlayAnnotation,
  ScreenSnapshot,
  TelemetryStep,
} from "@openskydive/protocol";
import type { ConfigManager } from "../config.js";
import type { DecisionProviderRouter } from "../providers/decision.js";
import type { PlannerProviderRouter } from "../providers/planner.js";
import type { DebugTelemetryCollector } from "../telemetry/debug-telemetry.js";
import { AnnotationManager } from "./annotations.js";
import { FrameStreamEngine } from "./frame-stream.js";
import {
  LocalEscalationController,
  type MemoryPressureResult,
} from "./local-escalation.js";
import { MacroCompiler } from "./macro-compiler.js";
import {
  applyPrivacyBlackout,
  evaluateActionSafety,
  extractActionTargetPoint,
  findTargetAxNode,
  verifyTargetUnchanged,
} from "./safety.js";
import { isInformationalQuestion, matchTier0 } from "./tier0.js";

export type DaemonState =
  | "idle"
  | "listening"
  | "thinking"
  | "acting"
  | "awaiting_confirmation"
  | "paused_takeover"
  | "error";

export type AbortReason =
  | "physical_mouse"
  | "physical_keyboard"
  | "double_esc"
  | "stop_button"
  | "new_instruction"
  | "barge_in"
  | "shutdown";

export interface ActionExecutionParams {
  turnId: number;
  actionIndex: number;
  action: AgentAction;
  tier: ExecutionTier;
  signal: AbortSignal;
}

export interface ActionExecutionResult {
  ok: boolean;
  error?: string;
  snapshotAfter?: ScreenSnapshot;
}

export type ActionExecutor = (params: ActionExecutionParams) => Promise<ActionExecutionResult>;

export interface TurnRecord {
  turnId: number;
  instruction: string;
  source: "voice" | "text" | "partial_voice";
  status: "running" | "completed" | "aborted" | "failed";
  summary: string;
  startedAtMs: number;
  completedAtMs?: number;
  totalLatencyMs: number;
  stepsExecuted: number;
}

export interface ConfirmationResponseInput {
  confirmationId: string;
  approved: boolean;
  currentActiveAppBundleId?: string;
  currentActiveWindowTitle?: string;
}

interface PendingConfirmation {
  request: ConfirmationRequest;
  resolve: (response: ConfirmationResponseInput) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface OrchestratorOptions {
  configManager: ConfigManager;
  decisionRouter: DecisionProviderRouter;
  plannerRouter: PlannerProviderRouter;
  frameStream?: FrameStreamEngine;
  annotationManager?: AnnotationManager;
  macroCompiler?: MacroCompiler;
  localEscalation?: LocalEscalationController;
  debugTelemetry?: DebugTelemetryCollector;
  actionExecutor?: ActionExecutor;
  onEvent?: (message: DaemonToClientMessage) => void;
  maxTelemetryHistory?: number;
  maxTurnHistory?: number;
}

export interface SubmitInstructionInput {
  text: string;
  source?: "voice" | "text" | "partial_voice";
  snapshot?: ScreenSnapshot;
  maxSteps?: number;
  fromBargeInPivot?: boolean;
}

function summarizeActionForChecklist(action: AgentAction): string {
  switch (action.type) {
    case "click":
      return `Click ${action.label ?? `(${action.x}, ${action.y})`}`;
    case "type":
      return `Type "${action.text.slice(0, 28)}${action.text.length > 28 ? "..." : ""}"`;
    case "focus_app":
      return `Focus ${action.appName}`;
    case "open_url":
      return `Open ${action.url}`;
    case "hotkey":
      return `Press ${action.keys.join("+")}`;
    case "scroll":
      return `Scroll ${action.deltaY >= 0 ? "down" : "up"}`;
    case "drag":
      return `Drag to (${action.toX}, ${action.toY})`;
    case "move":
      return `Move cursor to (${action.x}, ${action.y})`;
    case "wait":
      return `Wait ${action.ms}ms`;
    case "speak":
      return `Speak "${action.text.slice(0, 28)}"`;
    case "shell":
      return `Run shell command`;
    case "applescript":
      return `Run AppleScript`;
    case "annotate":
      return `Annotate overlay`;
    case "done":
      return action.summary;
  }
}

export class Orchestrator {
  private readonly configManager: ConfigManager;
  private readonly decisionRouter: DecisionProviderRouter;
  private readonly plannerRouter: PlannerProviderRouter;
  private readonly frameStream: FrameStreamEngine;
  private readonly annotationManager: AnnotationManager;
  private readonly macroCompiler: MacroCompiler;
  private readonly localEscalation: LocalEscalationController;
  private readonly debugTelemetry?: DebugTelemetryCollector;
  private actionExecutor: ActionExecutor;
  private readonly listeners = new Set<(message: DaemonToClientMessage) => void>();
  private readonly maxTelemetryHistory: number;
  private readonly maxTurnHistory: number;

  private turnCounter = 0;
  private activeTurnId: number | null = null;
  private activeAbortController: AbortController | null = null;
  private activeAbortReason: AbortReason | null = null;
  private lastVoiceBargeInMs: number | null = null;
  private lastAbortedTurnId: number | null = null;

  private state: DaemonState = "idle";
  private statusMessage = "Ready";
  private memoryPressure: MemoryPressureLevel = "normal";

  private latestSnapshot: ScreenSnapshot | null = null;
  private telemetrySteps: TelemetryStep[] = [];
  private turnHistory: TurnRecord[] = [];
  private pendingConfirmations = new Map<string, PendingConfirmation>();

  constructor(options: OrchestratorOptions) {
    this.configManager = options.configManager;
    this.decisionRouter = options.decisionRouter;
    this.plannerRouter = options.plannerRouter;
    this.frameStream = options.frameStream ?? new FrameStreamEngine();
    this.annotationManager = options.annotationManager ?? new AnnotationManager();
    this.macroCompiler = options.macroCompiler ?? new MacroCompiler();
    this.localEscalation =
      options.localEscalation ??
      new LocalEscalationController({
        initialLocalModelsEnabled: this.configManager.getConfig().localModelsEnabled,
        onLocalModelsEnabledChange: (enabled) => {
          this.configManager.update({ localModelsEnabled: enabled });
        },
      });
    this.debugTelemetry = options.debugTelemetry;
    this.actionExecutor =
      options.actionExecutor ??
      (async () => ({
        ok: true,
      }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
    this.maxTelemetryHistory = options.maxTelemetryHistory ?? 500;
    this.maxTurnHistory = options.maxTurnHistory ?? 100;

    this.annotationManager.subscribe((annotations) => {
      this.emit({ type: "overlay_update", annotations });
    });
  }

  getFrameStream(): FrameStreamEngine {
    return this.frameStream;
  }

  getAnnotationManager(): AnnotationManager {
    return this.annotationManager;
  }

  getMacroCompiler(): MacroCompiler {
    return this.macroCompiler;
  }

  getLocalEscalation(): LocalEscalationController {
    return this.localEscalation;
  }

  setActionExecutor(executor: ActionExecutor): void {
    this.actionExecutor = executor;
  }

  subscribe(listener: (message: DaemonToClientMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(message: DaemonToClientMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        // Never allow a bad listener to break orchestration
      }
    }
  }

  private setState(state: DaemonState, message?: string, turnId?: number): void {
    this.state = state;
    if (message !== undefined) {
      this.statusMessage = message;
    }
    this.emit({
      type: "status",
      state,
      turnId: turnId ?? this.activeTurnId ?? undefined,
      message: this.statusMessage,
      localModelsEnabled: this.configManager.getConfig().localModelsEnabled,
    });
  }

  getState(): DaemonState {
    return this.state;
  }

  getStatusMessage(): string {
    return this.statusMessage;
  }

  getActiveTurnId(): number | null {
    return this.activeTurnId;
  }

  getCurrentTurnCounter(): number {
    return this.turnCounter;
  }

  getLatestSnapshot(): ScreenSnapshot | null {
    return this.latestSnapshot;
  }

  getAnnotations(): OverlayAnnotation[] {
    return this.annotationManager.getAnnotations();
  }

  getPendingConfirmations(): ConfirmationRequest[] {
    return [...this.pendingConfirmations.values()].map((p) => p.request);
  }

  getTelemetry(filter?: { turnId?: number; limit?: number }): TelemetryStep[] {
    let items = this.telemetrySteps;
    if (filter?.turnId !== undefined) {
      items = items.filter((s) => s.turnId === filter.turnId);
    }
    if (filter?.limit !== undefined && filter.limit > 0) {
      items = items.slice(-filter.limit);
    }
    return [...items];
  }

  getTurnHistory(limit?: number): TurnRecord[] {
    if (limit !== undefined && limit > 0) {
      return this.turnHistory.slice(-limit);
    }
    return [...this.turnHistory];
  }

  getMemoryPressure(): MemoryPressureLevel {
    return this.localEscalation.getMemoryPressure();
  }

  updateSnapshot(rawSnapshot: ScreenSnapshot): ScreenSnapshot {
    const safeSnapshot = applyPrivacyBlackout(rawSnapshot, this.configManager.getConfig());
    const entry = this.frameStream.ingest(safeSnapshot);
    this.latestSnapshot = entry.snapshot;
    return entry.snapshot;
  }

  async handleMemoryPressure(
    level: MemoryPressureLevel,
    freeRamMb?: number,
  ): Promise<MemoryPressureResult> {
    this.memoryPressure = level;
    const mlxUrl = this.configManager.getSecrets().LOCAL_MLX_URL;
    const result = await this.localEscalation.handleMemoryPressure(level, freeRamMb, mlxUrl);
    this.configManager.update({ localModelsEnabled: result.localModelsEnabled });

    if (level === "critical") {
      this.setState(
        this.state,
        `Critical memory pressure (${freeRamMb ?? "?"} MB free) — local models disabled`,
      );
    } else if (level === "warning") {
      this.setState(
        this.state,
        `Memory pressure warning (${freeRamMb ?? "?"} MB free) — local models unloaded`,
      );
    } else {
      this.setState(
        this.state,
        result.localModelsEnabled
          ? "Memory pressure normal — local models enabled"
          : "Memory pressure normal",
      );
    }

    return result;
  }

  handleClearAnnotation(annotationId?: string): void {
    this.annotationManager.clearAnnotation(annotationId);
  }

  setListening(partialTranscript?: string): void {
    if (this.activeTurnId === null) {
      this.setState("listening", partialTranscript ? `Listening: ${partialTranscript}` : "Listening");
    }
  }

  setIdle(message = "Idle"): void {
    if (this.activeTurnId === null) {
      this.setState("idle", message);
    }
  }

  getLastVoiceBargeInMs(): number | null {
    return this.lastVoiceBargeInMs;
  }

  getLastAbortedTurnId(): number | null {
    return this.lastAbortedTurnId;
  }

  resolveConfirmation(response: ConfirmationResponseInput): boolean {
    const pending = this.pendingConfirmations.get(response.confirmationId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingConfirmations.delete(response.confirmationId);
    pending.resolve(response);
    return true;
  }

  /**
   * Immediately cancels any active turn and rejects pending confirmation/action awaits (<5ms).
   */
  abortCurrentTurn(reason: AbortReason): number | null {
    const abortedTurnId = this.activeTurnId;
    this.activeAbortReason = reason;

    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new Error(`Turn aborted: ${reason}`));
    }

    for (const [id, pending] of this.pendingConfirmations.entries()) {
      clearTimeout(pending.timer);
      this.pendingConfirmations.delete(id);
      pending.reject(new Error(`Confirmation aborted: ${reason}`));
    }

    const takeover =
      reason === "physical_mouse" ||
      reason === "physical_keyboard" ||
      reason === "double_esc" ||
      reason === "stop_button";

    if (reason === "barge_in" || takeover) {
      this.lastVoiceBargeInMs = Date.now();
      this.lastAbortedTurnId = abortedTurnId;
    }

    if (takeover) {
      this.setState("paused_takeover", `Paused due to ${reason}`, abortedTurnId ?? undefined);
    } else if (abortedTurnId === null) {
      this.setState("idle", "Idle");
    }

    return abortedTurnId;
  }

  private recordTelemetry(step: TelemetryStep): void {
    this.telemetrySteps.push(step);
    if (this.telemetrySteps.length > this.maxTelemetryHistory) {
      this.telemetrySteps.splice(0, this.telemetrySteps.length - this.maxTelemetryHistory);
    }
    this.emit({ type: "telemetry", step });
  }

  private recordTurn(record: TurnRecord): void {
    const existingIdx = this.turnHistory.findIndex((t) => t.turnId === record.turnId);
    if (existingIdx >= 0) {
      this.turnHistory[existingIdx] = record;
    } else {
      this.turnHistory.push(record);
      if (this.turnHistory.length > this.maxTurnHistory) {
        this.turnHistory.splice(0, this.turnHistory.length - this.maxTurnHistory);
      }
    }
  }

  private pushOverlayAnnotation(annotation: OverlayAnnotation): void {
    this.annotationManager.addAnnotation(annotation);
  }

  private awaitConfirmation(
    request: ConfirmationRequest,
    signal: AbortSignal,
  ): Promise<ConfirmationResponseInput> {
    if (signal.aborted) {
      return Promise.reject(new Error("Turn aborted before confirmation"));
    }

    const timeoutMs = this.configManager.getConfig().confirmationPolicy.confirmationTimeoutMs;

    return new Promise<ConfirmationResponseInput>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pendingConfirmations.get(request.confirmationId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingConfirmations.delete(request.confirmationId);
        }
        reject(new Error("Confirmation aborted"));
      };

      signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        this.pendingConfirmations.delete(request.confirmationId);
        reject(new Error("Confirmation timed out"));
      }, timeoutMs);
      timer.unref?.();

      this.pendingConfirmations.set(request.confirmationId, {
        request,
        timer,
        resolve: (resp) => {
          signal.removeEventListener("abort", onAbort);
          resolve(resp);
        },
        reject: (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      this.setState("awaiting_confirmation", request.safety.reason, request.turnId);
      this.emit({ type: "request_confirmation", confirmation: request });
    });
  }

  async submitInstruction(input: SubmitInstructionInput): Promise<TurnRecord> {
    // Cancel any existing active turn immediately before starting the new turn
    if (this.activeTurnId !== null) {
      this.abortCurrentTurn("new_instruction");
    }

    const turnId = ++this.turnCounter;
    const startedAtMs = Date.now();
    const startPerf = performance.now();
    const abortController = new AbortController();
    const signal = abortController.signal;

    this.activeTurnId = turnId;
    this.activeAbortController = abortController;
    this.activeAbortReason = null;

    const source = input.source ?? "text";
    const maxSteps = Math.max(1, Math.min(30, input.maxSteps ?? 12));

    const record: TurnRecord = {
      turnId,
      instruction: input.text,
      source,
      status: "running",
      summary: "",
      startedAtMs,
      totalLatencyMs: 0,
      stepsExecuted: 0,
    };
    this.recordTurn(record);

    if (input.snapshot) {
      this.updateSnapshot(input.snapshot);
    }

    this.emit({ type: "turn_started", turnId, instruction: input.text });
    this.setState("thinking", `Planning: ${input.text}`, turnId);

    const startSnap = this.latestSnapshot;
    const publicCfg = this.configManager.getPublicConfig();
    this.debugTelemetry?.record({
      kind: "turn.start",
      name: "submitInstruction",
      turnId,
      attributes: {
        instruction: input.text,
        source,
        activeAppName: startSnap?.activeAppName,
        activeAppBundleId: startSnap?.activeAppBundleId,
        activeWindowTitle: startSnap?.activeWindowTitle,
        activeUrl: startSnap?.activeUrl,
        axNodeCount: startSnap?.axNodes.length ?? 0,
        hasScreenshot: Boolean(startSnap?.imageBase64),
        configuredProviders: Object.entries(publicCfg.providers)
          .filter(([, v]) => v.configured)
          .map(([k]) => k),
      },
    });

    const turnSteps: TelemetryStep[] = [];
    let stepIndex = 0;
    let finalStatus: "completed" | "aborted" | "failed" = "completed";
    let finalSummary = "";
    let matchedMacroId: string | null = null;
    let executedViaMacro = false;

    const defaultSnapshot = (): ScreenSnapshot =>
      this.latestSnapshot ?? {
        frameId: `synthetic-${turnId}`,
        timestampMs: Date.now(),
        display: {
          id: "primary",
          widthPoints: 1440,
          heightPoints: 900,
          scaleFactor: 1,
          frame: { x: 0, y: 0, width: 1440, height: 900 },
          isCursorScreen: true,
        },
        activeAppBundleId: "unknown.app",
        activeAppName: "Unknown",
        activeWindowTitle: "",
        imageMimeType: "image/jpeg",
        redactedBundles: [],
        axNodes: [],
        settled: true,
      };

    try {
      let loopCount = 0;
      const maxLoops = maxSteps;

      while (stepIndex < maxSteps && loopCount < maxLoops) {
        if (signal.aborted) {
          finalStatus = "aborted";
          finalSummary = `Aborted (${this.activeAbortReason ?? "cancelled"})`;
          break;
        }

        loopCount++;
        const config = this.configManager.getConfig();
        const currentSnapshot = applyPrivacyBlackout(defaultSnapshot(), config);
        this.latestSnapshot = currentSnapshot;

        // If privacy blackout is active, refuse autonomous action on redacted content
        if (currentSnapshot.redactedBundles.includes(currentSnapshot.activeAppBundleId)) {
          const blackoutSafety = evaluateActionSafety(
            { type: "wait", ms: 10 },
            currentSnapshot,
            config,
          );
          finalStatus = "aborted";
          finalSummary = `Privacy blackout active for ${currentSnapshot.activeAppBundleId}; screen content redacted and autonomous actions halted.`;
          this.recordTelemetry({
            turnId,
            stepIndex: stepIndex++,
            tier: "tier0_deterministic",
            provider: "safety-firewall",
            model: "privacy-blackout",
            latencyMs: 0,
            costUsdEstimate: 0,
            action: { type: "done", summary: finalSummary },
            status: "aborted",
            timestampMs: Date.now(),
            error: blackoutSafety.reason,
          });
          break;
        }

        let batchTier: ExecutionTier = "tier2_fast_cloud";
        let batchProvider = "local-planner";
        let batchModel = "deterministic-ax-planner-v1";
        let batchLatencyMs = 0;
        let batchCostUsd = 0;
        let batchActions: AgentAction[] = [];
        let forceConfirmation = false;

        // Step 0: Compiled Macro Fast-Path (<5ms, 0 LLM tokens, still Safety Firewall gated)
        if (loopCount === 1) {
          const macroMatch = this.macroCompiler.match(
            input.text,
            currentSnapshot.activeAppBundleId,
          );
          if (macroMatch && macroMatch.macro.steps.length > 0) {
            batchTier = "macro_compiled";
            batchProvider = "macro-compiler";
            batchModel = `macro:${macroMatch.macro.id}`;
            batchLatencyMs = macroMatch.latencyMs;
            batchCostUsd = 0;
            batchActions = macroMatch.macro.steps;
            matchedMacroId = macroMatch.macro.id;
            executedViaMacro = true;
          }
        }

        // Tier 0: deterministic fast-path on first loop iteration
        if (batchActions.length === 0 && loopCount === 1 && config.tier0Enabled) {
          const tier0 = matchTier0(input.text, currentSnapshot, {
            cursorSpeed: config.cursorSpeed,
          });
          this.debugTelemetry?.record({
            kind: "tier0.evaluate",
            name: tier0 ? `hit:${tier0.rule}` : "miss",
            turnId,
            durationMs: tier0?.latencyMs ?? 0,
            attributes: {
              matched: Boolean(tier0),
              rule: tier0?.rule,
              matchedNodeId: tier0?.matchedNode?.id,
              matchedNodeTitle: tier0?.matchedNode?.title,
              actionTypes: tier0?.actions.map((a) => a.type) ?? [],
            },
          });
          if (tier0 && tier0.actions.length > 0) {
            batchTier = "tier0_deterministic";
            batchProvider = "tier0";
            batchModel = `deterministic:${tier0.rule}`;
            batchLatencyMs = Number(tier0.latencyMs.toFixed(2));
            batchCostUsd = 0;
            batchActions = tier0.actions;
          }
        }

        // Tier 1 (System 1 Reflex) -> optional direct AX click or escalate to Tier 2
        if (batchActions.length === 0) {
          const reflex = await this.decisionRouter.reflex({
            instruction: input.text,
            snapshot: currentSnapshot,
            previousAction: turnSteps[turnSteps.length - 1]?.action,
            sessionId: `turn-${turnId}`,
            signal,
          });
          this.debugTelemetry?.record({
            kind: "tier1.reflex",
            name: reflex.provider,
            turnId,
            durationMs: reflex.latencyMs,
            attributes: {
              provider: reflex.provider,
              recommendedTier: reflex.recommendedTier,
              selectedAxNodeId: reflex.selectedAxNodeId,
              selectedAxConfidence: reflex.selectedAxConfidence,
              needsConfirmation: reflex.needsConfirmation,
              loopCount,
            },
          });

          if (signal.aborted) {
            finalStatus = "aborted";
            finalSummary = `Aborted (${this.activeAbortReason ?? "cancelled"})`;
            break;
          }

          if (!input.fromBargeInPivot && reflex.userInterrupted >= 0.85) {
            finalStatus = "aborted";
            finalSummary = "User interruption detected by System 1 reflex";
            break;
          }

          const reflexTier: ExecutionTier =
            reflex.provider === "local-mlx" ? "tier1_local_mlx" : "tier1_system1_decision";
          const reflexModel =
            reflex.provider === "local-mlx" ? "qwen3-vl-2b-8bit-scorer" : "reflex";

          if (reflex.recommendedTier === "spoken_answer_only" && !this.plannerRouter.hasExternalPlanner()) {
            const visibleTitles = Array.from(
              new Set(
                currentSnapshot.axNodes
                  .map((n) => (n.title || n.value || "").trim())
                  .filter((t) => t.length >= 2 && t.length <= 48),
              ),
            ).slice(0, 6);
            const appLabel = currentSnapshot.activeAppName || "your Mac";
            const titlePart = currentSnapshot.activeWindowTitle
              ? `: ${currentSnapshot.activeWindowTitle}`
              : "";
            const urlPart = currentSnapshot.activeUrl ? ` (${currentSnapshot.activeUrl})` : "";
            const detailsPart =
              visibleTitles.length > 0
                ? ` Visible items include ${visibleTitles.join(", ")}.`
                : "";
            const setupHint =
              " Connect ChatGPT, OpenCode, or Claude in Menu Bar → Accounts for full AI vision and clicking.";
            const spokenAnswer = `You're in ${appLabel}${titlePart}${urlPart}.${detailsPart}${setupHint}`;

            batchTier = reflexTier;
            batchProvider = reflex.provider;
            batchModel = reflexModel;
            batchLatencyMs = reflex.latencyMs;
            batchActions = [
              {
                type: "speak",
                text: spokenAnswer,
              },
              {
                type: "done",
                summary: spokenAnswer,
              },
            ];
          } else if (
            loopCount === 1 &&
            !isInformationalQuestion(input.text) &&
            reflex.recommendedTier === "ax_direct_click" &&
            reflex.selectedAxNodeId &&
            (reflex.selectedAxConfidence ?? 0) >= this.localEscalation.getConfidenceThreshold()
          ) {
            const node = currentSnapshot.axNodes.find((n) => n.id === reflex.selectedAxNodeId);
            if (node && node.enabled) {
              batchTier = reflexTier;
              batchProvider = reflex.provider;
              batchModel = reflexModel;
              batchLatencyMs = reflex.latencyMs;
              batchActions = [
                {
                  type: "click",
                  x: Math.round(node.bounds.x + node.bounds.width / 2),
                  y: Math.round(node.bounds.y + node.bounds.height / 2),
                  button: "left",
                  clicks: 1,
                  axNodeId: node.id,
                  label: node.title,
                  speed: config.cursorSpeed,
                },
              ];
            }
          }
        }

        // Tier 2: Batched System 2 Planner
        if (batchActions.length === 0) {
          const planResult = await this.plannerRouter.plan({
            instruction: input.text,
            snapshot: currentSnapshot,
            previousSteps: turnSteps,
            maxActions: Math.min(config.maxBatchSize, maxSteps - stepIndex),
            sessionId: `turn-${turnId}`,
            turnId,
            cursorSpeed: config.cursorSpeed,
            signal,
          });
          this.debugTelemetry?.record({
            kind: "tier2.plan",
            name: planResult.provider,
            turnId,
            durationMs: planResult.latencyMs,
            attributes: {
              provider: planResult.provider,
              model: planResult.model,
              tier: planResult.tier,
              actionCount: planResult.actions.length,
              actionTypes: planResult.actions.map((a) => a.type),
              costUsdEstimate: planResult.costUsdEstimate,
              loopCount,
            },
          });

          if (signal.aborted) {
            finalStatus = "aborted";
            finalSummary = `Aborted (${this.activeAbortReason ?? "cancelled"})`;
            break;
          }

          batchTier =
            planResult.tier ??
            (planResult.provider === "local-planner" || planResult.provider === "local-mlx"
              ? "tier2_local_cua"
              : "tier2_fast_cloud");
          batchProvider = planResult.provider;
          batchModel = planResult.model;
          batchLatencyMs = planResult.latencyMs;
          batchCostUsd = planResult.costUsdEstimate;
          batchActions = planResult.actions;
          forceConfirmation = Boolean(planResult.requiresConfirmation);
        }

        if (batchActions.length === 0) {
          finalStatus = "completed";
          finalSummary = "No further actions required";
          break;
        }

        // Execute batch sequentially with mandatory Safety Firewall before every action
        let turnDone = false;
        let turnHalted = false;
        const perActionCost =
          batchActions.length > 0 ? Number((batchCostUsd / batchActions.length).toFixed(6)) : 0;

        // Multi-step batches (2+ executable actions) automatically emit a live checklist overlay
        const executableIndices: number[] = [];
        for (let idx = 0; idx < batchActions.length; idx++) {
          const t = batchActions[idx].type;
          if (t !== "done" && t !== "annotate") {
            executableIndices.push(idx);
          }
        }
        const checklistId = executableIndices.length >= 2 ? `checklist-turn-${turnId}` : null;
        if (checklistId) {
          this.pushOverlayAnnotation({
            id: checklistId,
            kind: "checklist",
            x: Math.max(24, currentSnapshot.display.widthPoints - 320),
            y: 24,
            width: 296,
            text: input.text.slice(0, 64),
            items: executableIndices.map((idx) => ({
              id: `step-${idx}`,
              text: summarizeActionForChecklist(batchActions[idx]),
              checked: false,
            })),
            color: "#3B82F6",
            backgroundColor: "#0F172AE0",
            ttlMs: 30_000,
            dismissible: true,
          });
        }

        for (let i = 0; i < batchActions.length; i++) {
          if (signal.aborted) {
            finalStatus = "aborted";
            finalSummary = `Aborted (${this.activeAbortReason ?? "cancelled"})`;
            turnHalted = true;
            break;
          }

          const action = batchActions[i];
          const preSnapshot = this.latestSnapshot ?? currentSnapshot;
          const prevBundleId = preSnapshot.activeAppBundleId;

          if (action.type === "done") {
            const step: TelemetryStep = {
              turnId,
              stepIndex: stepIndex++,
              tier: batchTier,
              provider: batchProvider,
              model: batchModel,
              latencyMs: i === 0 ? batchLatencyMs : 0,
              costUsdEstimate: perActionCost,
              action,
              status: "executed",
              timestampMs: Date.now(),
            };
            turnSteps.push(step);
            this.recordTelemetry(step);
            finalSummary = action.summary;
            turnDone = true;
            break;
          }

          if (action.type === "annotate") {
            this.pushOverlayAnnotation(action.annotation);
            const step: TelemetryStep = {
              turnId,
              stepIndex: stepIndex++,
              tier: batchTier,
              provider: batchProvider,
              model: batchModel,
              latencyMs: i === 0 ? batchLatencyMs : 0,
              costUsdEstimate: perActionCost,
              action,
              status: "executed",
              timestampMs: Date.now(),
            };
            turnSteps.push(step);
            this.recordTelemetry(step);
            continue;
          }

          // Safety Firewall check before EVERY action
          let safety = evaluateActionSafety(action, preSnapshot, config);
          if (forceConfirmation && !safety.requiresConfirmation && safety.risk === "safe") {
            safety = {
              ...safety,
              risk: "high",
              requiresConfirmation: true,
              reason: "Model safety_decision requested explicit user confirmation",
            };
          }

          if (safety.risk === "blocked") {
            const step: TelemetryStep = {
              turnId,
              stepIndex: stepIndex++,
              tier: batchTier,
              provider: batchProvider,
              model: batchModel,
              latencyMs: i === 0 ? batchLatencyMs : 0,
              costUsdEstimate: perActionCost,
              action,
              status: "denied",
              timestampMs: Date.now(),
              error: safety.reason,
            };
            turnSteps.push(step);
            this.recordTelemetry(step);
            finalStatus = "aborted";
            finalSummary = `Blocked by Safety Firewall: ${safety.reason}`;
            turnHalted = true;
            break;
          }

          let wasConfirmed = false;
          if (safety.requiresConfirmation) {
            const targetNode = findTargetAxNode(action, preSnapshot);
            const targetPoint = extractActionTargetPoint(action, targetNode);

            const confirmationRequest: ConfirmationRequest = {
              confirmationId: randomUUID(),
              turnId,
              action,
              safety,
              targetPoint,
              activeAppBundleId: preSnapshot.activeAppBundleId,
              activeWindowTitle: preSnapshot.activeWindowTitle,
              createdAtMs: Date.now(),
            };

            let resp: ConfirmationResponseInput;
            try {
              resp = await this.awaitConfirmation(confirmationRequest, signal);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              const step: TelemetryStep = {
                turnId,
                stepIndex: stepIndex++,
                tier: batchTier,
                provider: batchProvider,
                model: batchModel,
                latencyMs: i === 0 ? batchLatencyMs : 0,
                costUsdEstimate: perActionCost,
                action,
                status: signal.aborted ? "aborted" : "denied",
                timestampMs: Date.now(),
                error: errMsg,
              };
              turnSteps.push(step);
              this.recordTelemetry(step);
              finalStatus = "aborted";
              finalSummary = errMsg;
              turnHalted = true;
              break;
            }

            if (!resp.approved) {
              const step: TelemetryStep = {
                turnId,
                stepIndex: stepIndex++,
                tier: batchTier,
                provider: batchProvider,
                model: batchModel,
                latencyMs: i === 0 ? batchLatencyMs : 0,
                costUsdEstimate: perActionCost,
                action,
                status: "denied",
                timestampMs: Date.now(),
                error: "User denied confirmation",
              };
              turnSteps.push(step);
              this.recordTelemetry(step);
              finalStatus = "aborted";
              finalSummary = "Action denied by user";
              turnHalted = true;
              break;
            }

            // Re-verify target fingerprint against current snapshot and client response!
            const postConfirmSnapshot = this.latestSnapshot ?? preSnapshot;
            const verification = verifyTargetUnchanged(confirmationRequest, {
              activeAppBundleId:
                resp.currentActiveAppBundleId ?? postConfirmSnapshot.activeAppBundleId,
              activeWindowTitle:
                resp.currentActiveWindowTitle ?? postConfirmSnapshot.activeWindowTitle,
              snapshot: postConfirmSnapshot,
            });

            if (!verification.valid) {
              const step: TelemetryStep = {
                turnId,
                stepIndex: stepIndex++,
                tier: batchTier,
                provider: batchProvider,
                model: batchModel,
                latencyMs: i === 0 ? batchLatencyMs : 0,
                costUsdEstimate: perActionCost,
                action,
                status: "denied",
                timestampMs: Date.now(),
                error: verification.reason ?? "Target changed before confirmation",
              };
              turnSteps.push(step);
              this.recordTelemetry(step);
              finalStatus = "aborted";
              finalSummary = `Confirmation rejected: ${verification.reason}`;
              turnHalted = true;
              break;
            }

            wasConfirmed = true;
          }

          // Emit cursor & vector overlay guidance for pointer/target actions and caption overlay for speech
          const activeTargetNode = findTargetAxNode(action, preSnapshot);
          const activeTargetPoint = extractActionTargetPoint(action, activeTargetNode);

          if (action.type === "click" || action.type === "move") {
            this.pushOverlayAnnotation({
              id: `cursor-turn-${turnId}`,
              kind: "cursor_point",
              x: action.x,
              y: action.y,
              text: action.type === "click" ? action.label : undefined,
              color: "#3B82F6",
              ttlMs: 1200,
              dismissible: true,
            });
          } else if (action.type === "speak") {
            this.pushOverlayAnnotation({
              id: `speak-turn-${turnId}`,
              kind: "label",
              x: Math.round(preSnapshot.display.widthPoints / 2),
              y: 48,
              text: action.text,
              color: "#10B981",
              ttlMs: 5000,
              dismissible: true,
            });
          }

          if (checklistId && activeTargetPoint) {
            this.pushOverlayAnnotation({
              id: `target-circle-turn-${turnId}`,
              kind: "circle",
              x: activeTargetPoint.x,
              y: activeTargetPoint.y,
              width: 44,
              height: 44,
              color: "#3B82F6",
              ttlMs: 4000,
              dismissible: true,
            });
            this.pushOverlayAnnotation({
              id: `target-arrow-turn-${turnId}`,
              kind: "arrow",
              x: Math.max(12, activeTargetPoint.x - 72),
              y: Math.max(12, activeTargetPoint.y - 48),
              toX: activeTargetPoint.x,
              toY: activeTargetPoint.y,
              color: "#60A5FA",
              ttlMs: 4000,
              dismissible: true,
            });
            this.pushOverlayAnnotation({
              id: `target-label-turn-${turnId}`,
              kind: "label",
              x: activeTargetPoint.x,
              y: Math.max(16, activeTargetPoint.y - 34),
              text: summarizeActionForChecklist(action),
              color: "#3B82F6",
              ttlMs: 4000,
              dismissible: true,
            });
          }

          this.setState("acting", `Executing ${action.type}`, turnId);
          const actionStart = performance.now();
          let execResult: ActionExecutionResult;

          try {
            execResult = await this.actionExecutor({
              turnId,
              actionIndex: stepIndex,
              action,
              tier: batchTier,
              signal,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const aborted = signal.aborted;
            const step: TelemetryStep = {
              turnId,
              stepIndex: stepIndex++,
              tier: batchTier,
              provider: batchProvider,
              model: batchModel,
              latencyMs: Math.max(1, Math.round(performance.now() - actionStart)),
              costUsdEstimate: perActionCost,
              action,
              status: aborted ? "aborted" : "failed",
              timestampMs: Date.now(),
              error: errMsg,
            };
            turnSteps.push(step);
            this.recordTelemetry(step);
            finalStatus = aborted ? "aborted" : "failed";
            finalSummary = errMsg;
            turnHalted = true;
            break;
          }

          const stepLatency =
            (i === 0 ? batchLatencyMs : 0) + Math.max(0, Math.round(performance.now() - actionStart));

          const step: TelemetryStep = {
            turnId,
            stepIndex: stepIndex++,
            tier: batchTier,
            provider: batchProvider,
            model: batchModel,
            latencyMs: stepLatency,
            costUsdEstimate: perActionCost,
            action,
            status: execResult.ok ? (wasConfirmed ? "confirmed" : "executed") : "failed",
            timestampMs: Date.now(),
            error: execResult.ok ? undefined : execResult.error ?? "Action execution failed",
          };
          turnSteps.push(step);
          this.recordTelemetry(step);
          this.debugTelemetry?.record({
            kind: "action.execute",
            name: action.type,
            status: execResult.ok ? "ok" : "error",
            turnId,
            durationMs: Math.max(0, Math.round(performance.now() - actionStart)),
            attributes: {
              actionType: action.type,
              tier: batchTier,
              provider: batchProvider,
              summary: summarizeActionForChecklist(action),
              wasConfirmed,
            },
            error: execResult.ok ? undefined : execResult.error ?? "Action execution failed",
          });

          if (execResult.snapshotAfter) {
            this.updateSnapshot(execResult.snapshotAfter);
          }

          if (execResult.ok && checklistId) {
            this.annotationManager.updateChecklistItem(checklistId, `step-${i}`, true);
          }

          if (!execResult.ok) {
            // Abort remainder of batch on action failure
            if (i < batchActions.length - 1) {
              break;
            }
            finalStatus = "failed";
            finalSummary = execResult.error ?? `Action ${action.type} failed`;
            turnHalted = true;
            break;
          }

          // Abort remainder of batch if active app focus shifted unexpectedly mid-batch
          if (
            i < batchActions.length - 1 &&
            action.type !== "focus_app" &&
            action.type !== "open_url" &&
            this.latestSnapshot &&
            this.latestSnapshot.activeAppBundleId !== prevBundleId
          ) {
            break;
          }
        }

        if (turnDone || turnHalted) {
          break;
        }

        // Tier 0, Tier 1, and compiled macro batches complete cleanly in one iteration
        if (
          batchTier === "tier0_deterministic" ||
          batchTier === "tier1_system1_decision" ||
          batchTier === "tier1_local_mlx" ||
          batchTier === "macro_compiled"
        ) {
          finalStatus = "completed";
          finalSummary =
            batchTier === "macro_compiled"
              ? `Executed ${batchActions.length} compiled macro step(s)`
              : `Executed ${batchActions.map((a) => a.type).join(", ")} via ${batchTier}`;
          break;
        }

        // Pure verbal answers to informational questions should complete immediately without re-querying the planner
        if (
          isInformationalQuestion(input.text) &&
          batchActions.length > 0 &&
          batchActions.every((a) => a.type === "speak")
        ) {
          const lastSpeak = batchActions[batchActions.length - 1];
          finalStatus = "completed";
          finalSummary =
            lastSpeak?.type === "speak" && lastSpeak.text.trim()
              ? lastSpeak.text.trim()
              : "Answered verbally";
          break;
        }

        // Wait briefly on FrameStreamEngine UI settle ticks when live frames are streaming
        if (this.frameStream.isStreaming() && !signal.aborted) {
          const settle = await this.frameStream.waitForSettle(400, signal);
          if (!signal.aborted) {
            this.recordTelemetry({
              turnId,
              stepIndex: stepIndex++,
              tier: "tier1_system1_decision",
              provider: "frame-stream-settle",
              model: "ui-settle-detector",
              latencyMs: settle.waitedMs,
              costUsdEstimate: 0,
              action: {
                type: "wait",
                ms: Math.max(10, Math.min(10000, Math.round(settle.waitedMs) || 10)),
              },
              status: "skipped",
              timestampMs: Date.now(),
            });
          }
        }
      }

      if (!finalSummary) {
        finalSummary =
          finalStatus === "completed"
            ? `Completed ${turnSteps.length} step(s)`
            : `Turn ${finalStatus}`;
      }
    } catch (err) {
      finalStatus = signal.aborted ? "aborted" : "failed";
      finalSummary = err instanceof Error ? err.message : String(err);
    } finally {
      const totalLatencyMs = Math.max(1, Math.round(performance.now() - startPerf));
      if (finalStatus === "completed") {
        if (executedViaMacro && matchedMacroId) {
          this.macroCompiler.recordHit(matchedMacroId, totalLatencyMs);
        } else if (!executedViaMacro) {
          const recordedSteps = turnSteps
            .filter(
              (s) =>
                (s.status === "executed" || s.status === "confirmed") &&
                s.action.type !== "done" &&
                s.action.type !== "annotate",
            )
            .map((s) => s.action);
          if (recordedSteps.length >= 2) {
            this.macroCompiler.recordTrajectory({
              instruction: input.text,
              appBundleId: this.latestSnapshot?.activeAppBundleId,
              steps: recordedSteps,
              totalLatencyMs,
              timestampMs: Date.now(),
            });
          }
        }
      }
      const completedRecord: TurnRecord = {
        ...record,
        status: finalStatus,
        summary: finalSummary,
        completedAtMs: Date.now(),
        totalLatencyMs,
        stepsExecuted: turnSteps.filter((s) => s.status === "executed" || s.status === "confirmed")
          .length,
      };
      this.recordTurn(completedRecord);
      this.debugTelemetry?.record({
        kind: "turn.end",
        name: finalStatus,
        status: finalStatus === "failed" ? "error" : finalStatus === "aborted" ? "warn" : "ok",
        turnId,
        durationMs: totalLatencyMs,
        attributes: {
          status: finalStatus,
          summary: finalSummary,
          stepsExecuted: completedRecord.stepsExecuted,
          totalSteps: turnSteps.length,
        },
        error: finalStatus === "failed" ? finalSummary : undefined,
      });

      const wasActiveTurn = this.activeTurnId === turnId;
      if (wasActiveTurn) {
        this.activeTurnId = null;
        this.activeAbortController = null;
      }

      // Immediately clear transient cursor/target indicators so the blue cursor circle never lingers after a turn ends
      this.annotationManager.clearAnnotation(`cursor-turn-${turnId}`);
      this.annotationManager.clearAnnotation(`target-circle-turn-${turnId}`);
      this.annotationManager.clearAnnotation(`target-arrow-turn-${turnId}`);
      this.annotationManager.clearAnnotation(`target-label-turn-${turnId}`);

      this.emit({
        type: "turn_completed",
        turnId,
        status: finalStatus,
        summary: finalSummary,
        totalLatencyMs,
        stepsExecuted: completedRecord.stepsExecuted,
      });

      if (wasActiveTurn && this.state !== "paused_takeover") {
        this.setState(
          finalStatus === "failed" ? "error" : "idle",
          finalSummary,
          turnId,
        );
      }
    }

    return this.turnHistory.find((t) => t.turnId === turnId) ?? record;
  }
}
