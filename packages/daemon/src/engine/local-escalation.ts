import type { MemoryPressureLevel, ReflexResult } from "@openskydive/protocol";
import type { FetchLike } from "../providers/decision.js";

export interface MlxHealthResult {
  healthy: boolean;
  backend: string | null;
  loadedModels: string[];
  checkedAtMs: number;
}

export interface MemoryPressureResult {
  memoryPressure: MemoryPressureLevel;
  localModelsEnabled: boolean;
  unloaded: boolean;
  reloaded?: boolean;
  freeRamMb?: number;
}

export interface EscalationDecision {
  escalate: boolean;
  reason?: string;
}

export interface LocalFailureResult {
  escalated: boolean;
  consecutiveLocalFailures: number;
  reason?: string;
}

export interface LocalEscalationStatus {
  localModelsEnabled: boolean;
  memoryPressure: MemoryPressureLevel;
  mlxUrl: string | null;
  mlxHealthy: boolean;
  mlxBackend: string | null;
  mlxLoadedModels: string[];
  confidenceThreshold: number;
  consecutiveLocalFailures: number;
  escalationsCount: number;
  localHitsCount: number;
  macroHitsCount: number;
  lastEscalationReason: string | null;
}

export interface LocalEscalationControllerOptions {
  initialLocalModelsEnabled?: boolean;
  confidenceThreshold?: number;
  maxConsecutiveFailures?: number;
  failureCooldownMs?: number;
  healthTimeoutMs?: number;
  nowFn?: () => number;
  fetchFn?: FetchLike;
  onLocalModelsEnabledChange?: (enabled: boolean) => void;
}

function normalizeBaseUrl(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export class LocalEscalationController {
  private readonly confidenceThreshold: number;
  private readonly maxConsecutiveFailures: number;
  private readonly failureCooldownMs: number;
  private readonly healthTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly fetchFn: FetchLike;
  private readonly onLocalModelsEnabledChange?: (enabled: boolean) => void;

  private memoryPressure: MemoryPressureLevel = "normal";
  private userLocalModelsPreference: boolean;
  private localModelsEnabled: boolean;
  private consecutiveLocalFailures = 0;
  private lastLocalFailureAtMs: number | null = null;
  private localHitsCount = 0;
  private escalationsCount = 0;
  private lastEscalationReason: string | null = null;
  private mlxHealthy = false;
  private mlxBackend: string | null = null;
  private mlxLoadedModels: string[] = [];

  constructor(options: LocalEscalationControllerOptions = {}) {
    this.userLocalModelsPreference = options.initialLocalModelsEnabled ?? true;
    this.localModelsEnabled = this.userLocalModelsPreference;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.78;
    this.maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 2);
    this.failureCooldownMs = Math.max(1000, options.failureCooldownMs ?? 30_000);
    this.healthTimeoutMs = Math.max(100, options.healthTimeoutMs ?? 1500);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.fetchFn = options.fetchFn ?? fetch;
    this.onLocalModelsEnabledChange = options.onLocalModelsEnabledChange;
  }

  getConfidenceThreshold(): number {
    return this.confidenceThreshold;
  }

  getMemoryPressure(): MemoryPressureLevel {
    return this.memoryPressure;
  }

  isLocalModelsEnabled(): boolean {
    return this.localModelsEnabled;
  }

  getConsecutiveLocalFailures(): number {
    return this.consecutiveLocalFailures;
  }

  getEscalationsCount(): number {
    return this.escalationsCount;
  }

  getLocalHitsCount(): number {
    return this.localHitsCount;
  }

  getLastEscalationReason(): string | null {
    return this.lastEscalationReason;
  }

  setUserLocalModelsEnabled(enabled: boolean): void {
    this.userLocalModelsPreference = enabled;
    if (this.memoryPressure === "normal") {
      this.localModelsEnabled = enabled;
      if (enabled) {
        this.consecutiveLocalFailures = 0;
        this.lastLocalFailureAtMs = null;
      }
    } else if (!enabled) {
      this.localModelsEnabled = false;
    }
  }

  isCloudEscalationForced(): boolean {
    if (this.consecutiveLocalFailures < this.maxConsecutiveFailures) {
      return false;
    }
    if (
      this.lastLocalFailureAtMs !== null &&
      this.nowFn() - this.lastLocalFailureAtMs >= this.failureCooldownMs
    ) {
      this.consecutiveLocalFailures = 0;
      this.lastLocalFailureAtMs = null;
      return false;
    }
    return true;
  }

  canUseLocalModels(mlxUrl?: string | null): boolean {
    return (
      this.localModelsEnabled &&
      this.memoryPressure === "normal" &&
      Boolean(normalizeBaseUrl(mlxUrl)) &&
      !this.isCloudEscalationForced()
    );
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = this.healthTimeoutMs,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchFn(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async checkMlxHealth(mlxUrl?: string | null): Promise<MlxHealthResult> {
    const base = normalizeBaseUrl(mlxUrl);
    const checkedAtMs = Date.now();
    if (!base) {
      this.mlxHealthy = false;
      this.mlxBackend = null;
      this.mlxLoadedModels = [];
      return {
        healthy: false,
        backend: null,
        loadedModels: [],
        checkedAtMs,
      };
    }

    try {
      const response = await this.fetchWithTimeout(`${base}/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });

      if (!response.ok) {
        this.mlxHealthy = false;
        this.mlxBackend = null;
        this.mlxLoadedModels = [];
        return { healthy: false, backend: null, loadedModels: [], checkedAtMs };
      }

      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const healthy = json.ok !== false && json.status !== "error" && json.status !== "unhealthy";
      const backend =
        typeof json.backend === "string"
          ? json.backend
          : typeof json.runtime === "string"
            ? json.runtime
            : typeof json.engine === "string"
              ? json.engine
              : healthy
                ? "mlx"
                : null;

      const loadedModels = extractStringArray(
        json.loaded_models ?? json.loadedModels ?? json.models,
      );

      this.mlxHealthy = healthy;
      this.mlxBackend = backend;
      this.mlxLoadedModels = loadedModels;

      return {
        healthy,
        backend,
        loadedModels: [...loadedModels],
        checkedAtMs,
      };
    } catch {
      this.mlxHealthy = false;
      this.mlxBackend = null;
      this.mlxLoadedModels = [];
      return {
        healthy: false,
        backend: null,
        loadedModels: [],
        checkedAtMs,
      };
    }
  }

  async handleMemoryPressure(
    level: MemoryPressureLevel,
    freeRamMb?: number,
    mlxUrl?: string | null,
  ): Promise<MemoryPressureResult> {
    this.memoryPressure = level;
    const base = normalizeBaseUrl(mlxUrl);

    if (level === "warning" || level === "critical") {
      // Immediately flip localModelsEnabled off before awaiting network I/O
      this.localModelsEnabled = false;
      this.onLocalModelsEnabledChange?.(false);
      this.mlxLoadedModels = [];
      this.lastEscalationReason = `Memory pressure ${level}${freeRamMb !== undefined ? ` (${freeRamMb} MB free)` : ""} — local MLX models unloaded`;

      if (base) {
        try {
          await this.fetchWithTimeout(`${base}/v1/unload`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              reason: "memory_pressure",
              level,
              freeRamMb,
            }),
          });
        } catch {
          // Ignore network errors cleanly so memory-pressure fallback never stalls
        }
      }

      return {
        memoryPressure: level,
        localModelsEnabled: false,
        unloaded: true,
        freeRamMb,
      };
    }

    // Recovery to "normal"
    const shouldRestore = this.userLocalModelsPreference;
    this.localModelsEnabled = shouldRestore;
    this.consecutiveLocalFailures = 0;
    this.onLocalModelsEnabledChange?.(shouldRestore);

    let reloaded = false;
    if (base && shouldRestore) {
      try {
        const res = await this.fetchWithTimeout(`${base}/v1/reload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: "memory_pressure_normal",
            freeRamMb,
          }),
        });
        reloaded = res.ok;
        if (res.ok) {
          const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          const models = extractStringArray(json.loaded_models ?? json.loadedModels ?? json.models);
          if (models.length > 0) {
            this.mlxLoadedModels = models;
          }
          this.mlxHealthy = true;
        }
      } catch {
        // Ignore network errors cleanly during reload attempt
      }
    }

    return {
      memoryPressure: "normal",
      localModelsEnabled: this.localModelsEnabled,
      unloaded: false,
      reloaded,
      freeRamMb,
    };
  }

  shouldEscalateDecision(reflex: ReflexResult): EscalationDecision {
    if (this.isCloudEscalationForced()) {
      return {
        escalate: true,
        reason: `Consecutive local failures (${this.consecutiveLocalFailures}) reached escalation threshold (${this.maxConsecutiveFailures})`,
      };
    }

    if (
      reflex.selectedAxConfidence !== undefined &&
      reflex.selectedAxConfidence < this.confidenceThreshold
    ) {
      return {
        escalate: true,
        reason: `AX confidence ${reflex.selectedAxConfidence.toFixed(2)} below threshold ${this.confidenceThreshold.toFixed(2)}`,
      };
    }

    if (reflex.provider === "local-mlx") {
      if (reflex.box && reflex.box.confidence < this.confidenceThreshold) {
        return {
          escalate: true,
          reason: `Local MLX box confidence ${reflex.box.confidence.toFixed(2)} below threshold ${this.confidenceThreshold.toFixed(2)}`,
        };
      }

      if (
        reflex.recommendedTierConfidence !== undefined &&
        reflex.recommendedTierConfidence < this.confidenceThreshold
      ) {
        return {
          escalate: true,
          reason: `Local MLX ${reflex.recommendedTier} confidence ${reflex.recommendedTierConfidence.toFixed(2)} below threshold ${this.confidenceThreshold.toFixed(2)}`,
        };
      }
    }

    return { escalate: false };
  }

  recordLocalHit(): void {
    this.localHitsCount += 1;
    this.consecutiveLocalFailures = 0;
    this.lastLocalFailureAtMs = null;
  }

  recordEscalation(reason: string): void {
    this.escalationsCount += 1;
    this.lastEscalationReason = reason;
  }

  recordLocalFailure(reason?: string): LocalFailureResult {
    this.consecutiveLocalFailures += 1;
    this.lastLocalFailureAtMs = this.nowFn();
    if (this.consecutiveLocalFailures >= this.maxConsecutiveFailures) {
      const escalationReason =
        reason ??
        `Automatic cloud escalation after ${this.consecutiveLocalFailures} consecutive local failures`;
      this.recordEscalation(escalationReason);
      return {
        escalated: true,
        consecutiveLocalFailures: this.consecutiveLocalFailures,
        reason: escalationReason,
      };
    }

    return {
      escalated: false,
      consecutiveLocalFailures: this.consecutiveLocalFailures,
    };
  }

  resetLocalFailures(): void {
    this.consecutiveLocalFailures = 0;
  }

  getStatus(mlxUrl?: string | null, macroHitsCount = 0): LocalEscalationStatus {
    return {
      localModelsEnabled: this.localModelsEnabled,
      memoryPressure: this.memoryPressure,
      mlxUrl: normalizeBaseUrl(mlxUrl),
      mlxHealthy: this.mlxHealthy,
      mlxBackend: this.mlxBackend,
      mlxLoadedModels: [...this.mlxLoadedModels],
      confidenceThreshold: this.confidenceThreshold,
      consecutiveLocalFailures: this.consecutiveLocalFailures,
      escalationsCount: this.escalationsCount,
      localHitsCount: this.localHitsCount,
      macroHitsCount,
      lastEscalationReason: this.lastEscalationReason,
    };
  }
}
