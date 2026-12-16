import { OverlayAnnotationSchema, type OverlayAnnotation } from "@openskydive/protocol";

export interface AnnotationManagerOptions {
  maxAnnotations?: number;
  onChange?: (annotations: OverlayAnnotation[]) => void;
}

interface StoredAnnotation {
  annotation: OverlayAnnotation;
  createdAtMs: number;
  expiresAtMs?: number;
  timer?: NodeJS.Timeout;
}

export class AnnotationManager {
  private readonly maxAnnotations: number;
  private readonly entries = new Map<string, StoredAnnotation>();
  private readonly listeners = new Set<(annotations: OverlayAnnotation[]) => void>();

  constructor(options: AnnotationManagerOptions = {}) {
    this.maxAnnotations = Math.max(1, options.maxAnnotations ?? 30);
    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
  }

  subscribe(listener: (annotations: OverlayAnnotation[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    const snapshot = this.getAnnotations();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Never allow listener errors to disrupt annotation management
      }
    }
  }

  private removeEntry(id: string): boolean {
    const existing = this.entries.get(id);
    if (!existing) return false;
    if (existing.timer) {
      clearTimeout(existing.timer);
    }
    this.entries.delete(id);
    return true;
  }

  private pruneExpired(nowMs = Date.now()): boolean {
    let pruned = false;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
        this.removeEntry(id);
        pruned = true;
      }
    }
    return pruned;
  }

  addAnnotation(rawAnnotation: OverlayAnnotation, nowMs = Date.now()): OverlayAnnotation {
    const annotation = OverlayAnnotationSchema.parse(rawAnnotation);

    // Replace existing entry (and clear old TTL timer) if updating by ID
    this.removeEntry(annotation.id);

    const ttlMs =
      annotation.ttlMs !== undefined && Number.isFinite(annotation.ttlMs) && annotation.ttlMs > 0
        ? annotation.ttlMs
        : undefined;

    const stored: StoredAnnotation = {
      annotation,
      createdAtMs: nowMs,
      expiresAtMs: ttlMs !== undefined ? nowMs + ttlMs : undefined,
    };

    if (ttlMs !== undefined) {
      const timer = setTimeout(() => {
        if (this.removeEntry(annotation.id)) {
          this.emitChange();
        }
      }, ttlMs);
      timer.unref?.();
      stored.timer = timer;
    }

    this.entries.set(annotation.id, stored);

    // Enforce bounded capacity by dropping oldest entries first
    while (this.entries.size > this.maxAnnotations) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeEntry(oldestKey);
    }

    this.emitChange();
    return annotation;
  }

  updateChecklistItem(
    annotationId: string,
    itemId: string,
    checked: boolean,
  ): OverlayAnnotation | null {
    this.pruneExpired();
    const entry = this.entries.get(annotationId);
    if (!entry || entry.annotation.kind !== "checklist" || !entry.annotation.items) {
      return null;
    }

    let found = false;
    const nextItems = entry.annotation.items.map((item) => {
      if (item.id === itemId) {
        found = true;
        return { ...item, checked };
      }
      return item;
    });

    if (!found) {
      return null;
    }

    entry.annotation = {
      ...entry.annotation,
      items: nextItems,
    };

    this.emitChange();
    return entry.annotation;
  }

  clearAnnotation(id?: string): void {
    if (id !== undefined) {
      this.removeEntry(id);
    } else {
      for (const existingId of [...this.entries.keys()]) {
        this.removeEntry(existingId);
      }
    }
    this.emitChange();
  }

  getAnnotation(id: string): OverlayAnnotation | undefined {
    const pruned = this.pruneExpired();
    if (pruned) {
      this.emitChange();
    }
    return this.entries.get(id)?.annotation;
  }

  getAnnotations(): OverlayAnnotation[] {
    const nowMs = Date.now();
    const active: OverlayAnnotation[] = [];
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
        this.removeEntry(id);
      } else {
        active.push(entry.annotation);
      }
    }
    return active;
  }

  getCount(): number {
    return this.getAnnotations().length;
  }

  dispose(): void {
    for (const existingId of [...this.entries.keys()]) {
      this.removeEntry(existingId);
    }
  }
}
