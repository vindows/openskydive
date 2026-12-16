import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ActionSchema,
  ClientToDaemonMessageSchema,
  MemoryPressureLevelSchema,
  OverlayAnnotationSchema,
  ScreenSnapshotSchema,
  type DaemonToClientMessage,
  type ScreenSnapshot,
} from "@openskydive/protocol";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { ConfigManager, loadConfigFromEnv, type DaemonConfig } from "./config.js";
import { AnnotationManager } from "./engine/annotations.js";
import { ClaudeCliWorker } from "./engine/escape-hatches.js";
import { FrameStreamEngine } from "./engine/frame-stream.js";
import { LocalEscalationController } from "./engine/local-escalation.js";
import { MacroCompiler } from "./engine/macro-compiler.js";
import {
  Orchestrator,
  type AbortReason,
  type ActionExecutionParams,
  type ActionExecutionResult,
  type ActionExecutor,
} from "./engine/orchestrator.js";
import { VoiceStreamEngine } from "./engine/voice-stream.js";
import {
  DecisionProviderRouter,
  OpenCodeQuotaClient,
  type FetchLike,
} from "./providers/decision.js";
import { OpenAISiwcClient } from "./providers/openai-siwc.js";
import { PlannerProviderRouter } from "./providers/planner.js";
import {
  DebugTelemetryCollector,
  type TelemetryEventKind,
  type TelemetrySource,
  type TelemetrySpanStatus,
} from "./telemetry/debug-telemetry.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

const InstructBodySchema = z.object({
  text: z.string().min(1),
  source: z.enum(["voice", "text", "partial_voice"]).default("text"),
  snapshot: ScreenSnapshotSchema.optional(),
  maxSteps: z.number().int().min(1).max(30).default(12),
  wait: z.boolean().default(false),
});

const ConfirmBodySchema = z.object({
  confirmationId: z.string().min(1),
  approved: z.boolean(),
  currentActiveAppBundleId: z.string().optional(),
  currentActiveWindowTitle: z.string().optional(),
});

const AbortBodySchema = z.object({
  reason: z
    .enum([
      "physical_mouse",
      "physical_keyboard",
      "double_esc",
      "stop_button",
      "new_instruction",
      "barge_in",
      "shutdown",
    ])
    .default("stop_button"),
});

const VoiceModeBodySchema = z.object({
  mode: z.enum(["push_to_talk", "hands_free"]),
});

const SiwcStartBodySchema = z
  .object({
    listenLoopback: z.boolean().default(true),
    port: z.number().int().min(0).max(65535).optional(),
  })
  .default({});

const MacroCompileBodySchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    triggerPhrases: z.array(z.string().min(1)).min(1).optional(),
    steps: z.array(ActionSchema).min(1).optional(),
    appBundleId: z.string().min(1).optional(),
  })
  .default({});

const MemoryPressureBodySchema = z.object({
  level: MemoryPressureLevelSchema,
  freeRamMb: z.number().optional(),
});

type ClientRole = "unknown" | "actuator" | "console";

interface ConnectedClient {
  id: string;
  ws: WebSocket;
  role: ClientRole;
  clientName?: string;
  connectedAtMs: number;
  lastFrameAtMs?: number;
}

interface PendingActionExecution {
  turnId: number;
  actionIndex: number;
  clientId: string;
  resolve: (result: ActionExecutionResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort: () => void;
}

export interface CreateDaemonServerOptions {
  host?: string;
  port?: number;
  config?: DaemonConfig;
  configManager?: ConfigManager;
  publicDir?: string;
  fetchFn?: FetchLike;
  actionExecutor?: ActionExecutor;
  actionTimeoutMs?: number;
  macroCompiler?: MacroCompiler;
  macroPersistPath?: string;
  localEscalation?: LocalEscalationController;
  debugTelemetry?: DebugTelemetryCollector;
  telemetryFilePath?: string | null;
}

export interface DaemonServerInstance {
  server: Server;
  wss: WebSocketServer;
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  configManager: ConfigManager;
  orchestrator: Orchestrator;
  frameStream: FrameStreamEngine;
  voiceStream: VoiceStreamEngine;
  annotationManager: AnnotationManager;
  macroCompiler: MacroCompiler;
  localEscalation: LocalEscalationController;
  debugTelemetry: DebugTelemetryCollector;
  claudeCliWorker: ClaudeCliWorker;
  siwcClient: OpenAISiwcClient;
  quotaClient: OpenCodeQuotaClient;
  close: () => Promise<void>;
}

const DEFAULT_FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenSkydive Daemon</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 2rem; }
    main { max-width: 720px; margin: 0 auto; background: #1e293b; border-radius: 12px; padding: 1.5rem 2rem; border: 1px solid #334155; }
    h1 { margin-top: 0; color: #38bdf8; }
    code { background: #0f172a; padding: 0.15rem 0.4rem; border-radius: 4px; }
    a { color: #7dd3fc; }
  </style>
</head>
<body>
  <main>
    <h1>OpenSkydive Daemon</h1>
    <p>Core daemon is running. WebSocket endpoint: <code>/ws</code></p>
    <ul>
      <li><a href="/health">/health</a></li>
      <li><a href="/api/status">/api/status</a></li>
      <li><a href="/api/config">/api/config</a></li>
      <li><a href="/api/telemetry">/api/telemetry</a></li>
    </ul>
  </main>
</body>
</html>`;

async function readJsonBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body exceeds maximum size");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function resolveDefaultPublicDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // Works from both src/ (tsx/vitest) and dist/ (compiled node)
  return resolve(currentDir, "..", "public");
}

export async function createDaemonServer(
  options: CreateDaemonServerOptions = {},
): Promise<DaemonServerInstance> {
  const startedAtMs = Date.now();
  const baseConfig = options.config ?? loadConfigFromEnv();
  const host = options.host ?? baseConfig.host;
  const requestedPort = options.port ?? baseConfig.port;

  const configManager =
    options.configManager ??
    new ConfigManager({
      ...baseConfig,
      host,
      port: requestedPort,
    });

  const fetchFn = options.fetchFn ?? fetch;
  const publicDir = options.publicDir ?? resolveDefaultPublicDir();
  const actionTimeoutMs = options.actionTimeoutMs ?? 15_000;

  const siwcClient = new OpenAISiwcClient({ fetchFn });
  const initialSecrets = configManager.getSecrets();
  if (initialSecrets.OPENAI_SIWC_ACCESS_TOKEN || initialSecrets.OPENAI_SIWC_REFRESH_TOKEN) {
    siwcClient.hydrateFromTokens({
      accessToken: initialSecrets.OPENAI_SIWC_ACCESS_TOKEN,
      refreshToken: initialSecrets.OPENAI_SIWC_REFRESH_TOKEN,
      clientId: initialSecrets.OPENAI_SIWC_CLIENT_ID,
    });
  }
  const quotaClient = new OpenCodeQuotaClient({
    getApiKey: () => configManager.getSecrets().OPENCODE_API_KEY,
    fetchFn,
  });

  const macroCompiler =
    options.macroCompiler ??
    new MacroCompiler({
      persistPath: options.macroPersistPath,
    });

  const localEscalation =
    options.localEscalation ??
    new LocalEscalationController({
      initialLocalModelsEnabled: configManager.getConfig().localModelsEnabled,
      fetchFn,
      onLocalModelsEnabledChange: (enabled) => {
        configManager.update({ localModelsEnabled: enabled });
      },
    });

  const debugTelemetry =
    options.debugTelemetry ??
    new DebugTelemetryCollector({
      enabled: configManager.getConfig().debugTelemetryEnabled,
      filePath:
        options.telemetryFilePath !== undefined
          ? options.telemetryFilePath
          : requestedPort === 0
            ? null
            : undefined,
      fetchFn,
    });

  const decisionRouter = new DecisionProviderRouter(configManager, fetchFn, localEscalation);
  const plannerRouter = new PlannerProviderRouter(
    configManager,
    siwcClient,
    fetchFn,
    localEscalation,
    debugTelemetry,
  );

  const clients = new Map<string, ConnectedClient>();
  let activeActuatorId: string | null = null;
  let pendingAction: PendingActionExecution | null = null;

  const sendWs = (ws: WebSocket, msg: DaemonToClientMessage): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const broadcast = (msg: DaemonToClientMessage): void => {
    const serialized = JSON.stringify(msg);
    for (const client of clients.values()) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(serialized);
      }
    }
  };

  const broadcastToConsoles = (msg: DaemonToClientMessage): void => {
    const serialized = JSON.stringify(msg);
    for (const client of clients.values()) {
      if (client.role === "console" && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(serialized);
      }
    }
  };

  const getActiveActuator = (): ConnectedClient | null => {
    if (activeActuatorId) {
      const current = clients.get(activeActuatorId);
      if (current && current.ws.readyState === WebSocket.OPEN) {
        return current;
      }
      activeActuatorId = null;
    }

    for (const client of clients.values()) {
      if (client.role === "actuator" && client.ws.readyState === WebSocket.OPEN) {
        activeActuatorId = client.id;
        return client;
      }
    }
    return null;
  };

  const wsActionExecutor: ActionExecutor = async (
    params: ActionExecutionParams,
  ): Promise<ActionExecutionResult> => {
    if (params.action.type === "wait") {
      await new Promise<void>((resolveWait, rejectWait) => {
        if (params.signal.aborted) {
          rejectWait(new Error("Action aborted"));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          rejectWait(new Error("Action aborted"));
        };
        const timer = setTimeout(() => {
          params.signal.removeEventListener("abort", onAbort);
          resolveWait();
        }, params.action.type === "wait" ? params.action.ms : 10);
        params.signal.addEventListener("abort", onAbort, { once: true });
      });
      return { ok: true };
    }

    const actuator = getActiveActuator();
    if (!actuator) {
      if (params.action.type === "speak") {
        return { ok: true };
      }
      return {
        ok: false,
        error: "No actuator client connected to execute actions",
      };
    }

    if (params.signal.aborted) {
      throw new Error("Action aborted");
    }

    return new Promise<ActionExecutionResult>((resolveExec, rejectExec) => {
      const onAbort = () => {
        if (pendingAction && pendingAction.turnId === params.turnId) {
          clearTimeout(pendingAction.timer);
          pendingAction = null;
        }
        rejectExec(new Error("Action execution aborted"));
      };

      params.signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        params.signal.removeEventListener("abort", onAbort);
        if (pendingAction && pendingAction.turnId === params.turnId) {
          pendingAction = null;
        }
        resolveExec({ ok: false, error: "Actuator action_result timed out" });
      }, actionTimeoutMs);
      timer.unref?.();

      pendingAction = {
        turnId: params.turnId,
        actionIndex: params.actionIndex,
        clientId: actuator.id,
        resolve: (res) => {
          clearTimeout(timer);
          params.signal.removeEventListener("abort", onAbort);
          resolveExec(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          params.signal.removeEventListener("abort", onAbort);
          rejectExec(err);
        },
        timer,
        cleanupAbort: () => params.signal.removeEventListener("abort", onAbort),
      };

      // Route execute_actions strictly to the active actuator client
      sendWs(actuator.ws, {
        type: "execute_actions",
        turnId: params.turnId,
        tier: params.tier,
        actions: [params.action],
      });
    });
  };

  const frameStream = new FrameStreamEngine();
  const annotationManager = new AnnotationManager();

  const orchestrator = new Orchestrator({
    configManager,
    decisionRouter,
    plannerRouter,
    frameStream,
    annotationManager,
    macroCompiler,
    localEscalation,
    debugTelemetry,
    actionExecutor: options.actionExecutor ?? wsActionExecutor,
    onEvent: (message) => {
      broadcast(message);
    },
  });

  const voiceStream = new VoiceStreamEngine({
    decisionRouter,
    orchestrator,
  });

  const claudeCliWorker = new ClaudeCliWorker();

  const tryServeStatic = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> => {
    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const normalized = normalize(cleanPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const fullPath = resolve(publicDir, `.${normalized}`);

    if (!fullPath.startsWith(resolve(publicDir))) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return true;
    }

    if (!existsSync(fullPath)) {
      return false;
    }

    try {
      const info = await stat(fullPath);
      if (!info.isFile()) return false;
      const content = await readFile(fullPath);
      const ext = extname(fullPath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(content);
      return true;
    } catch {
      return false;
    }
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);
    const pathname = reqUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "@openskydive/daemon",
        version: "0.1.0",
        uptimeMs: Date.now() - startedAtMs,
        state: orchestrator.getState(),
        connectedClients: clients.size,
        hasActuator: Boolean(getActiveActuator()),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/status") {
      const actuator = getActiveActuator();
      const turns = orchestrator.getTurnHistory(1);
      sendJson(res, 200, {
        state: orchestrator.getState(),
        message: orchestrator.getStatusMessage(),
        activeTurnId: orchestrator.getActiveTurnId(),
        turnCounter: orchestrator.getCurrentTurnCounter(),
        connectedClients: clients.size,
        clients: [...clients.values()].map((c) => ({
          id: c.id,
          role: c.role,
          clientName: c.clientName,
          isActiveActuator: c.id === actuator?.id,
          connectedAtMs: c.connectedAtMs,
          lastFrameAtMs: c.lastFrameAtMs,
        })),
        hasActuator: Boolean(actuator),
        localModelsEnabled: configManager.getConfig().localModelsEnabled,
        memoryPressure: orchestrator.getMemoryPressure(),
        pendingConfirmations: orchestrator.getPendingConfirmations(),
        annotations: orchestrator.getAnnotations(),
        latestSnapshot: orchestrator.getLatestSnapshot(),
        latestTurn: turns[0] ?? null,
        siwc: siwcClient.getTokenStatus(),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/telemetry") {
      const turnIdParam = reqUrl.searchParams.get("turnId");
      const limitParam = reqUrl.searchParams.get("limit");
      const turnId = turnIdParam !== null ? Number.parseInt(turnIdParam, 10) : undefined;
      const limit = limitParam !== null ? Number.parseInt(limitParam, 10) : undefined;

      sendJson(res, 200, {
        steps: orchestrator.getTelemetry({
          turnId: Number.isFinite(turnId) ? turnId : undefined,
          limit: Number.isFinite(limit) ? limit : undefined,
        }),
        turns: orchestrator.getTurnHistory(Number.isFinite(limit) ? limit : undefined),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/config") {
      sendJson(res, 200, configManager.getPublicConfig());
      return;
    }

    if (method === "POST" && pathname === "/api/config") {
      try {
        const body = await readJsonBody(req);
        const updated = configManager.update(body);
        if (
          body &&
          typeof body === "object" &&
          "localModelsEnabled" in (body as Record<string, unknown>)
        ) {
          localEscalation.setUserLocalModelsEnabled(updated.localModelsEnabled);
        }
        const latestSecrets = configManager.getSecrets();
        if (latestSecrets.OPENAI_SIWC_ACCESS_TOKEN || latestSecrets.OPENAI_SIWC_REFRESH_TOKEN) {
          siwcClient.hydrateFromTokens({
            accessToken: latestSecrets.OPENAI_SIWC_ACCESS_TOKEN,
            refreshToken: latestSecrets.OPENAI_SIWC_REFRESH_TOKEN,
            clientId: latestSecrets.OPENAI_SIWC_CLIENT_ID,
          });
        } else if (
          body &&
          typeof body === "object" &&
          (("OPENAI_SIWC_ACCESS_TOKEN" in (body as Record<string, unknown>)) ||
            ("keys" in (body as Record<string, unknown>) &&
              typeof (body as Record<string, unknown>).keys === "object" &&
              (body as Record<string, unknown>).keys !== null &&
              "OPENAI_SIWC_ACCESS_TOKEN" in
                ((body as Record<string, unknown>).keys as Record<string, unknown>)))
        ) {
          siwcClient.setTokens(null);
        }
        if (
          body &&
          typeof body === "object" &&
          "debugTelemetryEnabled" in (body as Record<string, unknown>)
        ) {
          debugTelemetry.setEnabled(updated.debugTelemetryEnabled);
        }
        debugTelemetry.record({
          kind: "config.sync",
          name: "POST /api/config",
          attributes: {
            configuredProviders: Object.entries(updated.providers)
              .filter(([, v]) => v.configured)
              .map(([k]) => k),
            localModelsEnabled: updated.localModelsEnabled,
            debugTelemetryEnabled: updated.debugTelemetryEnabled,
          },
        });
        sendJson(res, 200, updated);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid config payload",
        });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/instruct") {
      try {
        const body = await readJsonBody(req);
        const parsed = InstructBodySchema.parse(body);
        const shouldWait = parsed.wait || reqUrl.searchParams.get("wait") === "true";

        const turnPromise = orchestrator.submitInstruction({
          text: parsed.text,
          source: parsed.source,
          snapshot: parsed.snapshot,
          maxSteps: parsed.maxSteps,
        });

        if (shouldWait) {
          const turn = await turnPromise;
          sendJson(res, 200, { ok: true, turn });
        } else {
          // Ensure rejection is never unhandled
          void turnPromise.catch(() => {});
          sendJson(res, 202, {
            ok: true,
            accepted: true,
            turnId: orchestrator.getCurrentTurnCounter(),
            state: orchestrator.getState(),
          });
        }
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid instruction payload",
        });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/confirm") {
      try {
        const body = await readJsonBody(req);
        const parsed = ConfirmBodySchema.parse(body);
        const resolved = orchestrator.resolveConfirmation(parsed);
        sendJson(res, resolved ? 200 : 404, {
          ok: resolved,
          confirmationId: parsed.confirmationId,
          resolved,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid confirmation payload",
        });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/abort") {
      try {
        const body = await readJsonBody(req);
        const parsed = AbortBodySchema.parse(body);
        const abortedTurnId = orchestrator.abortCurrentTurn(parsed.reason as AbortReason);
        sendJson(res, 200, {
          ok: true,
          abortedTurnId,
          state: orchestrator.getState(),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid abort payload",
        });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/snapshot") {
      const snapshot: ScreenSnapshot | null = orchestrator.getLatestSnapshot();
      sendJson(res, 200, {
        ok: true,
        snapshot,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/opencode/usage") {
      const usage = await quotaClient.getUsage();
      sendJson(res, usage.ok ? 200 : 200, usage);
      return;
    }

    if (method === "GET" && pathname === "/api/telemetry/traces") {
      const limitParam = reqUrl.searchParams.get("limit");
      const turnIdParam = reqUrl.searchParams.get("turnId");
      const kindParam = reqUrl.searchParams.get("kind") ?? undefined;
      const sourceParam = reqUrl.searchParams.get("source") as TelemetrySource | null;
      const statusParam = reqUrl.searchParams.get("status") as TelemetrySpanStatus | null;

      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 100;
      const parsedTurnId = turnIdParam ? Number.parseInt(turnIdParam, 10) : undefined;
      const events = debugTelemetry.getEvents({
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 100,
        turnId: parsedTurnId !== undefined && Number.isFinite(parsedTurnId) ? parsedTurnId : undefined,
        kind: kindParam,
        source:
          sourceParam === "daemon" || sourceParam === "macos" || sourceParam === "web"
            ? sourceParam
            : undefined,
        status:
          statusParam === "ok" || statusParam === "error" || statusParam === "warn"
            ? statusParam
            : undefined,
      });
      sendJson(res, 200, {
        ok: true,
        enabled: debugTelemetry.isEnabled(),
        traceFile: debugTelemetry.getTraceFilePath(),
        count: events.length,
        events,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/telemetry/summary") {
      const turnsParam = reqUrl.searchParams.get("turns");
      const parsedTurns = turnsParam ? Number.parseInt(turnsParam, 10) : 12;
      sendJson(res, 200, {
        ok: true,
        providers: configManager.getPublicConfig().providers,
        ...debugTelemetry.getSummary(Number.isFinite(parsedTurns) ? parsedTurns : 12),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/telemetry/ingest") {
      try {
        const body = await readJsonBody(req);
        const IngestEventSchema = z.object({
          source: z.enum(["daemon", "macos", "web"]).default("macos"),
          kind: z.string().min(1).default("custom"),
          name: z.string().min(1),
          status: z.enum(["ok", "error", "warn"]).default("ok"),
          turnId: z.number().int().optional(),
          durationMs: z.number().min(0).optional(),
          attributes: z.record(z.string(), z.unknown()).optional(),
          error: z.string().optional(),
        });
        const rawList = Array.isArray(body) ? body : [body];
        const recorded = [];
        for (const item of rawList.slice(0, 50)) {
          const parsed = IngestEventSchema.parse(item);
          const span = debugTelemetry.record({
            source: parsed.source,
            kind: parsed.kind as TelemetryEventKind,
            name: parsed.name,
            status: parsed.status,
            turnId: parsed.turnId,
            durationMs: parsed.durationMs,
            attributes: parsed.attributes,
            error: parsed.error,
          });
          if (span) recorded.push(span.id);
        }
        sendJson(res, 200, { ok: true, recorded: recorded.length, enabled: debugTelemetry.isEnabled() });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid telemetry event payload",
        });
      }
      return;
    }

    if (method === "DELETE" && pathname === "/api/telemetry/traces") {
      await debugTelemetry.clear();
      sendJson(res, 200, { ok: true, cleared: true });
      return;
    }

    if (method === "POST" && pathname === "/api/siwc/start") {
      try {
        const body = await readJsonBody(req);
        const parsed = SiwcStartBodySchema.parse(body);
        const flow = await siwcClient.startAuthFlow({
          listenLoopback: parsed.listenLoopback,
          port: parsed.port,
        });
        sendJson(res, 200, {
          ok: true,
          ...flow,
        });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to start SIWC flow",
        });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/stream/status") {
      sendJson(res, 200, {
        ok: true,
        frameStream: frameStream.getMetrics(),
        voiceStream: voiceStream.getMetrics(),
        annotationsCount: annotationManager.getCount(),
        claudeCli: claudeCliWorker.getStatus(),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/annotations") {
      sendJson(res, 200, {
        ok: true,
        annotations: annotationManager.getAnnotations(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/annotations") {
      try {
        const body = await readJsonBody(req);
        const parsed = OverlayAnnotationSchema.parse(body);
        const annotation = annotationManager.addAnnotation(parsed);
        sendJson(res, 200, {
          ok: true,
          annotation,
          annotations: annotationManager.getAnnotations(),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid annotation payload",
        });
      }
      return;
    }

    if (method === "DELETE" && pathname === "/api/annotations") {
      const idParam = reqUrl.searchParams.get("id");
      const id = idParam && idParam.trim().length > 0 ? idParam.trim() : undefined;
      annotationManager.clearAnnotation(id);
      sendJson(res, 200, {
        ok: true,
        clearedId: id ?? null,
        annotations: annotationManager.getAnnotations(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/mode") {
      try {
        const body = await readJsonBody(req);
        const parsed = VoiceModeBodySchema.parse(body);
        const mode = voiceStream.setMode(parsed.mode);
        sendJson(res, 200, {
          ok: true,
          mode,
          voiceStream: voiceStream.getMetrics(),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid voice mode payload",
        });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/worker/claude-cli") {
      const status = claudeCliWorker.getStatus();
      sendJson(res, 200, {
        ok: true,
        ...status,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/macros") {
      sendJson(res, 200, {
        ok: true,
        macros: macroCompiler.listMacros(),
        lastTrajectory: macroCompiler.getLastTrajectory(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/macros/compile") {
      try {
        const body = await readJsonBody(req);
        const parsed = MacroCompileBodySchema.parse(body);

        if (parsed.triggerPhrases && parsed.steps) {
          const macro = macroCompiler.compileMacro({
            name: parsed.name,
            triggerPhrases: parsed.triggerPhrases,
            steps: parsed.steps,
            appBundleId: parsed.appBundleId,
          });
          sendJson(res, 200, { ok: true, macro });
          return;
        }

        if (parsed.triggerPhrases || parsed.steps) {
          sendJson(res, 400, {
            ok: false,
            error: "Both triggerPhrases and steps are required for explicit macro compilation",
          });
          return;
        }

        const macro = macroCompiler.compileFromLastTrajectory(parsed.name);
        if (!macro) {
          sendJson(res, 400, {
            ok: false,
            error: "No recorded multi-step trajectory available to compile",
          });
          return;
        }
        sendJson(res, 200, { ok: true, macro });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid macro compile payload",
        });
      }
      return;
    }

    if (method === "DELETE" && pathname === "/api/macros") {
      const id = reqUrl.searchParams.get("id")?.trim();
      if (!id) {
        sendJson(res, 400, {
          ok: false,
          error: "Missing macro id query parameter",
        });
        return;
      }
      const deleted = macroCompiler.deleteMacro(id);
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    if (method === "GET" && pathname === "/api/local/status") {
      const mlxUrl = configManager.getSecrets().LOCAL_MLX_URL ?? null;
      await localEscalation.checkMlxHealth(mlxUrl);
      const status = localEscalation.getStatus(mlxUrl, macroCompiler.getTotalHits());
      sendJson(res, 200, {
        ok: true,
        localModelsEnabled: configManager.getConfig().localModelsEnabled,
        memoryPressure: status.memoryPressure,
        mlxUrl: status.mlxUrl,
        mlxHealthy: status.mlxHealthy,
        mlxBackend: status.mlxBackend,
        mlxLoadedModels: status.mlxLoadedModels,
        escalationsCount: status.escalationsCount,
        localHitsCount: status.localHitsCount,
        macroHitsCount: status.macroHitsCount,
        lastEscalationReason: status.lastEscalationReason,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/local/memory-pressure") {
      try {
        const body = await readJsonBody(req);
        const parsed = MemoryPressureBodySchema.parse(body);
        const outcome = await orchestrator.handleMemoryPressure(parsed.level, parsed.freeRamMb);
        const mlxUrl = configManager.getSecrets().LOCAL_MLX_URL ?? null;
        const status = localEscalation.getStatus(mlxUrl, macroCompiler.getTotalHits());
        sendJson(res, 200, {
          ok: true,
          localModelsEnabled: configManager.getConfig().localModelsEnabled,
          memoryPressure: status.memoryPressure,
          mlxUrl: status.mlxUrl,
          mlxHealthy: status.mlxHealthy,
          mlxBackend: status.mlxBackend,
          mlxLoadedModels: status.mlxLoadedModels,
          escalationsCount: status.escalationsCount,
          localHitsCount: status.localHitsCount,
          macroHitsCount: status.macroHitsCount,
          lastEscalationReason: status.lastEscalationReason,
          unloaded: outcome.unloaded,
          reloaded: outcome.reloaded ?? false,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : "Invalid memory pressure payload",
        });
      }
      return;
    }

    // Serve static files from packages/daemon/public
    if (method === "GET") {
      const served = await tryServeStatic(req, res, pathname);
      if (served) return;

      if (pathname === "/") {
        const accept = req.headers.accept ?? "";
        if (accept.includes("text/html")) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(DEFAULT_FALLBACK_HTML);
        } else {
          sendJson(res, 200, {
            ok: true,
            service: "@openskydive/daemon",
            wsPath: "/ws",
            endpoints: [
              "/health",
              "/api/status",
              "/api/telemetry",
              "/api/telemetry/traces",
              "/api/telemetry/summary",
              "/api/telemetry/ingest",
              "/api/config",
              "/api/instruct",
              "/api/confirm",
              "/api/abort",
              "/api/snapshot",
              "/api/opencode/usage",
              "/api/siwc/start",
              "/api/stream/status",
              "/api/annotations",
              "/api/voice/mode",
              "/api/worker/claude-cli",
              "/api/macros",
              "/api/macros/compile",
              "/api/local/status",
              "/api/local/memory-pressure",
            ],
          });
        }
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
  };

  const server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : "Internal server error",
        });
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const reqUrl = new URL(request.url ?? "/", `http://${host}`);
    if (reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws, request) => {
    const reqUrl = new URL(request.url ?? "/ws", `http://${host}`);
    const roleParam = reqUrl.searchParams.get("role");
    const initialRole: ClientRole =
      roleParam === "actuator" ? "actuator" : roleParam === "console" ? "console" : "unknown";

    const client: ConnectedClient = {
      id: randomUUID(),
      ws,
      role: initialRole,
      connectedAtMs: Date.now(),
    };

    clients.set(client.id, client);
    if (initialRole === "actuator" && !activeActuatorId) {
      activeActuatorId = client.id;
    }

    // Immediately sync status, overlays, and pending confirmations to newly connected client
    sendWs(ws, {
      type: "status",
      state: orchestrator.getState(),
      turnId: orchestrator.getActiveTurnId() ?? undefined,
      message: orchestrator.getStatusMessage(),
      localModelsEnabled: configManager.getConfig().localModelsEnabled,
    });

    const currentAnnotations = orchestrator.getAnnotations();
    if (currentAnnotations.length > 0) {
      sendWs(ws, { type: "overlay_update", annotations: currentAnnotations });
    }
    for (const confirmation of orchestrator.getPendingConfirmations()) {
      sendWs(ws, { type: "request_confirmation", confirmation });
    }

    if (client.role === "console") {
      const latestSnapshot = orchestrator.getLatestSnapshot();
      if (latestSnapshot) {
        sendWs(ws, { type: "frame_update", snapshot: latestSnapshot });
      }
    }

    ws.on("message", (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf-8"));
      } catch {
        return;
      }

      const parsed = ClientToDaemonMessageSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;

      switch (msg.type) {
        case "register": {
          const prevRole = client.role;
          client.role = msg.role;
          client.clientName = msg.clientName;
          if (msg.role === "actuator") {
            activeActuatorId = client.id;
          } else {
            if (activeActuatorId === client.id) {
              activeActuatorId = null;
              getActiveActuator();
            }
            if (prevRole !== "console") {
              const latestSnapshot = orchestrator.getLatestSnapshot();
              if (latestSnapshot) {
                sendWs(ws, { type: "frame_update", snapshot: latestSnapshot });
              }
            }
          }
          break;
        }

        case "frame_update": {
          client.lastFrameAtMs = Date.now();
          if (client.role === "unknown") {
            client.role = "actuator";
          }
          if (!activeActuatorId && client.role === "actuator") {
            activeActuatorId = client.id;
          }
          const safeSnapshot = orchestrator.updateSnapshot(msg.snapshot);
          broadcastToConsoles({ type: "frame_update", snapshot: safeSnapshot });
          break;
        }

        case "submit_instruction": {
          void orchestrator
            .submitInstruction({
              text: msg.text,
              source: msg.source,
              snapshot: msg.snapshot,
              maxSteps: msg.maxSteps,
            })
            .catch(() => {});
          break;
        }

        case "audio_chunk": {
          void voiceStream.ingestAudioChunk(msg).catch(() => {});
          break;
        }

        case "human_takeover": {
          orchestrator.abortCurrentTurn(msg.reason);
          voiceStream.recordBargeInAbort(Date.now());
          break;
        }

        case "confirmation_response": {
          orchestrator.resolveConfirmation({
            confirmationId: msg.confirmationId,
            approved: msg.approved,
            currentActiveAppBundleId: msg.currentActiveAppBundleId,
            currentActiveWindowTitle: msg.currentActiveWindowTitle,
          });
          break;
        }

        case "action_result": {
          let safeSnapshotAfter: ScreenSnapshot | undefined;
          if (msg.snapshotAfter) {
            safeSnapshotAfter = orchestrator.updateSnapshot(msg.snapshotAfter);
            broadcastToConsoles({ type: "frame_update", snapshot: safeSnapshotAfter });
          }
          if (
            pendingAction &&
            pendingAction.turnId === msg.turnId &&
            (msg.actionIndex === pendingAction.actionIndex || msg.actionIndex === 0)
          ) {
            const current = pendingAction;
            pendingAction = null;
            current.resolve({
              ok: msg.ok,
              error: msg.error,
              snapshotAfter: safeSnapshotAfter,
            });
          }
          break;
        }

        case "memory_pressure": {
          void orchestrator.handleMemoryPressure(msg.level, msg.freeRamMb).catch(() => {});
          break;
        }

        case "clear_annotation": {
          annotationManager.clearAnnotation(msg.annotationId);
          break;
        }
      }
    });

    ws.on("close", () => {
      clients.delete(client.id);
      if (pendingAction && pendingAction.clientId === client.id) {
        const current = pendingAction;
        pendingAction = null;
        current.reject(new Error("Active actuator disconnected during action execution"));
      }
      if (activeActuatorId === client.id) {
        activeActuatorId = null;
        getActiveActuator();
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}`;
  const wsUrl = `ws://${host}:${boundPort}/ws`;

  const close = async (): Promise<void> => {
    orchestrator.abortCurrentTurn("shutdown");
    annotationManager.dispose();
    await debugTelemetry.flush();
    await siwcClient.close();
    for (const client of clients.values()) {
      client.ws.terminate();
    }
    clients.clear();
    await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
    await new Promise<void>((resolveHttp) => server.close(() => resolveHttp()));
  };

  return {
    server,
    wss,
    host,
    port: boundPort,
    url,
    wsUrl,
    configManager,
    orchestrator,
    frameStream,
    voiceStream,
    annotationManager,
    macroCompiler,
    localEscalation,
    debugTelemetry,
    claudeCliWorker,
    siwcClient,
    quotaClient,
    close,
  };
}
