import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  ClientToDaemonMessageSchema,
  DaemonToClientMessageSchema,
  ScreenSnapshotSchema,
  type AgentAction,
  type ClientToDaemonMessage,
  type ConfirmationRequest,
  type DaemonToClientMessage,
  type OverlayAnnotation,
  type ScreenSnapshot,
  type TelemetryStep,
} from "@openskydive/protocol";
import type { CdpClient } from "./cdp-client.js";

export interface HarnessClientOptions {
  daemonWsUrl?: string;
  cdp: CdpClient;
  displayId?: string;
  screenshotFormat?: "jpeg" | "png";
  screenshotQuality?: number;
  useXdotoolFallback?: boolean;
}

export interface ExecutedActionRecord {
  turnId: number;
  actionIndex: number;
  action: AgentAction;
  ok: boolean;
  timestampMs: number;
  error?: string;
}

function ensureActuatorRoleUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has("role")) {
      parsed.searchParams.set("role", "actuator");
    }
    return parsed.toString();
  } catch {
    return rawUrl.includes("?") ? `${rawUrl}&role=actuator` : `${rawUrl}?role=actuator`;
  }
}

export class DesktopHarnessClient extends EventEmitter {
  private readonly daemonWsUrl: string;
  private readonly cdp: CdpClient;
  private readonly displayId: string;
  private readonly screenshotFormat: "jpeg" | "png";
  private readonly screenshotQuality: number;
  private readonly useXdotoolFallback: boolean;

  private ws: WebSocket | null = null;
  private frameCounter = 0;
  private streamTimer: NodeJS.Timeout | null = null;
  private streamingInFlight = false;
  private latestSnapshot: ScreenSnapshot | null = null;
  private activeTurnId: number | null = null;
  private abortedTurns = new Set<number>();
  private globalAbortTimestampMs = 0;

  public readonly telemetryLog: TelemetryStep[] = [];
  public readonly executedActions: ExecutedActionRecord[] = [];
  public readonly annotations: OverlayAnnotation[] = [];
  public clickCount = 0;

  constructor(options: HarnessClientOptions) {
    super();
    this.daemonWsUrl = ensureActuatorRoleUrl(
      options.daemonWsUrl ?? "ws://127.0.0.1:4789/ws?role=actuator",
    );
    this.cdp = options.cdp;
    this.displayId = options.displayId ?? "display-1";
    this.screenshotFormat = options.screenshotFormat ?? "jpeg";
    this.screenshotQuality = options.screenshotQuality ?? 80;
    this.useXdotoolFallback = options.useXdotoolFallback ?? false;
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.daemonWsUrl);
      this.ws = ws;

      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "register", role: "actuator" }));
        resolve();
      });
      ws.once("error", (err) => reject(err));

      ws.on("message", (raw: WebSocket.RawData) => {
        this.handleDaemonMessage(raw.toString()).catch((err) => {
          this.emit("error", err);
        });
      });

      ws.on("close", () => {
        this.stopFrameStream();
        this.emit("close");
      });
    });
  }

  async close(): Promise<void> {
    this.stopFrameStream();
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    await new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once("close", () => resolve());
      ws.close();
    });
  }

  getLatestSnapshot(): ScreenSnapshot | null {
    return this.latestSnapshot;
  }

  getActiveTurnId(): number | null {
    return this.activeTurnId;
  }

  sendMessage(message: ClientToDaemonMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Harness WebSocket is not open (cannot send ${message.type})`);
    }
    const validated = ClientToDaemonMessageSchema.parse(message);
    this.ws.send(JSON.stringify(validated));
  }

  async captureSnapshot(overrides?: {
    format?: "jpeg" | "png";
    quality?: number;
    settled?: boolean;
  }): Promise<ScreenSnapshot> {
    const dom = await this.cdp.extractAXNodes();
    const shot = await this.cdp.captureScreenshot(
      overrides?.format ?? this.screenshotFormat,
      overrides?.quality ?? this.screenshotQuality,
    );

    const isVault = /1password|vault|keychain/i.test(dom.title) || /\/vault\b/i.test(dom.url);
    const activeAppBundleId = isVault ? "com.agilebits.onepassword7" : "com.google.Chrome";
    const activeAppName = isVault ? "1Password" : "Google Chrome";

    const snapshot = ScreenSnapshotSchema.parse({
      frameId: `frame-${++this.frameCounter}-${Date.now()}`,
      timestampMs: Date.now(),
      display: {
        id: this.displayId,
        widthPoints: dom.viewportWidth,
        heightPoints: dom.viewportHeight,
        scaleFactor: dom.deviceScaleFactor,
        frame: {
          x: 0,
          y: 0,
          width: dom.viewportWidth,
          height: dom.viewportHeight,
        },
        isCursorScreen: true,
      },
      activeAppBundleId,
      activeAppName,
      activeWindowTitle: dom.title,
      activeUrl: dom.url,
      imageBase64: shot.imageBase64,
      imageMimeType: shot.imageMimeType,
      imageWidthPx: shot.imageWidthPx,
      imageHeightPx: shot.imageHeightPx,
      redactedBundles: [],
      axNodes: dom.nodes,
      settled: overrides?.settled ?? true,
    });

    this.latestSnapshot = snapshot;
    return snapshot;
  }

  async pushFrame(): Promise<ScreenSnapshot> {
    const snapshot = await this.captureSnapshot();
    this.sendMessage({ type: "frame_update", snapshot });
    return snapshot;
  }

  startFrameStream(intervalMs = 500): void {
    this.stopStreaming();
    const tick = () => {
      if (this.streamingInFlight) return;
      this.streamingInFlight = true;
      this.pushFrame()
        .catch(() => {
          // Ignore transient navigation frame errors
        })
        .finally(() => {
          this.streamingInFlight = false;
        });
    };
    tick();
    this.streamTimer = setInterval(tick, Math.max(33, Math.round(intervalMs)));
  }

  stopFrameStream(): void {
    this.stopStreaming();
  }

  startStreaming(fps = 5): void {
    const safeFps = Math.max(0.5, Math.min(30, Number.isFinite(fps) ? fps : 5));
    const intervalMs = Math.round(1000 / safeFps);
    this.startFrameStream(intervalMs);
  }

  stopStreaming(): void {
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
    this.streamingInFlight = false;
  }

  isStreaming(): boolean {
    return this.streamTimer !== null;
  }

  sendAudioChunk(input: {
    transcriptPartial?: string;
    isFinal?: boolean;
    pcm16Base64?: string;
    sampleRateHz?: number;
    rmsLevel?: number;
  }): void {
    this.sendMessage({
      type: "audio_chunk",
      pcm16Base64: input.pcm16Base64 ?? "",
      sampleRateHz: input.sampleRateHz ?? 16000,
      transcriptPartial: input.transcriptPartial,
      isFinal: input.isFinal ?? false,
      rmsLevel: input.rmsLevel ?? (input.isFinal ? 0.45 : 0.25),
    });
  }

  clearAnnotation(annotationId?: string): void {
    if (annotationId) {
      const idx = this.annotations.findIndex((a) => a.id === annotationId);
      if (idx >= 0) {
        this.annotations.splice(idx, 1);
      }
    } else {
      this.annotations.length = 0;
    }
    this.sendMessage({
      type: "clear_annotation",
      annotationId,
    });
  }

  async submitInstruction(
    text: string,
    options?: {
      source?: "voice" | "text" | "partial_voice";
      maxSteps?: number;
      snapshot?: ScreenSnapshot;
    },
  ): Promise<ScreenSnapshot> {
    const snapshot = options?.snapshot ?? (await this.captureSnapshot());
    this.sendMessage({
      type: "submit_instruction",
      text,
      source: options?.source ?? "text",
      snapshot,
      maxSteps: options?.maxSteps ?? 12,
    });
    return snapshot;
  }

  sendHumanTakeover(
    reason: "physical_mouse" | "physical_keyboard" | "double_esc" | "stop_button" = "physical_mouse",
  ): number {
    const now = Date.now();
    this.globalAbortTimestampMs = now;
    if (this.activeTurnId !== null) {
      this.abortedTurns.add(this.activeTurnId);
    }
    this.sendMessage({
      type: "human_takeover",
      reason,
      timestampMs: now,
    });
    return now;
  }

  async sendConfirmationResponse(
    confirmationId: string,
    approved: boolean,
    overrides?: {
      currentActiveAppBundleId?: string;
      currentActiveWindowTitle?: string;
    },
  ): Promise<void> {
    let bundleId = overrides?.currentActiveAppBundleId;
    let windowTitle = overrides?.currentActiveWindowTitle;

    if (!bundleId || !windowTitle) {
      const snap = await this.captureSnapshot();
      bundleId = bundleId ?? snap.activeAppBundleId;
      windowTitle = windowTitle ?? snap.activeWindowTitle;
    }

    this.sendMessage({
      type: "confirmation_response",
      confirmationId,
      approved,
      currentActiveAppBundleId: bundleId,
      currentActiveWindowTitle: windowTitle,
    });
  }

  private isTurnAborted(turnId: number): boolean {
    return this.abortedTurns.has(turnId);
  }

  private async handleDaemonMessage(raw: string): Promise<void> {
    const json = JSON.parse(raw) as Record<string, unknown>;
    if (json && json.type === "frame_update") {
      return;
    }
    const parsed = DaemonToClientMessageSchema.parse(json);
    this.emit("message", parsed);
    this.emit(parsed.type, parsed);

    switch (parsed.type) {
      case "turn_started": {
        if (this.activeTurnId !== null && this.activeTurnId !== parsed.turnId) {
          this.abortedTurns.add(this.activeTurnId);
        }
        this.activeTurnId = parsed.turnId;
        this.abortedTurns.delete(parsed.turnId);
        break;
      }
      case "telemetry": {
        this.telemetryLog.push(parsed.step);
        break;
      }
      case "overlay_update": {
        this.annotations.splice(0, this.annotations.length, ...parsed.annotations);
        break;
      }
      case "status": {
        if (parsed.state === "paused_takeover" && this.activeTurnId !== null) {
          this.abortedTurns.add(this.activeTurnId);
        }
        break;
      }
      case "turn_completed": {
        if (parsed.status === "aborted") {
          this.abortedTurns.add(parsed.turnId);
        }
        if (this.activeTurnId === parsed.turnId) {
          this.activeTurnId = null;
        }
        break;
      }
      case "execute_actions": {
        await this.executeActionBatch(parsed.turnId, parsed.actions);
        break;
      }
      case "request_confirmation": {
        // Emitted via "request_confirmation" event for callers / tests
        break;
      }
    }
  }

  private async executeActionBatch(turnId: number, actions: AgentAction[]): Promise<void> {
    for (let i = 0; i < actions.length; i++) {
      if (this.isTurnAborted(turnId)) {
        break;
      }
      const action = actions[i];
      let ok = true;
      let error: string | undefined;

      try {
        await this.executeSingleAction(turnId, action);
      } catch (err) {
        ok = false;
        error = err instanceof Error ? err.message : String(err);
      }

      if (this.isTurnAborted(turnId)) {
        break;
      }

      this.executedActions.push({
        turnId,
        actionIndex: i,
        action,
        ok,
        timestampMs: Date.now(),
        error,
      });

      // Short UI settle after DOM mutation before capturing snapshotAfter
      await new Promise((r) => setTimeout(r, 90));
      if (this.isTurnAborted(turnId)) {
        break;
      }

      let snapshotAfter: ScreenSnapshot | undefined;
      const snapDeadline = Date.now() + 1500;
      while (Date.now() < snapDeadline) {
        if (this.isTurnAborted(turnId)) {
          break;
        }
        try {
          const readyState = await this.cdp.evaluate<string>("document.readyState");
          if (readyState === "complete") {
            snapshotAfter = await this.captureSnapshot();
            break;
          }
        } catch {
          // Execution context may be transitioning across full-page link navigation
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!snapshotAfter && !this.isTurnAborted(turnId)) {
        try {
          snapshotAfter = await this.captureSnapshot();
        } catch {
          // Best-effort post-action snapshot
        }
      }

      if (this.isTurnAborted(turnId)) {
        break;
      }

      this.sendMessage({
        type: "action_result",
        turnId,
        actionIndex: i,
        ok,
        error,
        snapshotAfter,
      });
    }
  }

  private resolveAxPoint(axNodeId?: string): { x: number; y: number } | null {
    if (!axNodeId || !this.latestSnapshot) return null;
    const node = this.latestSnapshot.axNodes.find((n) => n.id === axNodeId);
    if (!node) return null;
    return {
      x: node.bounds.x + node.bounds.width / 2,
      y: node.bounds.y + node.bounds.height / 2,
    };
  }

  private async executeSingleAction(turnId: number, action: AgentAction): Promise<void> {
    switch (action.type) {
      case "click": {
        const axPt = this.resolveAxPoint(action.axNodeId);
        const x = axPt ? axPt.x : action.x;
        const y = axPt ? axPt.y : action.y;
        this.clickCount++;
        await this.cdp.click(x, y, action.button, action.clicks);
        break;
      }
      case "move": {
        await this.cdp.moveMouse(action.x, action.y);
        break;
      }
      case "drag": {
        await this.cdp.drag(action.fromX, action.fromY, action.toX, action.toY);
        break;
      }
      case "scroll": {
        await this.cdp.scroll(action.x, action.y, action.deltaX, action.deltaY);
        break;
      }
      case "type": {
        if (action.axNodeId) {
          const axPt = this.resolveAxPoint(action.axNodeId);
          if (axPt) {
            await this.cdp.click(axPt.x, axPt.y, "left", 1);
          }
        }
        await this.cdp.typeText(action.text, action.submit);
        break;
      }
      case "hotkey": {
        await this.cdp.hotkey(action.keys);
        if (this.useXdotoolFallback) {
          await this.cdp.xdotoolKey(action.keys);
        }
        break;
      }
      case "open_url": {
        await this.cdp.navigate(action.url);
        break;
      }
      case "wait": {
        const end = Date.now() + action.ms;
        while (Date.now() < end) {
          if (this.isTurnAborted(turnId)) return;
          await new Promise((r) => setTimeout(r, Math.min(10, end - Date.now())));
        }
        break;
      }
      case "annotate": {
        this.annotations.push(action.annotation);
        break;
      }
      case "focus_app":
      case "speak":
      case "done":
      case "shell":
      case "applescript": {
        // Non-DOM OS actions acknowledged by harness
        break;
      }
    }
  }

  waitForMessage<T extends DaemonToClientMessage["type"]>(
    type: T,
    predicate?: (msg: Extract<DaemonToClientMessage, { type: T }>) => boolean,
    timeoutMs = 15000,
  ): Promise<Extract<DaemonToClientMessage, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(type, onMsg);
        reject(new Error(`Timed out waiting for daemon message "${type}" after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMsg = (msg: Extract<DaemonToClientMessage, { type: T }>) => {
        if (!predicate || predicate(msg)) {
          clearTimeout(timer);
          this.off(type, onMsg);
          resolve(msg);
        }
      };

      this.on(type, onMsg);
    });
  }

  waitForConfirmation(timeoutMs = 15000): Promise<ConfirmationRequest> {
    return this.waitForMessage("request_confirmation", undefined, timeoutMs).then(
      (msg) => msg.confirmation,
    );
  }

  waitForTurnCompleted(
    turnId?: number,
    timeoutMs = 15000,
  ): Promise<Extract<DaemonToClientMessage, { type: "turn_completed" }>> {
    return this.waitForMessage(
      "turn_completed",
      (msg) => (turnId === undefined ? true : msg.turnId === turnId),
      timeoutMs,
    );
  }

  getLastAbortTimestampMs(): number {
    return this.globalAbortTimestampMs;
  }
}
