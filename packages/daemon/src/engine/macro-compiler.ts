import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ActionSchema,
  CompiledMacroSchema,
  type AgentAction,
  type CompiledMacro,
} from "@openskydive/protocol";

export interface RecordedTrajectory {
  instruction: string;
  normalizedInstruction: string;
  appBundleId?: string;
  steps: AgentAction[];
  totalLatencyMs: number;
  timestampMs: number;
}

export interface RecordTrajectoryInput {
  instruction: string;
  appBundleId?: string;
  steps: AgentAction[];
  totalLatencyMs: number;
  timestampMs?: number;
}

export interface RecordTrajectoryResult {
  recorded: boolean;
  trajectory: RecordedTrajectory | null;
  executionCount: number;
  autoCompiled: boolean;
  macro: CompiledMacro | null;
}

export interface CompileMacroInput {
  name?: string;
  triggerPhrases: string[];
  steps: AgentAction[];
  appBundleId?: string;
}

export interface MacroMatchResult {
  macro: CompiledMacro;
  score: number;
  latencyMs: number;
}

export interface MacroCompilerOptions {
  autoCompileThreshold?: number;
  similarityThreshold?: number;
  persistPath?: string;
  maxTrajectoryHistory?: number;
}

interface PersistedMacroStore {
  version: 1;
  totalHits: number;
  macros: CompiledMacro[];
}

export function normalizeMacroInstruction(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeMacroTokenSimilarity(a: string, b: string): number {
  const na = normalizeMacroInstruction(a);
  const nb = normalizeMacroInstruction(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1.0;

  const tokensA = new Set(na.split(" "));
  const tokensB = new Set(nb.split(" "));
  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      intersection++;
    }
  }
  const union = new Set([...tokensA, ...tokensB]).size;
  return union > 0 ? intersection / union : 0;
}

function stripTrailingDone(steps: AgentAction[]): AgentAction[] {
  const cleaned = [...steps];
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === "done") {
    cleaned.pop();
  }
  return cleaned.filter((step) => step.type !== "done");
}

function cloneAction(action: AgentAction): AgentAction {
  return JSON.parse(JSON.stringify(action)) as AgentAction;
}

export class MacroCompiler {
  private readonly autoCompileThreshold: number;
  private readonly similarityThreshold: number;
  private readonly persistPath?: string;
  private readonly maxTrajectoryHistory: number;

  private readonly macros = new Map<string, CompiledMacro>();
  private readonly trajectories: RecordedTrajectory[] = [];
  private readonly patternCounts = new Map<string, number>();
  private lastTrajectory: RecordedTrajectory | null = null;
  private totalHits = 0;

  constructor(options: MacroCompilerOptions = {}) {
    this.autoCompileThreshold = Math.max(1, options.autoCompileThreshold ?? 2);
    this.similarityThreshold = Math.max(0.5, Math.min(1, options.similarityThreshold ?? 0.85));
    this.persistPath = options.persistPath;
    this.maxTrajectoryHistory = Math.max(10, options.maxTrajectoryHistory ?? 100);

    if (this.persistPath) {
      this.loadFromDisk();
    }
  }

  private patternKey(normalizedInstruction: string, appBundleId?: string): string {
    return `${normalizedInstruction}::${(appBundleId ?? "").trim().toLowerCase()}`;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = readFileSync(this.persistPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PersistedMacroStore> & { macros?: unknown[] };
      const rawMacros = Array.isArray(parsed.macros) ? parsed.macros : [];
      let loadedHits = 0;
      for (const item of rawMacros) {
        const res = CompiledMacroSchema.safeParse(item);
        if (res.success) {
          this.macros.set(res.data.id, res.data);
          loadedHits += res.data.hitCount;
        }
      }
      this.totalHits =
        typeof parsed.totalHits === "number" && Number.isFinite(parsed.totalHits)
          ? Math.max(parsed.totalHits, loadedHits)
          : loadedHits;
    } catch {
      // Ignore corrupt or unreadable store files and start clean in memory
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      const payload: PersistedMacroStore = {
        version: 1,
        totalHits: this.totalHits,
        macros: this.listMacros(),
      };
      writeFileSync(this.persistPath, JSON.stringify(payload, null, 2), "utf-8");
    } catch {
      // Persistence errors must not break in-memory macro execution
    }
  }

  recordTrajectory(input: RecordTrajectoryInput): RecordTrajectoryResult {
    const normalizedInstruction = normalizeMacroInstruction(input.instruction);
    const executableSteps = stripTrailingDone(input.steps).map(cloneAction);

    if (!normalizedInstruction || executableSteps.length === 0) {
      return {
        recorded: false,
        trajectory: null,
        executionCount: 0,
        autoCompiled: false,
        macro: null,
      };
    }

    const trajectory: RecordedTrajectory = {
      instruction: input.instruction.trim(),
      normalizedInstruction,
      appBundleId: input.appBundleId,
      steps: executableSteps,
      totalLatencyMs: Math.max(0, Math.round(input.totalLatencyMs)),
      timestampMs: input.timestampMs ?? Date.now(),
    };

    this.lastTrajectory = trajectory;
    this.trajectories.push(trajectory);
    if (this.trajectories.length > this.maxTrajectoryHistory) {
      this.trajectories.splice(0, this.trajectories.length - this.maxTrajectoryHistory);
    }

    const key = this.patternKey(normalizedInstruction, input.appBundleId);
    const executionCount = (this.patternCounts.get(key) ?? 0) + 1;
    this.patternCounts.set(key, executionCount);

    let autoCompiled = false;
    let compiledMacro: CompiledMacro | null = null;

    if (executionCount >= this.autoCompileThreshold) {
      const existing = this.match(trajectory.instruction, trajectory.appBundleId);
      const exactAppExists =
        existing &&
        (existing.macro.appBundleId ?? "").toLowerCase() ===
          (trajectory.appBundleId ?? "").toLowerCase();

      if (!exactAppExists) {
        compiledMacro = this.compileMacro({
          name: trajectory.instruction.slice(0, 64),
          triggerPhrases: [trajectory.instruction],
          steps: trajectory.steps,
          appBundleId: trajectory.appBundleId,
        });
        autoCompiled = true;
      } else {
        compiledMacro = existing.macro;
      }
    }

    return {
      recorded: true,
      trajectory,
      executionCount,
      autoCompiled,
      macro: compiledMacro,
    };
  }

  compileMacro(input: CompileMacroInput): CompiledMacro {
    const triggerPhrases: string[] = [];
    const seen = new Set<string>();
    for (const phrase of input.triggerPhrases) {
      const trimmed = phrase.trim();
      const norm = normalizeMacroInstruction(trimmed);
      if (trimmed && norm && !seen.has(norm)) {
        seen.add(norm);
        triggerPhrases.push(trimmed);
      }
    }

    if (triggerPhrases.length === 0) {
      throw new Error("Macro requires at least one non-empty trigger phrase");
    }

    const validSteps: AgentAction[] = [];
    for (const rawStep of stripTrailingDone(input.steps)) {
      const parsed = ActionSchema.parse(rawStep);
      validSteps.push(cloneAction(parsed));
    }

    if (validSteps.length === 0) {
      throw new Error("Macro requires at least one executable step");
    }

    const macro = CompiledMacroSchema.parse({
      id: `macro-${randomUUID().slice(0, 8)}`,
      name: (input.name?.trim() || triggerPhrases[0]).slice(0, 80),
      triggerPhrases,
      appBundleId: input.appBundleId?.trim() || undefined,
      steps: validSteps,
      hitCount: 0,
      avgLatencyMs: 0,
      createdAtMs: Date.now(),
    });

    this.macros.set(macro.id, macro);
    this.saveToDisk();
    return { ...macro, triggerPhrases: [...macro.triggerPhrases], steps: macro.steps.map(cloneAction) };
  }

  compileFromLastTrajectory(name?: string): CompiledMacro | null {
    if (!this.lastTrajectory) {
      return null;
    }

    return this.compileMacro({
      name: name?.trim() || this.lastTrajectory.instruction.slice(0, 64),
      triggerPhrases: [this.lastTrajectory.instruction],
      steps: this.lastTrajectory.steps,
      appBundleId: this.lastTrajectory.appBundleId,
    });
  }

  match(instruction: string, appBundleId?: string): MacroMatchResult | null {
    const start = performance.now();
    const normalizedQuery = normalizeMacroInstruction(instruction);
    if (!normalizedQuery || this.macros.size === 0) {
      return null;
    }

    const queryBundle = appBundleId?.trim().toLowerCase();
    let best: { macro: CompiledMacro; score: number; appPriority: number } | null = null;

    for (const macro of this.macros.values()) {
      let topScore = 0;
      for (const phrase of macro.triggerPhrases) {
        const score = computeMacroTokenSimilarity(normalizedQuery, phrase);
        if (score > topScore) {
          topScore = score;
          if (topScore === 1.0) break;
        }
      }

      if (topScore < this.similarityThreshold) {
        continue;
      }

      const macroBundle = macro.appBundleId?.trim().toLowerCase();
      let appPriority = 1;
      if (queryBundle && macroBundle) {
        if (queryBundle !== macroBundle) {
          continue;
        }
        appPriority = 2;
      } else if (!queryBundle && macroBundle) {
        appPriority = 1;
      }

      if (
        !best ||
        appPriority > best.appPriority ||
        (appPriority === best.appPriority && topScore > best.score) ||
        (appPriority === best.appPriority &&
          topScore === best.score &&
          macro.hitCount > best.macro.hitCount)
      ) {
        best = { macro, score: topScore, appPriority };
      }
    }

    if (!best) {
      return null;
    }

    return {
      macro: {
        ...best.macro,
        triggerPhrases: [...best.macro.triggerPhrases],
        steps: best.macro.steps.map(cloneAction),
      },
      score: Number(best.score.toFixed(4)),
      latencyMs: Number(Math.max(0.01, performance.now() - start).toFixed(3)),
    };
  }

  recordHit(macroId: string, latencyMs: number): CompiledMacro | null {
    const macro = this.macros.get(macroId);
    if (!macro) return null;

    const safeLatency = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
    const prevCount = macro.hitCount;
    const nextCount = prevCount + 1;
    macro.avgLatencyMs = Number(
      (((macro.avgLatencyMs * prevCount) + safeLatency) / nextCount).toFixed(2),
    );
    macro.hitCount = nextCount;
    this.totalHits += 1;

    this.saveToDisk();
    return { ...macro, triggerPhrases: [...macro.triggerPhrases], steps: macro.steps.map(cloneAction) };
  }

  listMacros(): CompiledMacro[] {
    return [...this.macros.values()]
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .map((m) => ({
        ...m,
        triggerPhrases: [...m.triggerPhrases],
        steps: m.steps.map(cloneAction),
      }));
  }

  deleteMacro(id: string): boolean {
    const deleted = this.macros.delete(id);
    if (deleted) {
      this.saveToDisk();
    }
    return deleted;
  }

  getLastTrajectory(): RecordedTrajectory | null {
    if (!this.lastTrajectory) return null;
    return {
      ...this.lastTrajectory,
      steps: this.lastTrajectory.steps.map(cloneAction),
    };
  }

  getTrajectoryHistory(limit?: number): RecordedTrajectory[] {
    const slice =
      limit !== undefined && limit > 0 ? this.trajectories.slice(-limit) : this.trajectories;
    return slice.map((t) => ({ ...t, steps: t.steps.map(cloneAction) }));
  }

  getTotalHits(): number {
    return this.totalHits;
  }
}
