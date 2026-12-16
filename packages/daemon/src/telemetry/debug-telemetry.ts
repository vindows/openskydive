import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type TelemetrySource = "daemon" | "macos" | "web";
export type TelemetrySpanStatus = "ok" | "error" | "warn";

export type TelemetryEventKind =
  | "turn.start"
  | "turn.end"
  | "tier0.evaluate"
  | "tier1.reflex"
  | "tier2.plan"
  | "provider.http"
  | "action.execute"
  | "config.sync"
  | "macos.voice"
  | "macos.permissions"
  | "macos.capture"
  | "macos.hid"
  | "macos.takeover"
  | "macos.keychain_sync"
  | "macos.lifecycle"
  | "system.error"
  | "custom";

export interface DebugTraceSpan {
  id: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  turnId?: number;
  timestampMs: number;
  durationMs?: number;
  source: TelemetrySource;
  kind: TelemetryEventKind;
  name: string;
  status: TelemetrySpanStatus;
  attributes: Record<string, unknown>;
  error?: string;
}

export interface DebugTraceQuery {
  limit?: number;
  turnId?: number;
  kind?: string;
  source?: TelemetrySource;
  status?: TelemetrySpanStatus;
}

export interface ProviderTelemetryStats {
  attempts: number;
  ok: number;
  errors: number;
  avgLatencyMs: number;
  lastStatus?: number;
  lastError?: string;
  lastSeenMs: number;
}

export interface TurnTraceSummary {
  turnId: number;
  instruction?: string;
  activeApp?: string;
  status: TelemetrySpanStatus;
  startedAtMs: number;
  durationMs?: number;
  summary?: string;
  errorCount: number;
  spans: DebugTraceSpan[];
}

export interface DebugTelemetrySummary {
  enabled: boolean;
  traceFile: string | null;
  otlpExportConfigured: boolean;
  bufferedEvents: number;
  totalRecordedEvents: number;
  errorCount: number;
  providerStats: Record<string, ProviderTelemetryStats>;
  recentTurns: TurnTraceSummary[];
  recentClientEvents: DebugTraceSpan[];
}

export interface DebugTelemetryOptions {
  enabled?: boolean;
  filePath?: string | null;
  maxBufferedEvents?: number;
  maxFileBytes?: number;
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}

const DEFAULT_TELEMETRY_FILE = join(homedir(), ".openskydive", "telemetry", "traces.jsonl");
const MAX_STRING_LEN = 600;
const SENSITIVE_KEY_REGEX =
  /(api[_-]?key|authorization|bearer|token|secret|password|credential|cookie|client_secret)/i;

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export function redactSensitiveString(value: string): string {
  let out = value;
  // Redact Bearer tokens and common API key prefixes
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{10,}|oc_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{16,}|fw_[A-Za-z0-9_-]{10,})\b/g, "[REDACTED_KEY]");
  if (out.length > MAX_STRING_LEN) {
    out = `${out.slice(0, MAX_STRING_LEN)}…[${out.length - MAX_STRING_LEN} chars truncated]`;
  }
  return out;
}

export function sanitizeTelemetryAttributes(
  input: Record<string, unknown> | undefined,
  depth = 0,
): Record<string, unknown> {
  if (!input || typeof input !== "object") return {};
  if (depth > 3) return { truncated: true };

  const clean: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (raw === undefined) continue;
    if (SENSITIVE_KEY_REGEX.test(key)) {
      clean[key] = raw ? "[REDACTED]" : null;
      continue;
    }
    if (key === "imageBase64") {
      clean.imageBase64Bytes = typeof raw === "string" ? raw.length : 0;
      continue;
    }
    if (typeof raw === "string") {
      clean[key] = redactSensitiveString(raw);
    } else if (typeof raw === "number" || typeof raw === "boolean" || raw === null) {
      clean[key] = raw;
    } else if (Array.isArray(raw)) {
      clean[key] = raw.slice(0, 20).map((item) => {
        if (typeof item === "string") return redactSensitiveString(item);
        if (typeof item === "number" || typeof item === "boolean" || item === null) return item;
        if (typeof item === "object" && item !== null) {
          return sanitizeTelemetryAttributes(item as Record<string, unknown>, depth + 1);
        }
        return String(item);
      });
    } else if (typeof raw === "object") {
      clean[key] = sanitizeTelemetryAttributes(raw as Record<string, unknown>, depth + 1);
    } else {
      clean[key] = String(raw);
    }
  }
  return clean;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const headers: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && v) headers[k] = v;
  }
  return headers;
}

function toOtlpAttributes(attrs: Record<string, unknown>): Array<{ key: string; value: Record<string, unknown> }> {
  const out: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      out.push({ key, value: { stringValue: val } });
    } else if (typeof val === "boolean") {
      out.push({ key, value: { boolValue: val } });
    } else if (typeof val === "number") {
      out.push({
        key,
        value: Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val },
      });
    } else {
      out.push({ key, value: { stringValue: JSON.stringify(val).slice(0, MAX_STRING_LEN) } });
    }
  }
  return out;
}

export class DebugTelemetryCollector {
  private enabled: boolean;
  private readonly filePath: string | null;
  private readonly maxBufferedEvents: number;
  private readonly maxFileBytes: number;
  private readonly otlpEndpoint: string | null;
  private readonly otlpHeaders: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  private events: DebugTraceSpan[] = [];
  private totalRecordedEvents = 0;
  private readonly turnTraceIds = new Map<number, string>();
  private writeChain: Promise<void> = Promise.resolve();
  private dirEnsured = false;

  constructor(options: DebugTelemetryOptions = {}) {
    const envEnabled = process.env.OPENSKYDIVE_DEBUG_TELEMETRY;
    this.enabled =
      options.enabled ??
      (envEnabled !== undefined ? !/^(?:0|false|off|no)$/i.test(envEnabled.trim()) : true);

    if (options.filePath === null) {
      this.filePath = null;
    } else {
      const envPath = process.env.OPENSKYDIVE_TELEMETRY_FILE?.trim();
      this.filePath = options.filePath ?? (envPath && envPath.length > 0 ? envPath : DEFAULT_TELEMETRY_FILE);
    }

    this.maxBufferedEvents = options.maxBufferedEvents ?? 1000;
    this.maxFileBytes = options.maxFileBytes ?? 20 * 1024 * 1024;
    const rawOtlp = options.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
    this.otlpEndpoint = rawOtlp && rawOtlp.length > 0 ? rawOtlp.replace(/\/+$/, "") : null;
    this.otlpHeaders = {
      ...parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
      ...(options.otlpHeaders ?? {}),
    };
    this.fetchFn = options.fetchFn ?? fetch;

    if (this.filePath) {
      void this.hydrateRecentFromDisk();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  getTraceFilePath(): string | null {
    return this.filePath;
  }

  getTraceIdForTurn(turnId: number): string {
    let traceId = this.turnTraceIds.get(turnId);
    if (!traceId) {
      traceId = randomHex(16);
      this.turnTraceIds.set(turnId, traceId);
      if (this.turnTraceIds.size > 300) {
        const oldestKey = this.turnTraceIds.keys().next().value;
        if (oldestKey !== undefined) this.turnTraceIds.delete(oldestKey);
      }
    }
    return traceId;
  }

  record(input: {
    source?: TelemetrySource;
    kind: TelemetryEventKind;
    name: string;
    status?: TelemetrySpanStatus;
    turnId?: number;
    traceId?: string;
    parentSpanId?: string;
    timestampMs?: number;
    durationMs?: number;
    attributes?: Record<string, unknown>;
    error?: string;
  }): DebugTraceSpan | null {
    if (!this.enabled) return null;

    const timestampMs = input.timestampMs ?? Date.now();
    const traceId =
      input.traceId ??
      (input.turnId !== undefined ? this.getTraceIdForTurn(input.turnId) : randomHex(16));
    const spanId = randomHex(8);

    const span: DebugTraceSpan = {
      id: `${timestampMs}-${spanId}`,
      traceId,
      spanId,
      parentSpanId: input.parentSpanId,
      turnId: input.turnId,
      timestampMs,
      durationMs:
        input.durationMs !== undefined ? Number(Math.max(0, input.durationMs).toFixed(2)) : undefined,
      source: input.source ?? "daemon",
      kind: input.kind,
      name: input.name,
      status: input.status ?? (input.error ? "error" : "ok"),
      attributes: sanitizeTelemetryAttributes(input.attributes),
      error: input.error ? redactSensitiveString(input.error) : undefined,
    };

    this.events.push(span);
    this.totalRecordedEvents += 1;
    if (this.events.length > this.maxBufferedEvents) {
      this.events.splice(0, this.events.length - this.maxBufferedEvents);
    }

    if (this.filePath) {
      this.enqueueDiskWrite(span);
    }

    if (this.otlpEndpoint) {
      void this.exportSpanToOtlp(span);
    }

    return span;
  }

  getEvents(query: DebugTraceQuery = {}): DebugTraceSpan[] {
    let list = this.events;
    if (query.turnId !== undefined) {
      list = list.filter((e) => e.turnId === query.turnId);
    }
    if (query.kind) {
      list = list.filter((e) => e.kind === query.kind);
    }
    if (query.source) {
      list = list.filter((e) => e.source === query.source);
    }
    if (query.status) {
      list = list.filter((e) => e.status === query.status);
    }
    const limit = Math.max(1, Math.min(query.limit ?? 100, this.maxBufferedEvents));
    return list.slice(-limit);
  }

  getSummary(recentTurnsLimit = 12): DebugTelemetrySummary {
    let errorCount = 0;
    const providerAccum = new Map<
      string,
      {
        attempts: number;
        ok: number;
        errors: number;
        totalLatencyMs: number;
        lastStatus?: number;
        lastError?: string;
        lastSeenMs: number;
      }
    >();
    const turnsMap = new Map<number, TurnTraceSummary>();

    for (const span of this.events) {
      if (span.status === "error") errorCount += 1;

      if (span.kind === "provider.http" || span.kind === "tier2.plan" || span.kind === "tier1.reflex") {
        const providerName =
          typeof span.attributes.provider === "string" ? span.attributes.provider : span.name;
        const acc = providerAccum.get(providerName) ?? {
          attempts: 0,
          ok: 0,
          errors: 0,
          totalLatencyMs: 0,
          lastSeenMs: 0,
        };
        acc.attempts += 1;
        if (span.status === "error") {
          acc.errors += 1;
          if (span.error) acc.lastError = span.error;
        } else {
          acc.ok += 1;
        }
        acc.totalLatencyMs += span.durationMs ?? 0;
        if (typeof span.attributes.httpStatus === "number") {
          acc.lastStatus = span.attributes.httpStatus;
        }
        acc.lastSeenMs = Math.max(acc.lastSeenMs, span.timestampMs);
        providerAccum.set(providerName, acc);
      }

      if (span.turnId !== undefined) {
        const existing = turnsMap.get(span.turnId) ?? {
          turnId: span.turnId,
          status: "ok" as TelemetrySpanStatus,
          startedAtMs: span.timestampMs,
          errorCount: 0,
          spans: [],
        };
        existing.spans.push(span);
        existing.startedAtMs = Math.min(existing.startedAtMs, span.timestampMs);
        if (span.kind === "turn.start") {
          if (typeof span.attributes.instruction === "string") {
            existing.instruction = span.attributes.instruction;
          }
          if (typeof span.attributes.activeAppName === "string") {
            existing.activeApp = span.attributes.activeAppName;
          }
        }
        if (span.kind === "turn.end") {
          if (span.durationMs !== undefined) existing.durationMs = span.durationMs;
          if (typeof span.attributes.summary === "string") {
            existing.summary = span.attributes.summary;
          }
          if (span.status === "error" || span.status === "warn") {
            existing.status = span.status;
          }
        }
        if (span.status === "error") {
          existing.errorCount += 1;
          existing.status = "error";
        }
        turnsMap.set(span.turnId, existing);
      }
    }

    const providerStats: Record<string, ProviderTelemetryStats> = {};
    for (const [provider, acc] of providerAccum.entries()) {
      providerStats[provider] = {
        attempts: acc.attempts,
        ok: acc.ok,
        errors: acc.errors,
        avgLatencyMs: acc.attempts > 0 ? Number((acc.totalLatencyMs / acc.attempts).toFixed(1)) : 0,
        lastStatus: acc.lastStatus,
        lastError: acc.lastError,
        lastSeenMs: acc.lastSeenMs,
      };
    }

    const recentTurns = Array.from(turnsMap.values())
      .sort((a, b) => b.turnId - a.turnId)
      .slice(0, Math.max(1, recentTurnsLimit));

    const recentClientEvents = this.events
      .filter((e) => e.source === "macos" || e.source === "web")
      .slice(-25);

    return {
      enabled: this.enabled,
      traceFile: this.filePath,
      otlpExportConfigured: Boolean(this.otlpEndpoint),
      bufferedEvents: this.events.length,
      totalRecordedEvents: this.totalRecordedEvents,
      errorCount,
      providerStats,
      recentTurns,
      recentClientEvents,
    };
  }

  async clear(): Promise<void> {
    this.events = [];
    this.turnTraceIds.clear();
    if (!this.filePath) return;
    await this.writeChain;
    try {
      await unlink(this.filePath);
    } catch {
      // Ignore if file doesn't exist yet
    }
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private enqueueDiskWrite(span: DebugTraceSpan): void {
    const filePath = this.filePath;
    if (!filePath) return;
    const line = `${JSON.stringify(span)}\n`;

    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.dirEnsured) {
          await mkdir(dirname(filePath), { recursive: true });
          this.dirEnsured = true;
        }
        try {
          const info = await stat(filePath);
          if (info.size >= this.maxFileBytes) {
            await rename(filePath, `${filePath}.1`).catch(() => undefined);
          }
        } catch {
          // File does not exist yet
        }
        await appendFile(filePath, line, "utf8");
      })
      .catch(() => {
        // Never crash the daemon if telemetry disk write fails
      });
  }

  private async hydrateRecentFromDisk(): Promise<void> {
    if (!this.filePath) return;
    try {
      const content = await readFile(this.filePath, "utf8");
      const lines = content.trim().split("\n");
      const slice = lines.slice(-this.maxBufferedEvents);
      const loaded: DebugTraceSpan[] = [];
      for (const line of slice) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as DebugTraceSpan;
          if (parsed && typeof parsed.id === "string" && typeof parsed.kind === "string") {
            loaded.push(parsed);
          }
        } catch {
          // Skip malformed line
        }
      }
      if (loaded.length > 0 && this.events.length === 0) {
        this.events = loaded;
        this.totalRecordedEvents = Math.max(this.totalRecordedEvents, loaded.length);
      }
    } catch {
      // No prior trace file
    }
  }

  private async exportSpanToOtlp(span: DebugTraceSpan): Promise<void> {
    if (!this.otlpEndpoint) return;
    const url = this.otlpEndpoint.endsWith("/v1/traces")
      ? this.otlpEndpoint
      : `${this.otlpEndpoint}/v1/traces`;

    const startNano = BigInt(Math.round(span.timestampMs)) * 1_000_000n;
    const endNano =
      startNano + BigInt(Math.round(Math.max(0, span.durationMs ?? 1))) * 1_000_000n;

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "openskydive" } },
              { key: "openskydive.source", value: { stringValue: span.source } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "openskydive.debug-telemetry", version: "0.1.0" },
              spans: [
                {
                  traceId: span.traceId,
                  spanId: span.spanId,
                  parentSpanId: span.parentSpanId ?? "",
                  name: `${span.kind}:${span.name}`,
                  kind: 1,
                  startTimeUnixNano: startNano.toString(),
                  endTimeUnixNano: endNano.toString(),
                  attributes: toOtlpAttributes({
                    ...span.attributes,
                    turnId: span.turnId,
                    error: span.error,
                  }),
                  status: {
                    code: span.status === "error" ? 2 : 1,
                    message: span.error ?? "",
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    try {
      await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.otlpHeaders,
        },
        body: JSON.stringify(payload),
      });
    } catch {
      // Best-effort OTLP export; never block or throw into daemon execution
    }
  }
}
