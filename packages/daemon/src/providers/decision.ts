import {
  DecisionAnswerSchema,
  ReflexResultSchema,
  type AXNode,
  type AgentAction,
  type DecisionAnswer,
  type DecisionQuestion,
  type ReflexResult,
  type ScreenSnapshot,
} from "@openskydive/protocol";
import type { ConfigManager } from "../config.js";
import type { LocalEscalationController } from "../engine/local-escalation.js";
import { evaluateActionSafety } from "../engine/safety.js";
import { matchBestAxNode } from "../engine/tier0.js";

export type FetchLike = typeof fetch;

export interface DecisionContext {
  instruction?: string;
  snapshot?: ScreenSnapshot;
  transcript?: string;
  history?: string[];
  sessionId?: string;
  signal?: AbortSignal;
}

export interface ReflexInput {
  instruction: string;
  snapshot: ScreenSnapshot;
  previousAction?: AgentAction;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface DecisionProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer>;
  reflex(input: ReflexInput): Promise<ReflexResult>;
}

const DEFAULT_USER_AGENT = "openskydive/0.1";

function buildContextSummary(context: DecisionContext): string {
  const parts: string[] = [];
  if (context.instruction) parts.push(`Instruction: ${context.instruction}`);
  if (context.transcript) parts.push(`Transcript: ${context.transcript}`);
  if (context.snapshot) {
    const s = context.snapshot;
    parts.push(
      `Active App: ${s.activeAppName} (${s.activeAppBundleId}) | Window: ${s.activeWindowTitle}` +
        (s.activeUrl ? ` | URL: ${s.activeUrl}` : "") +
        ` | Settled: ${s.settled}`,
    );
    if (s.axNodes.length > 0) {
      const nodeSummary = s.axNodes
        .slice(0, 40)
        .map(
          (n) =>
            `[${n.id}] role=${n.role} title=${JSON.stringify(n.title)}` +
            (n.value ? ` value=${JSON.stringify(n.value)}` : "") +
            ` bounds=(${n.bounds.x},${n.bounds.y},${n.bounds.width}x${n.bounds.height})`,
        )
        .join("\n");
      parts.push(`AX Nodes:\n${nodeSummary}`);
    }
  }
  if (context.history && context.history.length > 0) {
    parts.push(`Recent history:\n${context.history.slice(-6).join("\n")}`);
  }
  return parts.join("\n\n");
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function parseSystemOneAnswer(
  question: DecisionQuestion,
  raw: Record<string, unknown>,
): DecisionAnswer {
  if (question.type === "noul") {
    const prob =
      typeof raw.noul === "number"
        ? raw.noul
        : typeof raw.probability === "number"
          ? raw.probability
          : typeof raw.value === "number"
            ? raw.value
            : 0.5;
    const clamped = clamp01(prob);
    return DecisionAnswerSchema.parse({
      type: "noul",
      noul: clamped,
      confidence: clamp01(typeof raw.confidence === "number" ? raw.confidence : Math.abs(clamped - 0.5) * 2),
    });
  }

  if (question.type === "choice") {
    const choice =
      typeof raw.choice === "string"
        ? raw.choice
        : typeof raw.value === "string"
          ? raw.value
          : question.choices[0];
    const probabilities =
      raw.probabilities && typeof raw.probabilities === "object"
        ? (raw.probabilities as Record<string, number>)
        : undefined;
    const conf =
      typeof raw.confidence === "number"
        ? raw.confidence
        : probabilities && typeof probabilities[choice] === "number"
          ? probabilities[choice]
          : 0.7;
    return DecisionAnswerSchema.parse({
      type: "choice",
      choice,
      probabilities,
      confidence: clamp01(conf),
    });
  }

  if (question.type === "score") {
    const score =
      typeof raw.score === "number"
        ? raw.score
        : typeof raw.value === "number"
          ? raw.value
          : (question.min + question.max) / 2;
    return DecisionAnswerSchema.parse({
      type: "score",
      score,
      confidence: clamp01(typeof raw.confidence === "number" ? raw.confidence : 0.75),
    });
  }

  // box
  const rawBox = (raw.box ?? raw.value) as Record<string, unknown> | undefined;
  const box =
    rawBox &&
    typeof rawBox.top === "number" &&
    typeof rawBox.bottom === "number" &&
    typeof rawBox.left === "number" &&
    typeof rawBox.right === "number"
      ? {
          top: rawBox.top,
          bottom: rawBox.bottom,
          left: rawBox.left,
          right: rawBox.right,
        }
      : undefined;

  return DecisionAnswerSchema.parse({
    type: "box",
    box,
    confidence: clamp01(typeof raw.confidence === "number" ? raw.confidence : box ? 0.8 : 0.1),
  });
}

export interface TypeSafeDecisionOptions {
  apiKey?: string;
  endpoint?: string;
  model?: string;
  useOpenCodeGo?: boolean;
  fetchFn?: FetchLike;
}

const OPENCODE_GO_SYSTEMONE_ENDPOINT = "https://opencode.ai/inference/go/systemone/v1/systemone";
const OPENCODE_CONSOLE_SYSTEMONE_ENDPOINT = "https://opencode.ai/inference/systemone/v1/systemone";

export class TypeSafeDecisionProvider implements DecisionProvider {
  readonly name: string;
  readonly model: string;
  private readonly getApiKey: () => string | undefined;
  private readonly endpoint: string;
  private readonly hasCustomEndpoint: boolean;
  private activeEndpoint: string;
  private readonly useOpenCodeGo: boolean;
  private readonly fetchFn: FetchLike;

  constructor(options: TypeSafeDecisionOptions | { getApiKey: () => string | undefined; endpoint?: string; model?: string; useOpenCodeGo?: boolean; fetchFn?: FetchLike }) {
    this.useOpenCodeGo = options.useOpenCodeGo ?? false;
    this.model = options.model ?? "jev-1.14";
    this.name = this.useOpenCodeGo ? "opencode-go-jev" : "typesafe-jev";
    this.hasCustomEndpoint = Boolean(options.endpoint);
    this.endpoint =
      options.endpoint ??
      (this.useOpenCodeGo
        ? OPENCODE_GO_SYSTEMONE_ENDPOINT
        : "https://api.typesafe.ai/v1/systemone");
    this.activeEndpoint = this.endpoint;
    this.fetchFn = options.fetchFn ?? fetch;
    this.getApiKey =
      "getApiKey" in options ? options.getApiKey : () => options.apiKey;
  }

  isConfigured(): boolean {
    const apiKey = this.getApiKey();
    if (!apiKey) return false;
    // OpenRouter keys (`sk-or-...`) do not authenticate against OpenCode's System-1 endpoint.
    if (this.useOpenCodeGo && !this.hasCustomEndpoint && apiKey.trim().startsWith("sk-or-")) {
      return false;
    }
    return true;
  }

  private async callSystemOne(
    questions: Array<Record<string, unknown>>,
    context: DecisionContext,
  ): Promise<Array<Record<string, unknown>>> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(`${this.name} API key is not configured`);
    }

    const hasImage = Boolean(context.snapshot?.imageBase64);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };

    if (hasImage) {
      headers["TypeSafe-Danger-Zone-Images"] = "true";
    }
    if (this.useOpenCodeGo) {
      headers["x-opencode-session"] = context.sessionId ?? "openskydive-session";
    }

    const inputParts: Array<Record<string, unknown>> = [
      { type: "text", text: buildContextSummary(context) },
    ];
    if (hasImage && context.snapshot?.imageBase64) {
      inputParts.push({
        type: "image",
        mime_type: context.snapshot.imageMimeType ?? "image/jpeg",
        data: context.snapshot.imageBase64,
      });
    }

    if (context.signal?.aborted) {
      throw new Error(`${this.name} request aborted`);
    }

    const body = {
      model: this.model,
      input: inputParts,
      questions,
    };

    let response = await this.fetchFn(this.activeEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: context.signal,
    });

    if (
      !response.ok &&
      this.useOpenCodeGo &&
      !this.hasCustomEndpoint &&
      this.activeEndpoint === OPENCODE_GO_SYSTEMONE_ENDPOINT &&
      (response.status === 401 ||
        response.status === 402 ||
        response.status === 403 ||
        response.status === 404)
    ) {
      const consoleResp = await this.fetchFn(OPENCODE_CONSOLE_SYSTEMONE_ENDPOINT, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: context.signal,
      });
      if (consoleResp.ok) {
        this.activeEndpoint = OPENCODE_CONSOLE_SYSTEMONE_ENDPOINT;
      }
      response = consoleResp;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }

    const json = (await response.json()) as Record<string, unknown>;
    if (Array.isArray(json.answers)) {
      return json.answers as Array<Record<string, unknown>>;
    }
    if (Array.isArray(json.results)) {
      return json.results as Array<Record<string, unknown>>;
    }
    if (Array.isArray(json.outputs)) {
      return json.outputs as Array<Record<string, unknown>>;
    }
    return [json];
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    // Automatically pair `box` questions with a `noul` existence check so absent UI elements aren't hallucinated
    if (question.type === "box") {
      const pairedQuestions: Array<Record<string, unknown>> = [
        {
          id: "box_exists",
          type: "noul",
          instructions: `Does the requested target exist visibly on screen? Target: ${question.instructions}`,
        },
        {
          id: "box_coords",
          type: "box",
          instructions: question.instructions,
        },
      ];

      const answers = await this.callSystemOne(pairedQuestions, context);
      const existsRaw = answers[0] ?? {};
      const boxRaw = answers[1] ?? answers[0] ?? {};

      const existsAnswer = parseSystemOneAnswer(
        { type: "noul", instructions: question.instructions },
        existsRaw,
      );
      const existsProb = existsAnswer.noul ?? 0;

      if (existsProb < 0.5) {
        return DecisionAnswerSchema.parse({
          type: "box",
          box: undefined,
          confidence: clamp01(existsProb),
        });
      }

      const boxAnswer = parseSystemOneAnswer(question, boxRaw);
      return DecisionAnswerSchema.parse({
        ...boxAnswer,
        confidence: clamp01(Math.min(existsProb, boxAnswer.confidence)),
      });
    }

    const rawAnswers = await this.callSystemOne([question as unknown as Record<string, unknown>], context);
    return parseSystemOneAnswer(question, rawAnswers[0] ?? {});
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    const start = performance.now();
    const topNodes = input.snapshot.axNodes.slice(0, 12);
    const tierChoices = [
      "ax_direct_click",
      "keyboard_shortcut",
      "shell_or_applescript",
      "visual_ground_box",
      "system2_planner",
      "spoken_answer_only",
    ] as const;

    const questions: Array<Record<string, unknown>> = [
      { id: "addressedToAgent", type: "noul", instructions: "Is this instruction directed at the desktop agent?" },
      { id: "userInterrupted", type: "noul", instructions: "Is the user attempting to stop or interrupt the agent?" },
      { id: "uiSettled", type: "noul", instructions: "Has the active UI finished rendering and settled?" },
      { id: "stepSucceeded", type: "noul", instructions: "Has the previous step already completed the goal?" },
      {
        id: "needsConfirmation",
        type: "noul",
        instructions: "Does executing this instruction involve an irreversible, financial, external communication, or destructive action?",
      },
      {
        id: "recommendedTier",
        type: "choice",
        instructions: "Which execution tier best handles this instruction?",
        choices: [...tierChoices],
      },
    ];

    if (topNodes.length > 0) {
      questions.push({
        id: "selectedAxNodeId",
        type: "choice",
        instructions: "Which AX node ID best matches the primary target, or NONE?",
        choices: [...topNodes.map((n) => n.id), "NONE"],
      });
    }

    const answers = await this.callSystemOne(questions, {
      instruction: input.instruction,
      snapshot: input.snapshot,
      sessionId: input.sessionId,
      signal: input.signal,
    });

    const getNoul = (idx: number, fallback: number): number => {
      const a = answers[idx];
      if (!a) return fallback;
      const parsed = parseSystemOneAnswer({ type: "noul", instructions: "" }, a);
      return parsed.noul ?? fallback;
    };

    const tierRaw = answers[5] ?? {};
    const tierAns = parseSystemOneAnswer(
      { type: "choice", instructions: "", choices: [...tierChoices] },
      tierRaw,
    );
    const recommendedTier = tierChoices.includes(tierAns.choice as (typeof tierChoices)[number])
      ? (tierAns.choice as ReflexResult["recommendedTier"])
      : "system2_planner";

    let selectedAxNodeId: string | undefined;
    let selectedAxConfidence: number | undefined;
    if (topNodes.length > 0 && answers[6]) {
      const axAns = parseSystemOneAnswer(
        { type: "choice", instructions: "", choices: [...topNodes.map((n) => n.id), "NONE"] },
        answers[6],
      );
      if (axAns.choice && axAns.choice !== "NONE") {
        selectedAxNodeId = axAns.choice;
        selectedAxConfidence = axAns.confidence;
      }
    }

    return ReflexResultSchema.parse({
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      addressedToAgent: getNoul(0, 0.95),
      userInterrupted: getNoul(1, 0.02),
      uiSettled: getNoul(2, input.snapshot.settled ? 0.95 : 0.4),
      stepSucceeded: getNoul(3, 0.1),
      needsConfirmation: getNoul(4, 0.1),
      recommendedTier,
      selectedAxNodeId,
      selectedAxConfidence,
    });
  }
}

export class GeminiDecisionProvider implements DecisionProvider {
  readonly name: string;
  readonly model = "gemini-decision-1";
  private readonly getApiKey: () => string | undefined;
  private readonly useOpenCodeGo: boolean;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getApiKey: () => string | undefined;
    useOpenCodeGo?: boolean;
    fetchFn?: FetchLike;
  }) {
    this.getApiKey = options.getApiKey;
    this.useOpenCodeGo = options.useOpenCodeGo ?? false;
    this.name = this.useOpenCodeGo ? "opencode-go-gemini-decision" : "gemini-decision-1";
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey());
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);

    if (this.useOpenCodeGo) {
      const delegate = new TypeSafeDecisionProvider({
        getApiKey: this.getApiKey,
        endpoint: "https://opencode.ai/inference/go/systemone/v1/systemone",
        model: this.model,
        useOpenCodeGo: true,
        fetchFn: this.fetchFn,
      });
      return delegate.ask(question, context);
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const parts: Array<Record<string, unknown>> = [
      {
        text:
          `Answer the structured decision question in strict JSON only.\n` +
          `Question: ${JSON.stringify(question)}\n\nContext:\n${buildContextSummary(context)}`,
      },
    ];
    if (context.snapshot?.imageBase64) {
      parts.push({
        inlineData: {
          mimeType: context.snapshot.imageMimeType ?? "image/jpeg",
          data: context.snapshot.imageBase64,
        },
      });
    }

    if (context.signal?.aborted) {
      throw new Error(`${this.name} request aborted`);
    }

    const response = await this.fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": DEFAULT_USER_AGENT },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { temperature: 0, responseMimeType: "application/json" },
      }),
      signal: context.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    return parseSystemOneAnswer(question, parsed);
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    if (this.useOpenCodeGo) {
      const delegate = new TypeSafeDecisionProvider({
        getApiKey: this.getApiKey,
        endpoint: "https://opencode.ai/inference/go/systemone/v1/systemone",
        model: this.model,
        useOpenCodeGo: true,
        fetchFn: this.fetchFn,
      });
      const result = await delegate.reflex(input);
      return { ...result, provider: this.name };
    }

    const start = performance.now();
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);

    if (input.signal?.aborted) {
      throw new Error(`${this.name} request aborted`);
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await this.fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": DEFAULT_USER_AGENT },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                text:
                  `Return a JSON object matching ReflexResult fields: addressedToAgent, userInterrupted, uiSettled, stepSucceeded, needsConfirmation, recommendedTier, selectedAxNodeId, selectedAxConfidence.\n` +
                  buildContextSummary({ instruction: input.instruction, snapshot: input.snapshot }),
              },
            ],
          },
        ],
        generationConfig: { temperature: 0, responseMimeType: "application/json" },
      }),
      signal: input.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = JSON.parse(data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}") as Record<
      string,
      unknown
    >;

    return ReflexResultSchema.parse({
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      addressedToAgent: clamp01(Number(raw.addressedToAgent ?? 0.95)),
      userInterrupted: clamp01(Number(raw.userInterrupted ?? 0.02)),
      uiSettled: clamp01(Number(raw.uiSettled ?? (input.snapshot.settled ? 0.95 : 0.4))),
      stepSucceeded: clamp01(Number(raw.stepSucceeded ?? 0.1)),
      needsConfirmation: clamp01(Number(raw.needsConfirmation ?? 0.1)),
      recommendedTier:
        typeof raw.recommendedTier === "string" ? raw.recommendedTier : "system2_planner",
      selectedAxNodeId:
        typeof raw.selectedAxNodeId === "string" ? raw.selectedAxNodeId : undefined,
      selectedAxConfidence:
        typeof raw.selectedAxConfidence === "number"
          ? clamp01(raw.selectedAxConfidence)
          : undefined,
    });
  }
}

export class OpenAIDecisionProvider implements DecisionProvider {
  readonly name: string;
  readonly model = "gpt-6-luna-decision";
  private readonly getApiKey: () => string | undefined;
  private readonly useOpenCodeGo: boolean;
  private readonly endpoint: string;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getApiKey: () => string | undefined;
    useOpenCodeGo?: boolean;
    endpoint?: string;
    fetchFn?: FetchLike;
  }) {
    this.getApiKey = options.getApiKey;
    this.useOpenCodeGo = options.useOpenCodeGo ?? false;
    this.name = this.useOpenCodeGo ? "opencode-go-openai-decision" : "openai-gpt-6-luna-decision";
    this.endpoint =
      options.endpoint ??
      (this.useOpenCodeGo
        ? "https://opencode.ai/inference/go/openai/v1/decisions"
        : "https://api.openai.com/v1/decisions");
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey());
  }

  private async postDecisions(
    body: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);
    if (signal?.aborted) throw new Error(`${this.name} request aborted`);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };
    if (this.useOpenCodeGo) {
      headers["x-opencode-session"] = sessionId ?? "openskydive-session";
    }

    const response = await this.fetchFn(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: this.model, store: false, ...body }),
      signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    return (await response.json()) as Record<string, unknown>;
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    const json = await this.postDecisions(
      {
        context: buildContextSummary(context),
        image_base64: context.snapshot?.imageBase64,
        question,
      },
      context.sessionId,
      context.signal,
    );
    const raw = (json.answer ?? json.result ?? json) as Record<string, unknown>;
    return parseSystemOneAnswer(question, raw);
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    const start = performance.now();
    const json = await this.postDecisions(
      {
        mode: "reflex",
        context: buildContextSummary({ instruction: input.instruction, snapshot: input.snapshot }),
        image_base64: input.snapshot.imageBase64,
      },
      input.sessionId,
      input.signal,
    );
    const raw = (json.reflex ?? json.result ?? json) as Record<string, unknown>;
    return ReflexResultSchema.parse({
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      addressedToAgent: clamp01(Number(raw.addressedToAgent ?? 0.95)),
      userInterrupted: clamp01(Number(raw.userInterrupted ?? 0.02)),
      uiSettled: clamp01(Number(raw.uiSettled ?? (input.snapshot.settled ? 0.95 : 0.4))),
      stepSucceeded: clamp01(Number(raw.stepSucceeded ?? 0.1)),
      needsConfirmation: clamp01(Number(raw.needsConfirmation ?? 0.1)),
      recommendedTier:
        typeof raw.recommendedTier === "string" ? raw.recommendedTier : "system2_planner",
      selectedAxNodeId:
        typeof raw.selectedAxNodeId === "string" ? raw.selectedAxNodeId : undefined,
      selectedAxConfidence:
        typeof raw.selectedAxConfidence === "number"
          ? clamp01(raw.selectedAxConfidence)
          : undefined,
    });
  }
}

export class LocalMlxHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "LocalMlxHttpError";
    this.status = status;
  }
}

export class LocalMlxDecisionProvider implements DecisionProvider {
  readonly name = "local-mlx";
  readonly model: string;
  private readonly getBaseUrl: () => string | undefined;
  private readonly isEnabled: () => boolean;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getBaseUrl: () => string | undefined;
    isEnabled?: () => boolean;
    model?: string;
    fetchFn?: FetchLike;
  }) {
    this.getBaseUrl = options.getBaseUrl;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.model = options.model ?? "qwen3-vl-2b-8bit-scorer";
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return this.isEnabled() && Boolean(this.getBaseUrl());
  }

  private async callLocalSystemOne(
    questions: Array<Record<string, unknown>>,
    context: DecisionContext,
  ): Promise<Array<Record<string, unknown>>> {
    const base = this.getBaseUrl()?.replace(/\/+$/, "");
    if (!base) throw new Error("LOCAL_MLX_URL is not configured");
    if (context.signal?.aborted) throw new Error("local-mlx request aborted");

    const state: Record<string, unknown> = {
      instruction: context.instruction,
      transcript: context.transcript,
      summary: buildContextSummary(context),
      activeAppBundleId: context.snapshot?.activeAppBundleId,
      activeAppName: context.snapshot?.activeAppName,
      activeWindowTitle: context.snapshot?.activeWindowTitle,
      activeUrl: context.snapshot?.activeUrl,
      settled: context.snapshot?.settled,
      axNodes: context.snapshot?.axNodes.slice(0, 40) ?? [],
    };

    const assets: Array<Record<string, unknown>> = [];
    if (context.snapshot?.imageBase64) {
      assets.push({
        type: "image",
        mime_type: context.snapshot.imageMimeType ?? "image/jpeg",
        data: context.snapshot.imageBase64,
      });
    }

    const response = await this.fetchFn(`${base}/v1/systemone`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify({
        model: this.model,
        state,
        questions,
        assets,
      }),
      signal: context.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new LocalMlxHttpError(
        response.status,
        `local-mlx HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`,
      );
    }

    const json = (await response.json()) as Record<string, unknown>;
    if (Array.isArray(json.answers)) {
      return json.answers as Array<Record<string, unknown>>;
    }
    if (Array.isArray(json.results)) {
      return json.results as Array<Record<string, unknown>>;
    }
    if (Array.isArray(json.outputs)) {
      return json.outputs as Array<Record<string, unknown>>;
    }
    return [json];
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    const answers = await this.callLocalSystemOne(
      [question as unknown as Record<string, unknown>],
      context,
    );
    return parseSystemOneAnswer(question, answers[0] ?? {});
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    const start = performance.now();
    const topNodes = input.snapshot.axNodes.slice(0, 12);
    const tierChoices = [
      "ax_direct_click",
      "keyboard_shortcut",
      "shell_or_applescript",
      "visual_ground_box",
      "system2_planner",
      "spoken_answer_only",
    ] as const;

    const questions: Array<Record<string, unknown>> = [
      { id: "addressedToAgent", type: "noul", instructions: "Is this instruction directed at the desktop agent?" },
      { id: "userInterrupted", type: "noul", instructions: "Is the user attempting to stop or interrupt the agent?" },
      { id: "uiSettled", type: "noul", instructions: "Has the active UI finished rendering and settled?" },
      { id: "stepSucceeded", type: "noul", instructions: "Has the previous step already completed the goal?" },
      {
        id: "needsConfirmation",
        type: "noul",
        instructions:
          "Does executing this instruction involve an irreversible, financial, external communication, or destructive action?",
      },
      {
        id: "recommendedTier",
        type: "choice",
        instructions: "Which execution tier best handles this instruction?",
        choices: [...tierChoices],
      },
    ];

    if (topNodes.length > 0) {
      questions.push({
        id: "selectedAxNodeId",
        type: "choice",
        instructions: "Which AX node ID best matches the primary target, or NONE?",
        choices: [...topNodes.map((n) => n.id), "NONE"],
      });
    }

    const answers = await this.callLocalSystemOne(questions, {
      instruction: input.instruction,
      snapshot: input.snapshot,
      sessionId: input.sessionId,
      signal: input.signal,
    });

    const findAnswer = (id: string, fallbackIndex: number): Record<string, unknown> | undefined => {
      const byId = answers.find((a) => a && typeof a.id === "string" && a.id === id);
      return byId ?? answers[fallbackIndex];
    };

    const getNoul = (id: string, idx: number, fallback: number): number => {
      const a = findAnswer(id, idx);
      if (!a) return fallback;
      const parsed = parseSystemOneAnswer({ type: "noul", instructions: "" }, a);
      return parsed.noul ?? fallback;
    };

    const tierRaw = findAnswer("recommendedTier", 5) ?? {};
    const tierAns = parseSystemOneAnswer(
      { type: "choice", instructions: "", choices: [...tierChoices] },
      tierRaw,
    );
    const recommendedTier = tierChoices.includes(tierAns.choice as (typeof tierChoices)[number])
      ? (tierAns.choice as ReflexResult["recommendedTier"])
      : "system2_planner";

    let selectedAxNodeId: string | undefined;
    let selectedAxConfidence: number | undefined;
    const axRaw = topNodes.length > 0 ? findAnswer("selectedAxNodeId", 6) : undefined;
    if (topNodes.length > 0 && axRaw) {
      const axAns = parseSystemOneAnswer(
        { type: "choice", instructions: "", choices: [...topNodes.map((n) => n.id), "NONE"] },
        axRaw,
      );
      if (axAns.choice && axAns.choice !== "NONE") {
        selectedAxNodeId = axAns.choice;
        selectedAxConfidence = axAns.confidence;
      } else if (recommendedTier === "ax_direct_click" && typeof axRaw.confidence === "number") {
        selectedAxConfidence = clamp01(axRaw.confidence);
      }
    }

    let box: ReflexResult["box"];
    const boxRaw = answers.find(
      (a) =>
        a &&
        (a.type === "box" || a.id === "box" || a.id === "targetBox" || a.box !== undefined),
    );
    if (boxRaw) {
      const boxAns = parseSystemOneAnswer({ type: "box", instructions: "" }, boxRaw);
      if (boxAns.box) {
        box = {
          ...boxAns.box,
          confidence: boxAns.confidence,
        };
      }
    }

    return ReflexResultSchema.parse({
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      addressedToAgent: getNoul("addressedToAgent", 0, 0.95),
      userInterrupted: getNoul("userInterrupted", 1, 0.02),
      uiSettled: getNoul("uiSettled", 2, input.snapshot.settled ? 0.95 : 0.4),
      stepSucceeded: getNoul("stepSucceeded", 3, 0.1),
      needsConfirmation: getNoul("needsConfirmation", 4, 0.1),
      recommendedTier,
      recommendedTierConfidence: tierAns.confidence,
      selectedAxNodeId,
      selectedAxConfidence,
      box,
    });
  }
}

const WAKE_WORD_PATTERN =
  /\b(hey\s+skydive|ok\s+skydive|skydive|hey\s+agent|hey\s+assistant)\b/i;

const DIRECTED_COMMAND_PATTERN =
  /\b(click|double\s+click|tap|press|select|check|uncheck|toggle|open|launch|focus|switch\s+to|go\s+to|navigate\s+to|visit|browse|compose|draft|write\s+(?:an?\s+)?(?:email|mail|message|reply|note)|send\s+(?:an?\s+)?(?:email|mail|message|reply)|add\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)|create\s+(?:a\s+)?(?:task|todo|item|event|note|file)|delete|remove|trash|erase|type|enter|input|fill|scroll|drag|move|copy|paste|cut|undo|redo|save|refresh|reload|search\s+for|find|run\s+shell|execute|new\s+tab|close\s+tab|minimize|hide|quit|spotlight|canvas|mail|tasks|notes|safari|chrome|firefox|finder|terminal|slack|messages|calendar|reminders|vscode|cursor|settings|spotify|window|screen|tab|button|field|link|checkbox|menu|dialog|email|inbox|url|https?:\/\/)\b/i;

const AMBIENT_CONVERSATION_PATTERN =
  /^\s*(?:hey|hi|yo|excuse\s+me|dude|bro|guys|everyone)\s+(?!skydive\b|agent\b|assistant\b|computer\b)[a-z]+|\b(did\s+you\s+see|the\s+game|last\s+night|pass\s+(?:the|me\s+the)\s+\w+|what(?:'s|\s+is)\s+for\s+(?:lunch|dinner|breakfast)|want\s+(?:some\s+)?(?:coffee|lunch|dinner|food|water|tea)|how\s+was\s+(?:your|the)\s+(?:weekend|trip|flight|movie|game|commute|day)|nice\s+weather|are\s+you\s+hungry|let(?:'s|\s+us)\s+(?:grab|get)\s+(?:lunch|coffee|dinner|drinks)|can\s+you\s+pass|hand\s+me\s+the|be\s+right\s+back|see\s+you\s+(?:later|tomorrow)|good\s+morning\s+(?!skydive)|haha|lol)\b/i;

const USER_INTERRUPTED_PATTERN =
  /\b(stop(?:\s+that|\s+it)?|cancel(?:\s+that)?|abort|never\s*mind|pause|hands\s*off|hold\s+on|wait(?:\s+a\s+sec(?:ond)?)?|actually|instead|change\s+it\s+to|scratch\s+that|forget\s+(?:that|it))\b/i;

function classifyUserInterrupted(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0.02;
  if (
    AMBIENT_CONVERSATION_PATTERN.test(trimmed) &&
    !WAKE_WORD_PATTERN.test(trimmed) &&
    !DIRECTED_COMMAND_PATTERN.test(trimmed)
  ) {
    return 0.04;
  }
  return USER_INTERRUPTED_PATTERN.test(trimmed) ? 0.96 : 0.02;
}

function classifyAddressedToAgent(
  text: string,
  bestAxScore: number | undefined,
  userInterruptedScore: number,
): number {
  const trimmed = text.trim();
  if (trimmed.length < 2) return 0.15;
  if (WAKE_WORD_PATTERN.test(trimmed)) return 0.98;
  if (DIRECTED_COMMAND_PATTERN.test(trimmed)) return 0.96;
  if (AMBIENT_CONVERSATION_PATTERN.test(trimmed)) return 0.14;
  if (userInterruptedScore >= 0.9) return 0.94;
  if (bestAxScore !== undefined && bestAxScore >= 0.72) return 0.92;
  if (/^(?:what|who|where|when|why|how)\b/i.test(trimmed)) {
    return 0.25;
  }
  return 0.28;
}

export class LocalHeuristicDecisionProvider implements DecisionProvider {
  readonly name = "local-heuristic";
  readonly model = "deterministic-heuristic-v1";

  isConfigured(): boolean {
    return true;
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    if (context.signal?.aborted) {
      throw new Error("Decision aborted");
    }
    const nodes = context.snapshot?.axNodes ?? [];
    const query = [question.instructions, context.instruction ?? ""].join(" ").trim();

    if (question.type === "noul") {
      const lower = query.toLowerCase();
      if (lower.includes("settled")) {
        const settled = context.snapshot?.settled ?? true;
        return DecisionAnswerSchema.parse({
          type: "noul",
          noul: settled ? 0.96 : 0.25,
          confidence: 0.9,
        });
      }
      if (lower.includes("addressed") || lower.includes("directed")) {
        const utterance = context.transcript ?? context.instruction ?? "";
        const best = nodes.length > 0 && utterance ? matchBestAxNode(utterance, nodes) : null;
        const interrupted = classifyUserInterrupted(utterance);
        const addressed = classifyAddressedToAgent(utterance, best?.score, interrupted);
        return DecisionAnswerSchema.parse({
          type: "noul",
          noul: addressed,
          confidence: clamp01(Math.abs(addressed - 0.5) * 2),
        });
      }
      if (lower.includes("interrupt") || lower.includes("stop") || lower.includes("barge")) {
        const interrupted = classifyUserInterrupted(context.transcript ?? context.instruction ?? "");
        return DecisionAnswerSchema.parse({
          type: "noul",
          noul: interrupted,
          confidence: 0.92,
        });
      }
      const best = matchBestAxNode(question.instructions, nodes);
      const prob = best ? clamp01(best.score) : 0.35;
      return DecisionAnswerSchema.parse({
        type: "noul",
        noul: prob,
        confidence: clamp01(Math.abs(prob - 0.5) * 2),
      });
    }

    if (question.type === "choice") {
      const probs: Record<string, number> = {};
      const qLower = query.toLowerCase();
      let bestChoice = question.choices[0];
      let bestScore = -1;

      for (const choice of question.choices) {
        const cLower = choice.toLowerCase();
        const tokens = cLower.split(/[^a-z0-9]+/).filter(Boolean);
        let hits = 0;
        for (const t of tokens) {
          if (qLower.includes(t)) hits++;
        }
        const score = tokens.length > 0 ? hits / tokens.length : 0;
        probs[choice] = Number((0.1 + score * 0.85).toFixed(3));
        if (score > bestScore) {
          bestScore = score;
          bestChoice = choice;
        }
      }

      return DecisionAnswerSchema.parse({
        type: "choice",
        choice: bestChoice,
        probabilities: probs,
        confidence: clamp01(0.45 + Math.max(0, bestScore) * 0.5),
      });
    }

    if (question.type === "score") {
      const best = matchBestAxNode(query, nodes);
      const ratio = best ? best.score : 0.5;
      const score = Number((question.min + ratio * (question.max - question.min)).toFixed(2));
      return DecisionAnswerSchema.parse({
        type: "score",
        score,
        confidence: 0.8,
      });
    }

    // box
    const best = matchBestAxNode(question.instructions, nodes);
    if (!best) {
      return DecisionAnswerSchema.parse({
        type: "box",
        box: undefined,
        confidence: 0.1,
      });
    }
    const b = best.node.bounds;
    return DecisionAnswerSchema.parse({
      type: "box",
      box: {
        top: b.y,
        left: b.x,
        bottom: b.y + b.height,
        right: b.x + b.width,
      },
      confidence: clamp01(best.score),
    });
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    if (input.signal?.aborted) {
      throw new Error("Reflex aborted");
    }
    const start = performance.now();
    const { instruction, snapshot } = input;
    const trimmed = instruction.trim();

    const changedRatio = snapshot.changedTileRatio ?? 0;
    const uiSettled = snapshot.settled ? clamp01(1 - changedRatio * 0.5) : clamp01(0.35 - changedRatio * 0.2);

    // Match candidate AX node if instruction references a visible UI target
    const targetPhrase = trimmed
      .replace(/^(?:please\s+)?(?:click|tap|press|select|hit|open|check|toggle)\s+(?:on\s+)?(?:the\s+)?/i, "")
      .replace(/\s+(?:button|link|checkbox|tab|field|input|item)$/i, "")
      .trim();

    const bestMatch =
      snapshot.axNodes.length > 0 && targetPhrase.length > 0
        ? matchBestAxNode(targetPhrase, snapshot.axNodes)
        : null;

    const userInterrupted = classifyUserInterrupted(trimmed);
    const addressedToAgent = classifyAddressedToAgent(trimmed, bestMatch?.score, userInterrupted);

    // Assess risk via safety firewall over a synthetic action or instruction keywords
    const riskKeywords =
      /\b(send|post|publish|delete|remove|erase|trash|pay|checkout|purchase|buy\s+now|transfer|password|keychain|rm\s+-rf|sudo)\b/i;
    let needsConfirmation = riskKeywords.test(trimmed) ? 0.92 : 0.05;

    if (bestMatch) {
      const syntheticClick: AgentAction = {
        type: "click",
        x: Math.round(bestMatch.node.bounds.x + bestMatch.node.bounds.width / 2),
        y: Math.round(bestMatch.node.bounds.y + bestMatch.node.bounds.height / 2),
        button: "left",
        clicks: 1,
        axNodeId: bestMatch.node.id,
        label: bestMatch.node.title,
      };
      const safety = evaluateActionSafety(syntheticClick, snapshot);
      if (safety.requiresConfirmation) {
        needsConfirmation = Math.max(needsConfirmation, 0.95);
      }
    }

    // Recommend tier
    let recommendedTier: ReflexResult["recommendedTier"] = "system2_planner";
    const isMultiStep =
      /(?:^|[\s"'])\/canvas\b|\b(multi-?step|canvas\s+shapes?|compose\s+(?:an?\s+)?(?:email|mail|message|reply)|draft\s+(?:an?\s+)?(?:email|mail|message|reply|note|post)|subject|body|add\s+(?:a\s+)?(?:task|todo)|create\s+(?:a\s+)?(?:task|todo)|type\s+.+\s+(?:into|in)|enter\s+.+\s+(?:into|in)|and\s+then|then\s+)\b/i.test(
        trimmed,
      ) ||
      Boolean(snapshot.activeUrl?.includes("/canvas")) ||
      (/\band\b/i.test(trimmed) && trimmed.split(/\s+/).length > 4);

    if (/^(?:what|who|where|when|why|how)\b/i.test(trimmed) && !/\b(click|open|type|send|delete)\b/i.test(trimmed)) {
      recommendedTier = "spoken_answer_only";
    } else if (/^(?:run|exec|execute)\s+shell\b/i.test(trimmed)) {
      recommendedTier = "shell_or_applescript";
    } else if (!isMultiStep && bestMatch && bestMatch.score >= 0.78) {
      recommendedTier = "ax_direct_click";
    } else if (!isMultiStep && snapshot.axNodes.length === 0 && snapshot.imageBase64) {
      recommendedTier = "visual_ground_box";
    }

    const box = bestMatch
      ? {
          top: bestMatch.node.bounds.y,
          left: bestMatch.node.bounds.x,
          bottom: bestMatch.node.bounds.y + bestMatch.node.bounds.height,
          right: bestMatch.node.bounds.x + bestMatch.node.bounds.width,
          confidence: clamp01(bestMatch.score),
        }
      : undefined;

    const stepSucceeded = input.previousAction ? 0.3 : 0.05;

    return ReflexResultSchema.parse({
      provider: this.name,
      latencyMs: Number(Math.max(0.1, performance.now() - start).toFixed(2)),
      addressedToAgent,
      userInterrupted,
      uiSettled,
      stepSucceeded,
      needsConfirmation,
      recommendedTier,
      selectedAxNodeId: bestMatch?.node.id,
      selectedAxConfidence: bestMatch ? clamp01(bestMatch.score) : undefined,
      box,
    });
  }
}

export interface OpenCodeUsageResult {
  ok: boolean;
  configured: boolean;
  provider: "opencode-go";
  usage?: Record<string, unknown>;
  error?: string;
}

export class OpenCodeQuotaClient {
  private readonly getApiKey: () => string | undefined;
  private readonly fetchFn: FetchLike;
  private readonly endpoint: string;

  constructor(options: {
    getApiKey: () => string | undefined;
    fetchFn?: FetchLike;
    endpoint?: string;
  }) {
    this.getApiKey = options.getApiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.endpoint = options.endpoint ?? "https://opencode.ai/inference/go/v1/usage";
  }

  async getUsage(): Promise<OpenCodeUsageResult> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        ok: false,
        configured: false,
        provider: "opencode-go",
        error: "OPENCODE_API_KEY is not configured",
      };
    }

    try {
      if (apiKey.trim().startsWith("sk-or-") && this.endpoint === "https://opencode.ai/inference/go/v1/usage") {
        const orResp = await this.fetchFn("https://openrouter.ai/api/v1/auth/key", {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "User-Agent": DEFAULT_USER_AGENT,
          },
        });
        if (!orResp.ok) {
          const errText = await orResp.text().catch(() => "");
          return {
            ok: false,
            configured: true,
            provider: "opencode-go",
            error: `OpenRouter HTTP ${orResp.status}: ${errText.slice(0, 200)}`,
          };
        }
        const orJson = (await orResp.json()) as Record<string, unknown>;
        return {
          ok: true,
          configured: true,
          provider: "opencode-go",
          usage: { transport: "openrouter", ...orJson },
        };
      }

      let response = await this.fetchFn(this.endpoint, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": DEFAULT_USER_AGENT,
        },
      });

      if (!response.ok && response.status === 404 && this.endpoint === "https://opencode.ai/inference/go/v1/usage") {
        response = await this.fetchFn("https://opencode.ai/zen/go/v1/usage", {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "User-Agent": DEFAULT_USER_AGENT,
          },
        });
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        return {
          ok: false,
          configured: true,
          provider: "opencode-go",
          error: `HTTP ${response.status}: ${errText.slice(0, 200)}`,
        };
      }

      const usage = (await response.json()) as Record<string, unknown>;
      return {
        ok: true,
        configured: true,
        provider: "opencode-go",
        usage,
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        provider: "opencode-go",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class DecisionProviderRouter {
  private readonly configManager: ConfigManager;
  private readonly escalationController?: LocalEscalationController;
  private readonly opencodeJev: TypeSafeDecisionProvider;
  private readonly typesafeJev: TypeSafeDecisionProvider;
  private readonly openaiDirect: OpenAIDecisionProvider;
  private readonly geminiDirect: GeminiDecisionProvider;
  private readonly localMlx: LocalMlxDecisionProvider;
  private readonly localHeuristic: LocalHeuristicDecisionProvider;

  constructor(
    configManager: ConfigManager,
    fetchFn: FetchLike = fetch,
    escalationController?: LocalEscalationController,
  ) {
    this.configManager = configManager;
    this.escalationController = escalationController;
    this.opencodeJev = new TypeSafeDecisionProvider({
      getApiKey: () => this.configManager.getSecrets().OPENCODE_API_KEY,
      useOpenCodeGo: true,
      model: "jev-1.14",
      fetchFn,
    });
    this.typesafeJev = new TypeSafeDecisionProvider({
      getApiKey: () => this.configManager.getSecrets().TYPESAFE_API_KEY,
      useOpenCodeGo: false,
      model: "jev-1.14",
      fetchFn,
    });
    this.openaiDirect = new OpenAIDecisionProvider({
      getApiKey: () => this.configManager.getSecrets().OPENAI_API_KEY,
      useOpenCodeGo: false,
      fetchFn,
    });
    this.geminiDirect = new GeminiDecisionProvider({
      getApiKey: () => this.configManager.getSecrets().GEMINI_API_KEY,
      useOpenCodeGo: false,
      fetchFn,
    });
    this.localMlx = new LocalMlxDecisionProvider({
      getBaseUrl: () => this.configManager.getSecrets().LOCAL_MLX_URL,
      isEnabled: () => {
        const cfg = this.configManager.getConfig();
        const url = this.configManager.getSecrets().LOCAL_MLX_URL;
        if (!cfg.localModelsEnabled || !url) return false;
        return this.escalationController ? this.escalationController.canUseLocalModels(url) : true;
      },
      fetchFn,
    });
    this.localHeuristic = new LocalHeuristicDecisionProvider();
  }

  getOrderedProviders(): DecisionProvider[] {
    const pref = this.configManager.getConfig().preferredDecisionProvider;
    const defaultOrder: DecisionProvider[] = [
      this.localMlx,
      this.opencodeJev,
      this.typesafeJev,
      this.openaiDirect,
      this.geminiDirect,
      this.localHeuristic,
    ];

    if (pref === "auto") {
      return defaultOrder.filter((p) => p.isConfigured());
    }

    const preferredMap: Record<string, DecisionProvider> = {
      opencode: this.opencodeJev,
      typesafe: this.typesafeJev,
      openai: this.openaiDirect,
      gemini: this.geminiDirect,
      "local-mlx": this.localMlx,
      "local-heuristic": this.localHeuristic,
    };

    const chosen = preferredMap[pref];
    const ordered = chosen ? [chosen, ...defaultOrder.filter((p) => p !== chosen)] : defaultOrder;
    return ordered.filter((p) => p.isConfigured());
  }

  selectProvider(): DecisionProvider {
    return this.getOrderedProviders()[0] ?? this.localHeuristic;
  }

  async ask(question: DecisionQuestion, context: DecisionContext): Promise<DecisionAnswer> {
    const providers = this.getOrderedProviders();
    for (const provider of providers) {
      if (context.signal?.aborted) {
        throw new Error("Decision aborted");
      }
      try {
        const answer = await provider.ask(question, context);
        if (provider.name === "local-mlx" && this.escalationController) {
          if (answer.confidence < this.escalationController.getConfidenceThreshold()) {
            this.escalationController.recordEscalation(
              `Local MLX decision confidence ${answer.confidence.toFixed(2)} below threshold ${this.escalationController.getConfidenceThreshold().toFixed(2)}`,
            );
            continue;
          }
          this.escalationController.recordLocalHit();
        }
        return answer;
      } catch (err) {
        if (context.signal?.aborted) {
          throw err;
        }
        if (provider.name === "local-mlx" && this.escalationController) {
          const reason = err instanceof Error ? err.message : String(err);
          const failure = this.escalationController.recordLocalFailure(reason);
          if (!failure.escalated) {
            this.escalationController.recordEscalation(reason);
          }
        }
        // Fall back to next configured provider cleanly
      }
    }
    if (context.signal?.aborted) {
      throw new Error("Decision aborted");
    }
    return this.localHeuristic.ask(question, context);
  }

  async reflex(input: ReflexInput): Promise<ReflexResult> {
    const providers = this.getOrderedProviders();
    for (const provider of providers) {
      if (input.signal?.aborted) {
        throw new Error("Reflex aborted");
      }
      try {
        const result = await provider.reflex(input);
        if (provider.name === "local-mlx" && this.escalationController) {
          const check = this.escalationController.shouldEscalateDecision(result);
          if (check.escalate) {
            this.escalationController.recordEscalation(
              check.reason ?? "Local MLX reflex confidence below threshold",
            );
            continue;
          }
          this.escalationController.recordLocalHit();
        }
        return result;
      } catch (err) {
        if (input.signal?.aborted) {
          throw err;
        }
        if (provider.name === "local-mlx" && this.escalationController) {
          const reason = err instanceof Error ? err.message : String(err);
          const failure = this.escalationController.recordLocalFailure(reason);
          if (!failure.escalated) {
            this.escalationController.recordEscalation(reason);
          }
        }
        // Fall back to next configured provider cleanly
      }
    }
    if (input.signal?.aborted) {
      throw new Error("Reflex aborted");
    }
    return this.localHeuristic.reflex(input);
  }
}

export type { AXNode };
