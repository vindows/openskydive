import type { ScreenSnapshot } from "@openskydive/protocol";
import type { DecisionProviderRouter } from "../providers/decision.js";
import type { Orchestrator, TurnRecord } from "./orchestrator.js";

export type VoiceMode = "push_to_talk" | "hands_free";

export interface AudioChunkInput {
  pcm16Base64: string;
  sampleRateHz?: number;
  transcriptPartial?: string;
  isFinal?: boolean;
  rmsLevel?: number;
}

export interface SpeculativePrepHint {
  target: string;
  kind: "app" | "page" | "workflow";
  partialTranscript: string;
  detectedAtMs: number;
  prewarmedFocus: boolean;
}

export interface VoiceStreamMetrics {
  mode: VoiceMode;
  vadActive: boolean;
  lastRmsLevel: number;
  ignoredAmbientCount: number;
  bargeInCount: number;
  speculativePrepCount: number;
  lastSpeculativePrep: SpeculativePrepHint | null;
  lastTranscript: string | null;
  lastVoiceBargeInMs: number | null;
}

export interface VoiceChunkOutcome {
  action:
    | "none"
    | "listening"
    | "speculative_prep"
    | "ignored_ambient"
    | "submitted"
    | "barge_in_abort"
    | "barge_in_pivot";
  transcript?: string;
  cleanedInstruction?: string;
  speculativePrep?: SpeculativePrepHint;
  addressedToAgent?: number;
  userInterrupted?: number;
  abortedTurnId?: number | null;
  turnPromise?: Promise<TurnRecord>;
}

export interface VoiceStreamOptions {
  decisionRouter: DecisionProviderRouter;
  orchestrator: Orchestrator;
  initialMode?: VoiceMode;
  vadThreshold?: number;
  ambientRejectThreshold?: number;
  bargeInThreshold?: number;
  onSpeculativePrep?: (hint: SpeculativePrepHint) => void | Promise<void>;
}

const KNOWN_SPECULATIVE_TARGETS: Array<{
  pattern: RegExp;
  target: string;
  kind: "app" | "page" | "workflow";
}> = [
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?mail\b|\bcompose\s+(?:an?\s+)?(?:email|mail)\b/i, target: "Mail", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus)\s+(?:the\s+)?tasks?\b|\badd\s+(?:a\s+)?(?:task|todo)\b/i, target: "Tasks", kind: "page" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?notes?\b/i, target: "Notes", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?safari\b/i, target: "Safari", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?(?:google\s+)?chrome\b/i, target: "Google Chrome", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?slack\b/i, target: "Slack", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?calendar\b/i, target: "Calendar", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?terminal\b/i, target: "Terminal", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?finder\b/i, target: "Finder", kind: "app" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?canvas\b/i, target: "Canvas", kind: "page" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?settings\b/i, target: "Settings", kind: "page" },
  { pattern: /\b(?:open|switch\s+to|go\s+to|focus|launch)\s+(?:the\s+)?inbox\b/i, target: "Inbox", kind: "page" },
];

export function detectSpeculativeTarget(partialTranscript: string): {
  target: string;
  kind: "app" | "page" | "workflow";
} | null {
  const trimmed = partialTranscript.trim();
  if (!trimmed) return null;

  for (const entry of KNOWN_SPECULATIVE_TARGETS) {
    if (entry.pattern.test(trimmed)) {
      return { target: entry.target, kind: entry.kind };
    }
  }

  const generic = trimmed.match(
    /\b(?:open|switch\s+to|go\s+to|navigate\s+to|focus|launch)\s+(?:the\s+)?([a-z][a-z0-9._-]{1,24})(?:\s+and\b|\s*\.\.\.|$)/i,
  );
  if (generic) {
    const rawTarget = generic[1].trim();
    const stopTargets = new Set(["it", "that", "this", "the", "a", "an", "my"]);
    if (!stopTargets.has(rawTarget.toLowerCase())) {
      return {
        target: rawTarget.charAt(0).toUpperCase() + rawTarget.slice(1),
        kind: "app",
      };
    }
  }

  return null;
}

export function stripWakeWordPrefix(transcript: string): string {
  const trimmed = transcript.trim();
  const stripped = trimmed
    .replace(/^(?:hey|ok|okay)\s+skydive[,:.\s!-]*/i, "")
    .replace(/^skydive[,:.\s!-]+/i, "")
    .trim();
  return stripped.length >= 2 ? stripped : trimmed;
}

export function extractPivotedInstruction(transcript: string): string | null {
  let text = stripWakeWordPrefix(transcript).trim();

  // Handle "change it to <clause>" anywhere after interrupt opener
  const changeItToMatch = text.match(/\bchange\s+it\s+to\s+(.+)$/i);
  if (changeItToMatch && changeItToMatch[1].trim().length >= 2) {
    return changeItToMatch[1].trim().replace(/[.,;!]+$/, "").trim();
  }

  // Iteratively strip leading interrupt/barge-in openers and conjunctions
  let prev = "";
  while (text !== prev) {
    prev = text;
    text = text
      .replace(
        /^(?:wait(?:\s+a\s+sec(?:ond)?)?|hold\s+on|no|actually|stop(?:\s+that|\s+it)?|cancel(?:\s+that|\s+it)?|abort|never\s*mind|pause|hands\s*off|scratch\s+that|forget\s+(?:that|it))[,:.\s!-]*/i,
        "",
      )
      .replace(/^(?:and|then|instead|rather|please|just)[,:.\s!-]+/i, "")
      .trim();
  }

  // Strip trailing "instead"
  text = text.replace(/[\s,]+instead[.!?]*$/i, "").trim();

  if (text.length < 2) {
    return null;
  }
  if (/^(?:stop|cancel|abort|wait|pause|never\s*mind|instead|actually)$/i.test(text)) {
    return null;
  }

  return text;
}

function makeFallbackSnapshot(): ScreenSnapshot {
  return {
    frameId: "voice-fallback",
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
}

export class VoiceStreamEngine {
  private readonly decisionRouter: DecisionProviderRouter;
  private readonly orchestrator: Orchestrator;
  private readonly vadThreshold: number;
  private readonly ambientRejectThreshold: number;
  private readonly bargeInThreshold: number;
  private readonly onSpeculativePrep?: (hint: SpeculativePrepHint) => void | Promise<void>;

  private mode: VoiceMode;
  private vadActive = false;
  private lastRmsLevel = 0;
  private ignoredAmbientCount = 0;
  private bargeInCount = 0;
  private speculativePrepCount = 0;
  private lastSpeculativePrep: SpeculativePrepHint | null = null;
  private lastTranscript: string | null = null;
  private activeUtteranceSpeculativeTarget: string | null = null;
  private lastVoiceBargeInMs: number | null = null;

  private static readonly RECENT_ABORT_WINDOW_MS = 2_500;

  constructor(options: VoiceStreamOptions) {
    this.decisionRouter = options.decisionRouter;
    this.orchestrator = options.orchestrator;
    this.mode = options.initialMode ?? "push_to_talk";
    this.vadThreshold = options.vadThreshold ?? 0.02;
    this.ambientRejectThreshold = options.ambientRejectThreshold ?? 0.85;
    this.bargeInThreshold = options.bargeInThreshold ?? 0.85;
    this.onSpeculativePrep = options.onSpeculativePrep;
  }

  getMode(): VoiceMode {
    return this.mode;
  }

  setMode(mode: VoiceMode): VoiceMode {
    this.mode = mode;
    return this.mode;
  }

  recordBargeInAbort(timestampMs = Date.now()): void {
    this.lastVoiceBargeInMs = timestampMs;
  }

  getLastVoiceBargeInMs(): number | null {
    const orchMs = this.orchestrator.getLastVoiceBargeInMs();
    if (this.lastVoiceBargeInMs === null) return orchMs;
    if (orchMs === null) return this.lastVoiceBargeInMs;
    return Math.max(this.lastVoiceBargeInMs, orchMs);
  }

  getMetrics(): VoiceStreamMetrics {
    return {
      mode: this.mode,
      vadActive: this.vadActive,
      lastRmsLevel: this.lastRmsLevel,
      ignoredAmbientCount: this.ignoredAmbientCount,
      bargeInCount: this.bargeInCount,
      speculativePrepCount: this.speculativePrepCount,
      lastSpeculativePrep: this.lastSpeculativePrep ? { ...this.lastSpeculativePrep } : null,
      lastTranscript: this.lastTranscript,
      lastVoiceBargeInMs: this.getLastVoiceBargeInMs(),
    };
  }

  async ingestAudioChunk(chunk: AudioChunkInput): Promise<VoiceChunkOutcome> {
    const rms = Number.isFinite(chunk.rmsLevel) ? (chunk.rmsLevel as number) : 0;
    const isFinal = Boolean(chunk.isFinal);
    const partialText = chunk.transcriptPartial?.trim() ?? "";

    this.lastRmsLevel = rms;
    this.vadActive = !isFinal && (rms >= this.vadThreshold || partialText.length > 0);

    // Partial voice stream handling (non-final): listening feedback + speculative pre-action only
    if (!isFinal) {
      if (!partialText) {
        if (this.vadActive) {
          this.orchestrator.setListening();
          return { action: "listening" };
        }
        return { action: "none" };
      }

      this.lastTranscript = partialText;
      this.orchestrator.setListening(partialText);

      const detected = detectSpeculativeTarget(partialText);
      if (detected && detected.target !== this.activeUtteranceSpeculativeTarget) {
        this.activeUtteranceSpeculativeTarget = detected.target;
        const hint: SpeculativePrepHint = {
          target: detected.target,
          kind: detected.kind,
          partialTranscript: partialText,
          detectedAtMs: Date.now(),
          prewarmedFocus: Boolean(this.onSpeculativePrep),
        };
        this.lastSpeculativePrep = hint;
        this.speculativePrepCount += 1;

        if (this.onSpeculativePrep) {
          try {
            await this.onSpeculativePrep(hint);
          } catch {
            // Speculative pre-warm must never disrupt voice ingestion
          }
        }

        return {
          action: "speculative_prep",
          transcript: partialText,
          speculativePrep: hint,
        };
      }

      return {
        action: "listening",
        transcript: partialText,
      };
    }

    // Finalized utterance
    this.activeUtteranceSpeculativeTarget = null;
    this.vadActive = false;

    if (!partialText) {
      if (this.orchestrator.getActiveTurnId() === null && this.orchestrator.getState() === "listening") {
        this.orchestrator.setIdle("Idle");
      }
      return { action: "none" };
    }

    this.lastTranscript = partialText;
    const snapshot = this.orchestrator.getLatestSnapshot() ?? makeFallbackSnapshot();
    const reflex = await this.decisionRouter.reflex({
      instruction: partialText,
      snapshot,
      sessionId: "voice-stream",
    });

    const hasActiveTurn = this.orchestrator.getActiveTurnId() !== null;
    const now = Date.now();
    const lastAbortMs = this.getLastVoiceBargeInMs();
    const recentlyAborted =
      lastAbortMs !== null && now - lastAbortMs <= VoiceStreamEngine.RECENT_ABORT_WINDOW_MS;

    // Barge-in steering: always strip interrupt openers when userInterrupted >= threshold
    if (reflex.userInterrupted >= this.bargeInThreshold) {
      const pivotedClause = extractPivotedInstruction(partialText);

      if (hasActiveTurn || recentlyAborted) {
        this.bargeInCount += 1;
        let abortedTurnId: number | null;
        if (hasActiveTurn) {
          this.lastVoiceBargeInMs = now;
          abortedTurnId = this.orchestrator.abortCurrentTurn("barge_in");
        } else {
          abortedTurnId = this.orchestrator.getLastAbortedTurnId();
        }

        if (pivotedClause) {
          const turnPromise = this.orchestrator.submitInstruction({
            text: pivotedClause,
            source: "voice",
            fromBargeInPivot: true,
          });
          void turnPromise.catch(() => {});

          return {
            action: "barge_in_pivot",
            transcript: partialText,
            cleanedInstruction: pivotedClause,
            addressedToAgent: reflex.addressedToAgent,
            userInterrupted: reflex.userInterrupted,
            abortedTurnId,
            turnPromise,
          };
        }

        if (!hasActiveTurn && this.orchestrator.getActiveTurnId() === null) {
          this.orchestrator.setIdle("Idle");
        }

        return {
          action: "barge_in_abort",
          transcript: partialText,
          addressedToAgent: reflex.addressedToAgent,
          userInterrupted: reflex.userInterrupted,
          abortedTurnId,
        };
      }

      if (pivotedClause) {
        const turnPromise = this.orchestrator.submitInstruction({
          text: pivotedClause,
          source: "voice",
          fromBargeInPivot: true,
        });
        void turnPromise.catch(() => {});

        return {
          action: "submitted",
          transcript: partialText,
          cleanedInstruction: pivotedClause,
          addressedToAgent: reflex.addressedToAgent,
          userInterrupted: reflex.userInterrupted,
          turnPromise,
        };
      }

      if (this.orchestrator.getActiveTurnId() === null) {
        this.orchestrator.setIdle("Idle");
      }

      return {
        action: "barge_in_abort",
        transcript: partialText,
        addressedToAgent: reflex.addressedToAgent,
        userInterrupted: reflex.userInterrupted,
        abortedTurnId: null,
      };
    }

    // Hands-free ambient speech rejection
    if (this.mode === "hands_free" && reflex.addressedToAgent < this.ambientRejectThreshold) {
      this.ignoredAmbientCount += 1;
      if (this.orchestrator.getActiveTurnId() === null) {
        this.orchestrator.setIdle("Ignored ambient speech");
      }
      return {
        action: "ignored_ambient",
        transcript: partialText,
        addressedToAgent: reflex.addressedToAgent,
        userInterrupted: reflex.userInterrupted,
      };
    }

    const cleanedInstruction = stripWakeWordPrefix(partialText);
    const turnPromise = this.orchestrator.submitInstruction({
      text: cleanedInstruction,
      source: "voice",
    });
    void turnPromise.catch(() => {});

    return {
      action: "submitted",
      transcript: partialText,
      cleanedInstruction,
      addressedToAgent: reflex.addressedToAgent,
      userInterrupted: reflex.userInterrupted,
      turnPromise,
    };
  }
}
