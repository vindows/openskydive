import type { AXNode, ScreenSnapshot } from "@openskydive/protocol";

export interface FrameEntry {
  snapshot: ScreenSnapshot;
  ingestedAtMs: number;
  changedTileRatio: number;
  settled: boolean;
}

export interface FrameStreamMetrics {
  bufferSize: number;
  capacity: number;
  estimatedFps: number;
  lastChangedTileRatio: number;
  settled: boolean;
  totalFramesIngested: number;
  settleThreshold: number;
  consecutiveSettledFrames: number;
  isStreaming: boolean;
}

export interface SettleWaitResult {
  settled: boolean;
  snapshot: ScreenSnapshot | null;
  waitedMs: number;
  timedOut: boolean;
}

export type SettledCallback = (snapshot: ScreenSnapshot, frame: FrameEntry) => void;

export interface FrameStreamOptions {
  capacity?: number;
  settleThreshold?: number;
  settleConsecutiveFrames?: number;
  tileCount?: number;
  streamingWindowMs?: number;
  onSettled?: SettledCallback;
}

interface PendingSettleWaiter {
  resolve: (result: SettleWaitResult) => void;
  timer: NodeJS.Timeout;
  startedAtPerf: number;
  cleanupAbort?: () => void;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function computeImageTileDiffRatio(
  prevBase64: string | undefined,
  currBase64: string | undefined,
  tileCount: number,
): number {
  if (!prevBase64 && !currBase64) return 0;
  if (!prevBase64 || !currBase64) return 1;
  if (prevBase64 === currBase64) return 0;

  const prevBuf = Buffer.from(prevBase64, "base64");
  const currBuf = Buffer.from(currBase64, "base64");
  const maxLen = Math.max(prevBuf.length, currBuf.length);
  if (maxLen === 0) return 0;

  const effectiveTiles = Math.max(1, Math.min(tileCount, maxLen));
  let changedTiles = 0;

  for (let i = 0; i < effectiveTiles; i++) {
    const start = Math.floor((i * maxLen) / effectiveTiles);
    const end = Math.floor(((i + 1) * maxLen) / effectiveTiles);

    const prevSlice = prevBuf.subarray(Math.min(start, prevBuf.length), Math.min(end, prevBuf.length));
    const currSlice = currBuf.subarray(Math.min(start, currBuf.length), Math.min(end, currBuf.length));

    if (prevSlice.length !== currSlice.length || !prevSlice.equals(currSlice)) {
      changedTiles++;
    }
  }

  return clamp01(changedTiles / effectiveTiles);
}

function axNodeFingerprint(node: AXNode): string {
  return [
    node.role,
    node.title,
    node.value ?? "",
    node.description ?? "",
    node.enabled ? "1" : "0",
    node.focused ? "1" : "0",
    Math.round(node.bounds.x),
    Math.round(node.bounds.y),
    Math.round(node.bounds.width),
    Math.round(node.bounds.height),
  ].join("|");
}

function computeAxDiffRatio(prev: ScreenSnapshot, curr: ScreenSnapshot): number {
  let metadataShift = 0;
  if (prev.activeAppBundleId !== curr.activeAppBundleId) {
    metadataShift = 1;
  } else if (
    prev.activeWindowTitle !== curr.activeWindowTitle ||
    (prev.activeUrl ?? "") !== (curr.activeUrl ?? "")
  ) {
    metadataShift = 0.5;
  }

  const prevMap = new Map<string, string>();
  for (const node of prev.axNodes) {
    prevMap.set(node.id, axNodeFingerprint(node));
  }

  const currMap = new Map<string, string>();
  for (const node of curr.axNodes) {
    currMap.set(node.id, axNodeFingerprint(node));
  }

  const allIds = new Set<string>([...prevMap.keys(), ...currMap.keys()]);
  if (allIds.size === 0) {
    return metadataShift;
  }

  let changedCount = 0;
  for (const id of allIds) {
    if (prevMap.get(id) !== currMap.get(id)) {
      changedCount++;
    }
  }

  const nodeDiffRatio = changedCount / allIds.size;
  return clamp01(Math.max(metadataShift, nodeDiffRatio));
}

export function computeChangedTileRatio(
  prev: ScreenSnapshot | null,
  curr: ScreenSnapshot,
  tileCount = 32,
): number {
  if (curr.changedTileRatio !== undefined && Number.isFinite(curr.changedTileRatio)) {
    return clamp01(curr.changedTileRatio);
  }
  if (!prev) {
    return 0;
  }

  const visualRatio = computeImageTileDiffRatio(prev.imageBase64, curr.imageBase64, tileCount);
  const axRatio = computeAxDiffRatio(prev, curr);
  return Number(clamp01(Math.max(visualRatio, axRatio)).toFixed(4));
}

export class FrameStreamEngine {
  private readonly capacity: number;
  private readonly settleThreshold: number;
  private readonly settleConsecutiveFrames: number;
  private readonly tileCount: number;
  private readonly streamingWindowMs: number;

  private readonly buffer: FrameEntry[] = [];
  private readonly settledListeners = new Set<SettledCallback>();
  private readonly settleWaiters = new Set<PendingSettleWaiter>();

  private totalFramesIngested = 0;
  private consecutiveSettledFrames = 0;
  private settled = true;
  private lastChangedTileRatio = 0;
  private lastIngestedAtMs = 0;

  constructor(options: FrameStreamOptions = {}) {
    this.capacity = Math.max(1, options.capacity ?? 24);
    this.settleThreshold = clamp01(options.settleThreshold ?? 0.02);
    this.settleConsecutiveFrames = Math.max(1, options.settleConsecutiveFrames ?? 2);
    this.tileCount = Math.max(4, options.tileCount ?? 32);
    this.streamingWindowMs = Math.max(500, options.streamingWindowMs ?? 5000);

    if (options.onSettled) {
      this.settledListeners.add(options.onSettled);
    }
  }

  onSettled(callback: SettledCallback): () => void {
    this.settledListeners.add(callback);
    return () => {
      this.settledListeners.delete(callback);
    };
  }

  ingest(snapshot: ScreenSnapshot, nowMs = Date.now()): FrameEntry {
    const prevEntry = this.buffer.length > 0 ? this.buffer[this.buffer.length - 1] : null;
    const computedRatio = computeChangedTileRatio(
      prevEntry ? prevEntry.snapshot : null,
      snapshot,
      this.tileCount,
    );

    const wasSettled = this.settled;
    const isFirstFrame = this.totalFramesIngested === 0;
    const hasExplicitRatio =
      snapshot.changedTileRatio !== undefined && Number.isFinite(snapshot.changedTileRatio);
    const explicitlySettled =
      hasExplicitRatio && snapshot.settled === true && computedRatio <= this.settleThreshold;
    const explicitlyUnsettled = snapshot.settled === false;

    if (explicitlyUnsettled || computedRatio > this.settleThreshold) {
      this.consecutiveSettledFrames = 0;
      this.settled = false;
    } else if (explicitlySettled) {
      this.consecutiveSettledFrames = this.settleConsecutiveFrames;
      this.settled = true;
    } else {
      if (isFirstFrame) {
        this.settled = snapshot.settled ?? true;
        this.consecutiveSettledFrames = this.settled ? this.settleConsecutiveFrames : 0;
      } else {
        this.consecutiveSettledFrames += 1;
        if (this.consecutiveSettledFrames >= this.settleConsecutiveFrames) {
          this.settled = true;
        }
      }
    }

    this.lastChangedTileRatio = computedRatio;
    this.lastIngestedAtMs = nowMs;
    this.totalFramesIngested += 1;

    const enrichedSnapshot: ScreenSnapshot = {
      ...snapshot,
      changedTileRatio: computedRatio,
      settled: this.settled,
    };

    const entry: FrameEntry = {
      snapshot: enrichedSnapshot,
      ingestedAtMs: nowMs,
      changedTileRatio: computedRatio,
      settled: this.settled,
    };

    this.buffer.push(entry);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }

    // Transition from unsettled -> settled triggers settle callbacks and resolves waiters
    if (!wasSettled && this.settled) {
      this.notifySettled(entry);
    }

    return entry;
  }

  private notifySettled(entry: FrameEntry): void {
    for (const waiter of [...this.settleWaiters]) {
      this.settleWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve({
        settled: true,
        snapshot: entry.snapshot,
        waitedMs: Math.max(0, Math.round(performance.now() - waiter.startedAtPerf)),
        timedOut: false,
      });
    }

    for (const listener of this.settledListeners) {
      try {
        listener(entry.snapshot, entry);
      } catch {
        // Isolate listener failures from frame ingestion
      }
    }
  }

  waitForSettle(timeoutMs = 400, signal?: AbortSignal): Promise<SettleWaitResult> {
    const latest = this.getLatestSnapshot();
    if (this.settled) {
      return Promise.resolve({
        settled: true,
        snapshot: latest,
        waitedMs: 0,
        timedOut: false,
      });
    }

    if (signal?.aborted) {
      return Promise.resolve({
        settled: false,
        snapshot: latest,
        waitedMs: 0,
        timedOut: false,
      });
    }

    const boundedTimeout = Math.max(1, timeoutMs);
    const startedAtPerf = performance.now();

    return new Promise<SettleWaitResult>((resolve) => {
      const waiter: PendingSettleWaiter = {
        resolve,
        startedAtPerf,
        timer: setTimeout(() => {
          this.settleWaiters.delete(waiter);
          waiter.cleanupAbort?.();
          resolve({
            settled: this.settled,
            snapshot: this.getLatestSnapshot(),
            waitedMs: Math.max(0, Math.round(performance.now() - startedAtPerf)),
            timedOut: !this.settled,
          });
        }, boundedTimeout),
      };
      waiter.timer.unref?.();

      if (signal) {
        const onAbort = () => {
          this.settleWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          resolve({
            settled: this.settled,
            snapshot: this.getLatestSnapshot(),
            waitedMs: Math.max(0, Math.round(performance.now() - startedAtPerf)),
            timedOut: false,
          });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.settleWaiters.add(waiter);
    });
  }

  getFilmstrip(count?: number): FrameEntry[] {
    if (count === undefined) {
      return [...this.buffer];
    }
    const clamped = Math.max(0, Math.min(this.buffer.length, Math.floor(count)));
    if (clamped === 0) return [];
    return this.buffer.slice(-clamped);
  }

  getLatestFrame(): FrameEntry | null {
    return this.buffer.length > 0 ? this.buffer[this.buffer.length - 1] : null;
  }

  getLatestSnapshot(): ScreenSnapshot | null {
    return this.getLatestFrame()?.snapshot ?? null;
  }

  isSettled(): boolean {
    return this.settled;
  }

  isStreaming(nowMs = Date.now()): boolean {
    return this.totalFramesIngested > 0 && nowMs - this.lastIngestedAtMs <= this.streamingWindowMs;
  }

  private computeEstimatedFps(): number {
    if (this.buffer.length < 2) return 0;
    const first = this.buffer[0];
    const last = this.buffer[this.buffer.length - 1];
    const spanMs = Math.max(
      last.snapshot.timestampMs - first.snapshot.timestampMs,
      last.ingestedAtMs - first.ingestedAtMs,
    );
    if (spanMs <= 0) return 0;
    const fps = ((this.buffer.length - 1) * 1000) / spanMs;
    return Number(fps.toFixed(2));
  }

  getMetrics(nowMs = Date.now()): FrameStreamMetrics {
    return {
      bufferSize: this.buffer.length,
      capacity: this.capacity,
      estimatedFps: this.computeEstimatedFps(),
      lastChangedTileRatio: this.lastChangedTileRatio,
      settled: this.settled,
      totalFramesIngested: this.totalFramesIngested,
      settleThreshold: this.settleThreshold,
      consecutiveSettledFrames: this.consecutiveSettledFrames,
      isStreaming: this.isStreaming(nowMs),
    };
  }

  clear(): void {
    this.buffer.length = 0;
    this.consecutiveSettledFrames = 0;
    this.settled = true;
    this.lastChangedTileRatio = 0;
    for (const waiter of [...this.settleWaiters]) {
      this.settleWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve({
        settled: true,
        snapshot: null,
        waitedMs: Math.max(0, Math.round(performance.now() - waiter.startedAtPerf)),
        timedOut: false,
      });
    }
  }
}
