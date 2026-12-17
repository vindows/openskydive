import {
  ActionSchema,
  type AXNode,
  type AgentAction,
  type CursorSpeed,
  type DisplayInfo,
  type ExecutionTier,
  type ScreenSnapshot,
  type TelemetryStep,
} from "@openskydive/protocol";
import type { ConfigManager } from "../config.js";
import type { LocalEscalationController } from "../engine/local-escalation.js";
import { isInformationalQuestion, matchBestAxNode, scoreAxLabelMatch } from "../engine/tier0.js";
import type { DebugTelemetryCollector } from "../telemetry/debug-telemetry.js";
import { LocalMlxHttpError, type FetchLike } from "./decision.js";
import type { OpenAISiwcClient } from "./openai-siwc.js";

export interface PlannerInput {
  instruction: string;
  snapshot: ScreenSnapshot;
  previousSteps?: TelemetryStep[];
  maxActions?: number;
  sessionId?: string;
  turnId?: number;
  cursorSpeed?: CursorSpeed;
  signal?: AbortSignal;
  externalErrors?: string[];
}

export interface PlannerResult {
  actions: AgentAction[];
  model: string;
  provider: string;
  tier?: ExecutionTier;
  latencyMs: number;
  costUsdEstimate: number;
  confidence?: number;
  requiresConfirmation?: boolean;
  rawText?: string;
}

export interface PlannerProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  plan(input: PlannerInput): Promise<PlannerResult>;
}

const DEFAULT_USER_AGENT = "openskydive/0.1";

const PLANNER_SYSTEM_PROMPT = `You are OpenSkydive's fast desktop GUI assistant and action planner.
Given a user instruction, active app/window metadata, accessibility nodes (with pixel bounds), optional screenshot, and recent executed steps:
Return ONLY a JSON object with the shape:
{"actions": [...], "done": false}
Action schemas (use exact field names):
- {"type": "click", "x": 100, "y": 200, "button": "left", "clicks": 1}
- {"type": "type", "text": "hello", "submit": false}
- {"type": "hotkey", "keys": ["Meta", "c"]}
- {"type": "scroll", "x": 500, "y": 400, "deltaX": 0, "deltaY": -300}
- {"type": "focus_app", "appName": "Reminders"}
- {"type": "open_url", "url": "https://example.com"}
- {"type": "speak", "text": "concise spoken answer"}
- {"type": "done", "summary": "concise summary"}
IMPORTANT: If the user asks a visual or informational question (e.g. "what do you see on the screen?", "describe this", "read this"), DO NOT click or interact with the UI — return {"actions": [{"type": "speak", "text": "..."}, {"type": "done", "summary": "..."}]}.
Otherwise emit a short batch of 1 to 5 concrete desktop actions when safe and predictable, or return {"actions": [{"type": "done", "summary": "..."}]} when the goal is already complete.`;

function formatPlannerPrompt(input: PlannerInput): string {
  const s = input.snapshot;
  const lines: string[] = [
    `Instruction: ${input.instruction}`,
    `Display: ${s.display.widthPoints}x${s.display.heightPoints} (origin ${s.display.frame.x},${s.display.frame.y}, scale ${s.display.scaleFactor})`,
    `Active App: ${s.activeAppName} (${s.activeAppBundleId})`,
    `Window Title: ${s.activeWindowTitle}`,
  ];
  if (s.activeUrl) lines.push(`URL: ${s.activeUrl}`);
  if (s.axNodes.length > 0) {
    lines.push("AX Nodes:");
    for (const n of s.axNodes.slice(0, 60)) {
      const cx = Math.round(n.bounds.x + n.bounds.width / 2);
      const cy = Math.round(n.bounds.y + n.bounds.height / 2);
      lines.push(
        `  - id=${n.id} role=${n.role} title=${JSON.stringify(n.title)}` +
          (n.value !== undefined ? ` value=${JSON.stringify(n.value)}` : "") +
          ` center=(${cx},${cy}) bounds=(${n.bounds.x},${n.bounds.y},${n.bounds.width}x${n.bounds.height})`,
      );
    }
  }
  if (input.previousSteps && input.previousSteps.length > 0) {
    lines.push("Previous Steps:");
    for (const step of input.previousSteps.slice(-8)) {
      lines.push(`  #${step.stepIndex} [${step.status}] ${JSON.stringify(step.action)}`);
    }
  }
  lines.push(`Return at most ${input.maxActions ?? 5} actions as JSON.`);
  return lines.join("\n");
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      const slice = candidate.slice(start, end + 1);
      try {
        return JSON.parse(slice) as Record<string, unknown>;
      } catch {
        // Repair 1-2 missing closing braces occasionally dropped by free-tier reasoning models.
        for (const suffix of ["}", "}}", "]}"]) {
          try {
            return JSON.parse(slice + suffix) as Record<string, unknown>;
          } catch {
            // continue
          }
        }
      }
    }
    throw new Error("Planner did not return valid JSON");
  }
}

export function parseValidatedActions(rawActions: unknown, maxActions = 5): AgentAction[] {
  if (!Array.isArray(rawActions)) return [];
  const valid: AgentAction[] = [];
  for (const item of rawActions) {
    let normalized = item;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      if (obj.type === "speak" && typeof obj.text !== "string") {
        const text =
          typeof obj.message === "string"
            ? obj.message
            : typeof obj.content === "string"
              ? obj.content
              : typeof obj.summary === "string"
                ? obj.summary
                : undefined;
        if (text) normalized = { ...obj, text };
      } else if (obj.type === "done" && typeof obj.summary !== "string") {
        const summary =
          typeof obj.text === "string"
            ? obj.text
            : typeof obj.message === "string"
              ? obj.message
              : undefined;
        if (summary) normalized = { ...obj, summary };
      }
    }
    const parsed = ActionSchema.safeParse(normalized);
    if (parsed.success) {
      valid.push(parsed.data);
      if (valid.length >= maxActions) break;
    }
  }
  return valid;
}

export function toGlobalDisplayPoint(
  x: number,
  y: number,
  display: DisplayInfo,
): { x: number; y: number } {
  // Computer-use models emit coordinates relative to the captured display image (0..width, 0..height).
  // Offset into global macOS CoreGraphics coordinates when the active window is on a secondary display.
  const hasOriginOffset = display.frame.x !== 0 || display.frame.y !== 0;
  const looksLocal =
    x >= 0 && x <= display.widthPoints && y >= 0 && y <= display.heightPoints;
  if (hasOriginOffset && looksLocal) {
    return {
      x: Math.round(display.frame.x + x),
      y: Math.round(display.frame.y + y),
    };
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
  };
}

export function scaleGeminiNormalizedPoint(
  xNorm: number,
  yNorm: number,
  display: DisplayInfo,
): { x: number; y: number } {
  const clampedX = Math.max(0, Math.min(999, xNorm));
  const clampedY = Math.max(0, Math.min(999, yNorm));
  const x = Math.round(display.frame.x + (clampedX / 999) * display.widthPoints);
  const y = Math.round(display.frame.y + (clampedY / 999) * display.heightPoints);
  return { x, y };
}

export type DeepSeekTransport = "direct" | "opencode" | "fireworks";

export interface DeepSeekPlannerOptions {
  transport: DeepSeekTransport;
  getApiKey: () => string | undefined;
  model?: string;
  endpoint?: string;
  fetchFn?: FetchLike;
}

const OPENCODE_GO_CHAT_ENDPOINT =
  "https://opencode.ai/inference/go/openai/v1/chat/completions";
const OPENCODE_CONSOLE_CHAT_ENDPOINT =
  "https://opencode.ai/inference/openai/v1/chat/completions";
const OPENROUTER_CHAT_ENDPOINT =
  "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const OPENROUTER_FREE_FALLBACK_MODELS = [
  "openrouter/free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
] as const;

export function isOpenRouterApiKey(apiKey: string | undefined): boolean {
  return Boolean(apiKey && apiKey.trim().startsWith("sk-or-"));
}

export class DeepSeekPlannerProvider implements PlannerProvider {
  readonly name: string;
  readonly model: string;
  private readonly transport: DeepSeekTransport;
  private readonly getApiKey: () => string | undefined;
  private readonly endpoint: string;
  private readonly hasCustomEndpoint: boolean;
  private activeEndpoint: string;
  private openRouterModel: string = OPENROUTER_DEFAULT_MODEL;
  private omitThinkingParam = false;
  private readonly fetchFn: FetchLike;

  constructor(options: DeepSeekPlannerOptions) {
    this.transport = options.transport;
    this.getApiKey = options.getApiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.hasCustomEndpoint = Boolean(options.endpoint);

    if (this.transport === "opencode") {
      this.name = "opencode-go-deepseek-flash";
      this.model = options.model ?? "deepseek-v4.1-flash";
      this.endpoint = options.endpoint ?? OPENCODE_GO_CHAT_ENDPOINT;
    } else if (this.transport === "fireworks") {
      this.name = "fireworks-deepseek-flash";
      this.model = options.model ?? "accounts/fireworks/models/deepseek-v4-1-flash";
      this.endpoint =
        options.endpoint ?? "https://api.fireworks.ai/inference/v1/chat/completions";
    } else {
      this.name = "deepseek-flash";
      this.model = options.model ?? "deepseek-flash";
      this.endpoint = options.endpoint ?? "https://api.deepseek.com/v1/chat/completions";
    }
    this.activeEndpoint = this.endpoint;
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey());
  }

  private buildRequestBody(
    userContent: Array<Record<string, unknown>>,
    includeThinking: boolean,
    options?: {
      model?: string;
      includeResponseFormat?: boolean;
      reasoningEffort?: "low" | "minimal";
    },
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: options?.model ?? this.model,
      temperature: 0.1,
      max_tokens: 2048,
      messages: [
        { role: "system", content: PLANNER_SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
    };
    if (options?.includeResponseFormat ?? true) {
      body.response_format = { type: "json_object" };
    }
    if (includeThinking) {
      body.thinking = { type: "disabled" };
    }
    if (options?.reasoningEffort) {
      body.reasoning = { effort: options.reasoningEffort };
    }
    return body;
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const start = performance.now();
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);

    const userContent: Array<Record<string, unknown>> = [
      { type: "text", text: formatPlannerPrompt(input) },
    ];

    if (input.snapshot.imageBase64) {
      const mime = input.snapshot.imageMimeType ?? "image/jpeg";
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:${mime};base64,${input.snapshot.imageBase64}`,
        },
      });
    }

    const useOpenRouter =
      this.transport === "opencode" && !this.hasCustomEndpoint && isOpenRouterApiKey(apiKey);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };

    if (useOpenRouter) {
      headers["HTTP-Referer"] = "https://openskydive.local";
      headers["X-Title"] = "OpenSkydive";
    } else if (this.transport === "opencode") {
      headers["x-opencode-session"] = input.sessionId ?? "ses_openskydive";
    }

    if (input.signal?.aborted) {
      throw new Error(`${this.name} plan aborted`);
    }

    let usedModel = this.model;
    let response: Response;

    if (useOpenRouter) {
      const candidateModels = [
        this.openRouterModel,
        ...OPENROUTER_FREE_FALLBACK_MODELS.filter((m) => m !== this.openRouterModel),
      ];
      let lastResp: Response | null = null;
      let resolvedModel = candidateModels[0];

      for (const candidateModel of candidateModels) {
        const isFreeModel = candidateModel.endsWith(":free") || candidateModel === "openrouter/free";
        const postOpenRouter = (includeResponseFormat: boolean) =>
          this.fetchFn(OPENROUTER_CHAT_ENDPOINT, {
            method: "POST",
            headers,
            body: JSON.stringify(
              this.buildRequestBody(userContent, false, {
                model: candidateModel,
                includeResponseFormat,
                reasoningEffort: isFreeModel ? "low" : undefined,
              }),
            ),
            signal: input.signal,
          });

        let attempt = await postOpenRouter(!isFreeModel);
        if (!attempt.ok && attempt.status === 400 && !isFreeModel) {
          attempt = await postOpenRouter(false);
        }
        lastResp = attempt;
        resolvedModel = candidateModel;

        if (attempt.ok) {
          this.openRouterModel = candidateModel;
          break;
        }
        if (
          attempt.status !== 402 &&
          attempt.status !== 404 &&
          attempt.status !== 429 &&
          attempt.status !== 503
        ) {
          break;
        }
      }

      response = lastResp!;
      usedModel = resolvedModel;
    } else {
      const postOnce = async (endpoint: string, includeThinking: boolean): Promise<Response> =>
        this.fetchFn(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(this.buildRequestBody(userContent, includeThinking)),
          signal: input.signal,
        });

      let currentEndpoint = this.activeEndpoint;
      let includeThinking = !this.omitThinkingParam;
      response = await postOnce(currentEndpoint, includeThinking);

      // Some OpenAI-compatible gateways reject the DeepSeek-native `thinking` field with HTTP 400.
      if (!response.ok && response.status === 400 && includeThinking) {
        includeThinking = false;
        const retryResp = await postOnce(currentEndpoint, false);
        if (retryResp.ok) {
          this.omitThinkingParam = true;
        }
        response = retryResp;
      }

      // If an OpenCode API key is pay-as-you-go (Console) rather than Go, `/inference/go` returns 401/402/403/404.
      if (
        !response.ok &&
        this.transport === "opencode" &&
        !this.hasCustomEndpoint &&
        currentEndpoint === OPENCODE_GO_CHAT_ENDPOINT &&
        (response.status === 401 ||
          response.status === 402 ||
          response.status === 403 ||
          response.status === 404)
      ) {
        const consoleResp = await postOnce(OPENCODE_CONSOLE_CHAT_ENDPOINT, includeThinking);
        if (consoleResp.ok) {
          this.activeEndpoint = OPENCODE_CONSOLE_CHAT_ENDPOINT;
          currentEndpoint = OPENCODE_CONSOLE_CHAT_ENDPOINT;
          response = consoleResp;
        } else if (consoleResp.status === 400 && includeThinking) {
          const retryConsoleResp = await postOnce(OPENCODE_CONSOLE_CHAT_ENDPOINT, false);
          if (retryConsoleResp.ok) {
            this.activeEndpoint = OPENCODE_CONSOLE_CHAT_ENDPOINT;
            this.omitThinkingParam = true;
            currentEndpoint = OPENCODE_CONSOLE_CHAT_ENDPOINT;
          }
          response = retryConsoleResp;
        } else {
          response = consoleResp;
        }
      }
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const providerLabel = useOpenRouter ? `openrouter(${usedModel})` : this.name;
      throw new Error(`${providerLabel} HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }

    const json = (await response.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const rawText = json.choices?.[0]?.message?.content ?? '{"actions":[]}';
    const parsedObj = extractJsonObject(rawText);
    const actions = parseValidatedActions(parsedObj.actions, input.maxActions ?? 5);

    const promptTokens = json.usage?.prompt_tokens ?? 800;
    const completionTokens = json.usage?.completion_tokens ?? 150;
    const isFreeOpenRouter =
      useOpenRouter && (usedModel.endsWith(":free") || usedModel === "openrouter/free");
    const costUsdEstimate = isFreeOpenRouter
      ? 0
      : Number(((promptTokens * 0.00000014) + (completionTokens * 0.00000028)).toFixed(6));

    return {
      actions,
      model: useOpenRouter ? (json.model ?? usedModel) : usedModel,
      provider: useOpenRouter ? "openrouter" : this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      costUsdEstimate,
      rawText,
    };
  }
}

export class ClaudeComputerUsePlannerProvider implements PlannerProvider {
  readonly name = "anthropic-claude-cua";
  readonly model: string;
  private readonly getApiKey: () => string | undefined;
  private readonly endpoint: string;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getApiKey: () => string | undefined;
    model?: "claude-haiku-5-5" | "claude-sonnet-5-5" | string;
    endpoint?: string;
    fetchFn?: FetchLike;
  }) {
    this.getApiKey = options.getApiKey;
    this.model = options.model ?? "claude-haiku-5-5";
    this.endpoint = options.endpoint ?? "https://api.anthropic.com/v1/messages";
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey());
  }

  private mapToolUseToAction(
    name: string,
    input: Record<string, unknown>,
    speed: CursorSpeed,
    display: DisplayInfo,
  ): AgentAction | null {
    if (name === "computer" || name === "computer_toolset_20260801") {
      const actionType = String(input.action ?? "");
      const coord = Array.isArray(input.coordinate) ? (input.coordinate as number[]) : undefined;
      const startCoord = Array.isArray(input.start_coordinate)
        ? (input.start_coordinate as number[])
        : undefined;

      switch (actionType) {
        case "left_click":
          if (coord && coord.length >= 2) {
            const pt = toGlobalDisplayPoint(coord[0], coord[1], display);
            return {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "left",
              clicks: 1,
              speed,
            };
          }
          break;
        case "double_click":
          if (coord && coord.length >= 2) {
            const pt = toGlobalDisplayPoint(coord[0], coord[1], display);
            return {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "left",
              clicks: 2,
              speed,
            };
          }
          break;
        case "right_click":
          if (coord && coord.length >= 2) {
            const pt = toGlobalDisplayPoint(coord[0], coord[1], display);
            return {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "right",
              clicks: 1,
              speed,
            };
          }
          break;
        case "mouse_move":
          if (coord && coord.length >= 2) {
            const pt = toGlobalDisplayPoint(coord[0], coord[1], display);
            return { type: "move", x: pt.x, y: pt.y, speed };
          }
          break;
        case "left_click_drag":
          if (startCoord && coord && startCoord.length >= 2 && coord.length >= 2) {
            const from = toGlobalDisplayPoint(startCoord[0], startCoord[1], display);
            const to = toGlobalDisplayPoint(coord[0], coord[1], display);
            return {
              type: "drag",
              fromX: from.x,
              fromY: from.y,
              toX: to.x,
              toY: to.y,
              speed,
            };
          }
          break;
        case "type":
          if (typeof input.text === "string") {
            return { type: "type", text: input.text, submit: Boolean(input.submit) };
          }
          break;
        case "key":
          if (typeof input.text === "string" || typeof input.key === "string") {
            const raw = String(input.text ?? input.key);
            const keys = raw
              .split("+")
              .map((k) => k.trim())
              .filter(Boolean);
            if (keys.length > 0) return { type: "hotkey", keys };
          }
          break;
        case "scroll":
          if (coord && coord.length >= 2) {
            const pt = toGlobalDisplayPoint(coord[0], coord[1], display);
            const deltaY =
              typeof input.delta_y === "number"
                ? input.delta_y
                : input.scroll_direction === "up"
                  ? -Math.abs(Number(input.scroll_amount ?? 3) * 100)
                  : Math.abs(Number(input.scroll_amount ?? 3) * 100);
            return {
              type: "scroll",
              x: pt.x,
              y: pt.y,
              deltaX: Number(input.delta_x ?? 0),
              deltaY,
            };
          }
          break;
        case "wait": {
          const durationMs = Math.max(
            10,
            Math.min(10000, Math.round(Number(input.duration ?? 1) * 1000)),
          );
          return { type: "wait", ms: durationMs };
        }
      }
    }

    if (name === "browser" || name === "browser_toolset_20260801") {
      const actionType = String(input.action ?? "");
      if (actionType === "navigate" && typeof input.url === "string") {
        const parsed = ActionSchema.safeParse({ type: "open_url", url: input.url });
        if (parsed.success) return parsed.data;
      }
      if (actionType === "click" && typeof input.x === "number" && typeof input.y === "number") {
        const pt = toGlobalDisplayPoint(input.x, input.y, display);
        return {
          type: "click",
          x: pt.x,
          y: pt.y,
          button: "left",
          clicks: 1,
          speed,
        };
      }
      if (actionType === "type" && typeof input.text === "string") {
        return { type: "type", text: input.text, submit: Boolean(input.submit) };
      }
    }

    return null;
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const start = performance.now();
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);

    const content: Array<Record<string, unknown>> = [
      { type: "text", text: formatPlannerPrompt(input) },
    ];

    if (input.snapshot.imageBase64) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: input.snapshot.imageMimeType ?? "image/jpeg",
          data: input.snapshot.imageBase64,
        },
      });
    }

    const body = {
      model: this.model,
      max_tokens: 1024,
      system: PLANNER_SYSTEM_PROMPT,
      tools: [
        {
          type: "computer_toolset_20260801",
          name: "computer",
          display_width_px: input.snapshot.display.widthPoints,
          display_height_px: input.snapshot.display.heightPoints,
        },
        {
          type: "browser_toolset_20260801",
          name: "browser",
        },
      ],
      messages: [{ role: "user", content }],
    };

    if (input.signal?.aborted) {
      throw new Error(`${this.name} plan aborted`);
    }

    const response = await this.fetchFn(this.endpoint, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        "user-agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }

    const json = (await response.json()) as {
      content?: Array<{
        type: string;
        name?: string;
        input?: Record<string, unknown>;
        text?: string;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const speed = input.cursorSpeed ?? "fast";
    const maxActions = input.maxActions ?? 5;
    const actions: AgentAction[] = [];
    const textChunks: string[] = [];

    for (const block of json.content ?? []) {
      if (block.type === "tool_use" && block.name && block.input) {
        const mapped = this.mapToolUseToAction(
          block.name,
          block.input,
          speed,
          input.snapshot.display,
        );
        if (mapped) {
          actions.push(mapped);
          if (actions.length >= maxActions) break;
        }
      } else if (block.type === "text" && block.text) {
        textChunks.push(block.text);
      }
    }

    if (actions.length === 0 && textChunks.length > 0) {
      const joined = textChunks.join("\n").trim();
      try {
        const parsedObj = extractJsonObject(joined);
        actions.push(...parseValidatedActions(parsedObj.actions, maxActions));
      } catch {
        actions.push({ type: "done", summary: joined });
      }
    }

    const inputTokens = json.usage?.input_tokens ?? 1000;
    const outputTokens = json.usage?.output_tokens ?? 200;
    const costUsdEstimate = Number(
      ((inputTokens * 0.000001) + (outputTokens * 0.000005)).toFixed(6),
    );

    return {
      actions,
      model: this.model,
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      costUsdEstimate,
      rawText: textChunks.join("\n"),
    };
  }
}

export class OpenAISiwcPlannerProvider implements PlannerProvider {
  readonly name = "openai-siwc-responses";
  readonly model: string;
  private readonly siwcClient: OpenAISiwcClient;
  private readonly getFallbackApiKey: () => string | undefined;

  constructor(options: {
    siwcClient: OpenAISiwcClient;
    getFallbackApiKey?: () => string | undefined;
    model?: string;
  }) {
    this.siwcClient = options.siwcClient;
    this.getFallbackApiKey = options.getFallbackApiKey ?? (() => undefined);
    this.model = options.model ?? "gpt-5.4-mini";
  }

  isConfigured(): boolean {
    return this.siwcClient.isAuthenticated() || Boolean(this.getFallbackApiKey());
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const start = performance.now();
    const content: Array<Record<string, unknown>> = [
      { type: "input_text", text: formatPlannerPrompt(input) },
    ];
    if (input.snapshot.imageBase64) {
      const mime = input.snapshot.imageMimeType ?? "image/jpeg";
      content.push({
        type: "input_image",
        image_url: `data:${mime};base64,${input.snapshot.imageBase64}`,
      });
    }

    if (input.signal?.aborted) {
      throw new Error(`${this.name} plan aborted`);
    }

    const { text } = await this.siwcClient.callResponsesApi({
      model: this.model,
      instructions: PLANNER_SYSTEM_PROMPT,
      input: [{ role: "user", content }],
      fallbackApiKey: this.getFallbackApiKey(),
      signal: input.signal,
    });

    const parsedObj = extractJsonObject(text);
    const actions = parseValidatedActions(parsedObj.actions, input.maxActions ?? 5);

    return {
      actions,
      model: this.model,
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      costUsdEstimate: 0.0012,
      rawText: text,
    };
  }
}

export class GeminiComputerUsePlannerProvider implements PlannerProvider {
  readonly name = "gemini-3.8-flash-cua";
  readonly model = "gemini-3.8-flash";
  private readonly getApiKey: () => string | undefined;
  private readonly endpoint?: string;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getApiKey: () => string | undefined;
    endpoint?: string;
    fetchFn?: FetchLike;
  }) {
    this.getApiKey = options.getApiKey;
    this.endpoint = options.endpoint;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey());
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const start = performance.now();
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.name} API key is not configured`);

    const endpoint =
      this.endpoint ??
      `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const parts: Array<Record<string, unknown>> = [
      {
        text:
          `${PLANNER_SYSTEM_PROMPT}\nFor Gemini Computer Use, coordinates may be in 0-999 normalized grid.\n\n` +
          formatPlannerPrompt(input),
      },
    ];

    if (input.snapshot.imageBase64) {
      parts.push({
        inlineData: {
          mimeType: input.snapshot.imageMimeType ?? "image/jpeg",
          data: input.snapshot.imageBase64,
        },
      });
    }

    const body = {
      store: false,
      contents: [{ role: "user", parts }],
      tools: [{ computerUse: { environment: "ENVIRONMENT_DESKTOP" } }],
      generationConfig: {
        temperature: 0.1,
      },
    };

    if (input.signal?.aborted) {
      throw new Error(`${this.name} plan aborted`);
    }

    const response = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`${this.name} HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }

    const json = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const speed = input.cursorSpeed ?? "fast";
    const maxActions = input.maxActions ?? 5;
    const actions: AgentAction[] = [];
    let requiresConfirmation = false;
    const textChunks: string[] = [];

    const respParts = json.candidates?.[0]?.content?.parts ?? [];
    for (const part of respParts) {
      if (part.functionCall) {
        const { name, args = {} } = part.functionCall;
        const safetyDecision =
          (args.safety_decision as Record<string, unknown> | string | undefined) ?? undefined;
        if (
          safetyDecision === "require_confirmation" ||
          (typeof safetyDecision === "object" &&
            safetyDecision !== null &&
            safetyDecision.decision === "require_confirmation")
        ) {
          requiresConfirmation = true;
        }

        const display = input.snapshot.display;

        if (name === "click_at" || name === "click") {
          const pt = scaleGeminiNormalizedPoint(
            Number(args.x ?? 0),
            Number(args.y ?? 0),
            display,
          );
          actions.push({
            type: "click",
            x: pt.x,
            y: pt.y,
            button: args.button === "right" ? "right" : "left",
            clicks: args.clicks === 2 ? 2 : 1,
            speed,
          });
        } else if (name === "move_mouse" || name === "hover_at") {
          const pt = scaleGeminiNormalizedPoint(
            Number(args.x ?? 0),
            Number(args.y ?? 0),
            display,
          );
          actions.push({ type: "move", x: pt.x, y: pt.y, speed });
        } else if (name === "drag_and_drop") {
          const from = scaleGeminiNormalizedPoint(
            Number(args.x ?? args.from_x ?? 0),
            Number(args.y ?? args.from_y ?? 0),
            display,
          );
          const to = scaleGeminiNormalizedPoint(
            Number(args.destination_x ?? args.to_x ?? 0),
            Number(args.destination_y ?? args.to_y ?? 0),
            display,
          );
          actions.push({
            type: "drag",
            fromX: from.x,
            fromY: from.y,
            toX: to.x,
            toY: to.y,
            speed,
          });
        } else if (name === "type_text_at" || name === "type_text") {
          if (args.x !== undefined && args.y !== undefined) {
            const pt = scaleGeminiNormalizedPoint(Number(args.x), Number(args.y), display);
            actions.push({ type: "click", x: pt.x, y: pt.y, button: "left", clicks: 1, speed });
          }
          actions.push({
            type: "type",
            text: String(args.text ?? ""),
            submit: Boolean(args.press_enter ?? args.submit ?? false),
          });
        } else if (name === "scroll_at" || name === "scroll") {
          const pt = scaleGeminiNormalizedPoint(
            Number(args.x ?? 500),
            Number(args.y ?? 500),
            display,
          );
          const mag = Number(args.magnitude ?? 300);
          const deltaY = args.direction === "up" ? -Math.abs(mag) : Math.abs(mag);
          actions.push({ type: "scroll", x: pt.x, y: pt.y, deltaX: 0, deltaY });
        } else if (name === "key_combination") {
          const keys = String(args.keys ?? "")
            .split("+")
            .map((k) => k.trim())
            .filter(Boolean);
          if (keys.length > 0) actions.push({ type: "hotkey", keys });
        } else if (name === "navigate" && typeof args.url === "string") {
          const parsed = ActionSchema.safeParse({ type: "open_url", url: args.url });
          if (parsed.success) actions.push(parsed.data);
        }

        if (actions.length >= maxActions) break;
      } else if (part.text) {
        textChunks.push(part.text);
      }
    }

    if (actions.length === 0 && textChunks.length > 0) {
      try {
        const obj = extractJsonObject(textChunks.join("\n"));
        if (obj.safety_decision === "require_confirmation") {
          requiresConfirmation = true;
        }
        actions.push(...parseValidatedActions(obj.actions, maxActions));
      } catch {
        actions.push({ type: "done", summary: textChunks.join("\n").trim() });
      }
    }

    return {
      actions: actions.slice(0, maxActions),
      model: this.model,
      provider: this.name,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      costUsdEstimate: 0.0005,
      requiresConfirmation,
      rawText: textChunks.join("\n"),
    };
  }
}

function centerOf(node: AXNode): { x: number; y: number } {
  return {
    x: Math.round(node.bounds.x + node.bounds.width / 2),
    y: Math.round(node.bounds.y + node.bounds.height / 2),
  };
}

interface KnownNavRoute {
  slug: string;
  route: string;
  hints: string[];
  matchPattern: RegExp;
}

const KNOWN_NAV_ROUTES: KnownNavRoute[] = [
  {
    slug: "tasks",
    route: "/tasks",
    hints: ["tasks", "task", "task board"],
    matchPattern: /^(?:tasks?|task\s+board|tasks\s+board|to-?dos?)$/i,
  },
  {
    slug: "mail",
    route: "/mail",
    hints: ["mail", "mail client", "inbox"],
    matchPattern: /^(?:mail|mail\s+client|e-?mail|inbox)$/i,
  },
  {
    slug: "canvas",
    route: "/canvas",
    hints: ["canvas", "canvas studio"],
    matchPattern: /^(?:canvas|canvas\s+studio)$/i,
  },
  {
    slug: "vault",
    route: "/vault",
    hints: ["vault", "1password"],
    matchPattern: /^(?:vault|secret\s+vault|1password)$/i,
  },
];

function resolveNavigationTarget(rawTarget: string): {
  route: KnownNavRoute | null;
  hints: string[];
} {
  const cleaned = rawTarget.trim().replace(/[.!?]+$/, "");
  for (const entry of KNOWN_NAV_ROUTES) {
    if (entry.matchPattern.test(cleaned)) {
      const seen = new Set<string>();
      const hints: string[] = [];
      for (const h of [cleaned, ...entry.hints]) {
        const key = h.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          hints.push(h);
        }
      }
      return { route: entry, hints };
    }
  }
  return { route: null, hints: cleaned ? [cleaned] : [] };
}

function buildKnownRouteUrl(activeUrl: string | undefined, slug: string): string | null {
  if (!activeUrl) return null;
  try {
    const parsed = new URL(activeUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return new URL(`/${slug}`, activeUrl).toString();
  } catch {
    return null;
  }
}

function isOnTargetRoute(activeUrl: string | undefined, route: string): boolean {
  if (!activeUrl) return false;
  try {
    const parsed = new URL(activeUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return pathname === route || pathname.startsWith(`${route}/`);
  } catch {
    return false;
  }
}

function findNodeByHints(nodes: AXNode[], hints: string[], rolePattern?: RegExp): AXNode | undefined {
  const candidates = nodes.filter((n) => n.enabled && (!rolePattern || rolePattern.test(n.role)));
  let best: { node: AXNode; score: number } | undefined;

  for (const node of candidates) {
    const fields = [
      node.title,
      node.description ?? "",
      node.id,
      [node.title, node.description ?? "", node.id].join(" "),
    ].filter((s) => s.trim().length > 0);
    for (const hint of hints) {
      for (const field of fields) {
        const s = scoreAxLabelMatch(hint, field);
        if (s > (best?.score ?? 0.55)) {
          best = { node, score: s };
        }
      }
    }
  }
  return best?.node;
}

function stepAlreadyExecuted(
  previousSteps: TelemetryStep[],
  predicate: (action: AgentAction) => boolean,
): boolean {
  return previousSteps.some(
    (s) => (s.status === "executed" || s.status === "confirmed") && predicate(s.action),
  );
}

export class LocalDeterministicPlannerProvider implements PlannerProvider {
  readonly name = "local-planner";
  readonly model = "deterministic-ax-planner-v1";

  isConfigured(): boolean {
    return true;
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    if (input.signal?.aborted) {
      throw new Error("Local planner aborted");
    }
    const start = performance.now();
    const { instruction, snapshot } = input;
    const trimmed = instruction.trim();
    const previousSteps = input.previousSteps ?? [];
    const speed = input.cursorSpeed ?? "fast";
    const maxActions = input.maxActions ?? 8;
    const nodes = snapshot.axNodes;

    const finish = (actions: AgentAction[]): PlannerResult => ({
      actions: actions.slice(0, maxActions),
      model: this.model,
      provider: this.name,
      latencyMs: Number(Math.max(0.1, performance.now() - start).toFixed(2)),
      costUsdEstimate: 0,
    });

    // 0. Multi-step /canvas / "multi-step" / "canvas shapes" workflow
    const isCanvasMultiStep =
      /\bmulti-?step\b/i.test(trimmed) ||
      /\bcanvas\s+shapes?\b/i.test(trimmed) ||
      /(?:^|[\s"'])\/canvas\b/i.test(trimmed) ||
      (Boolean(snapshot.activeUrl?.includes("/canvas")) &&
        /\b(click|draw|shapes?|circle|square|triangle|canvas|takeover|repeat)\b/i.test(trimmed));

    if (isCanvasMultiStep) {
      const targets = [
        { x: 240, y: 360, label: "Red Circle" },
        { x: 490, y: 360, label: "Blue Square" },
        { x: 740, y: 360, label: "Green Triangle" },
        { x: 490, y: 240, label: "Canvas Center" },
      ];
      const actions: AgentAction[] = [];
      for (const target of targets) {
        const alreadyClicked = stepAlreadyExecuted(
          previousSteps,
          (a) => a.type === "click" && a.label === target.label,
        );
        if (alreadyClicked) continue;
        actions.push(
          { type: "wait", ms: 150 },
          {
            type: "click",
            x: target.x,
            y: target.y,
            button: "left",
            clicks: 1,
            label: target.label,
            speed: "deliberate",
          },
        );
      }

      if (actions.length === 0) {
        return finish([{ type: "done", summary: "Completed multi-step canvas shapes sequence" }]);
      }
      return finish(actions);
    }

    // 1. Compose email workflow: "compose email to <to> subject <subject> body <body> [and send]"
    const emailMatch = trimmed.match(
      /(?:compose|write|draft|send)\s+(?:an?\s+)?(?:email|mail|message)\s+to\s+([^\s,]+)(?:\s+(?:with\s+)?subject\s+["']?(.+?)["']?)?(?:\s+(?:and\s+)?(?:body|saying|message)\s+["']?(.+?)["']?)?(?:\s+and\s+(send)(?:\s+it)?)?$/i,
    );
    if (emailMatch) {
      const recipient = emailMatch[1].trim();
      const subject = emailMatch[2]?.replace(/\s+and\s+send$/i, "").trim();
      const rawBody = emailMatch[3]?.trim();
      const wantsSend =
        Boolean(emailMatch[4]) || /\band\s+send(?:\s+it)?$/i.test(trimmed) || /^send\s+/i.test(trimmed);
      const body = rawBody?.replace(/\s+and\s+send(?:\s+it)?$/i, "").trim();

      const inputRole = /(textfield|textarea|textbox|input|edit|combobox)/i;
      const toField = findNodeByHints(nodes, ["to", "recipient", "to field"], inputRole);
      const subjectField = findNodeByHints(nodes, ["subject", "subject line"], inputRole);
      const bodyField = findNodeByHints(nodes, ["body", "message", "content", "compose body"], inputRole);
      const sendBtn = findNodeByHints(nodes, ["send", "send email", "send message"], /(button|link)/i);
      const composeBtn = findNodeByHints(nodes, ["compose", "new message", "new email", "new mail"], /(button|link)/i);

      // If form isn't open yet, click Compose first
      if (!toField && !subjectField && !bodyField && composeBtn) {
        if (!stepAlreadyExecuted(previousSteps, (a) => a.type === "click" && a.axNodeId === composeBtn.id)) {
          const pt = centerOf(composeBtn);
          return finish([
            {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "left",
              clicks: 1,
              axNodeId: composeBtn.id,
              label: composeBtn.title,
              speed,
            },
          ]);
        }
      }

      const actions: AgentAction[] = [];

      const fillField = (field: AXNode | undefined, text: string | undefined) => {
        if (!field || !text) return;
        const alreadyTyped =
          field.value === text ||
          stepAlreadyExecuted(previousSteps, (a) => a.type === "type" && a.text === text);
        if (alreadyTyped) return;

        const pt = centerOf(field);
        actions.push(
          {
            type: "click",
            x: pt.x,
            y: pt.y,
            button: "left",
            clicks: 1,
            axNodeId: field.id,
            label: field.title,
            speed,
          },
          {
            type: "type",
            text,
            submit: false,
            axNodeId: field.id,
          },
        );
      };

      fillField(toField, recipient);
      fillField(subjectField, subject);
      fillField(bodyField, body);

      if (wantsSend && sendBtn) {
        const alreadySent = stepAlreadyExecuted(
          previousSteps,
          (a) => a.type === "click" && a.axNodeId === sendBtn.id,
        );
        if (!alreadySent) {
          const pt = centerOf(sendBtn);
          actions.push({
            type: "click",
            x: pt.x,
            y: pt.y,
            button: "left",
            clicks: 1,
            axNodeId: sendBtn.id,
            label: sendBtn.title,
            speed,
          });
        }
      }

      if (actions.length === 0) {
        return finish([
          {
            type: "done",
            summary: wantsSend
              ? `Composed and sent email to ${recipient}`
              : `Composed email draft to ${recipient}`,
          },
        ]);
      }

      // If batch fits within maxActions, execute all at once; otherwise keep click+type pairs atomic
      if (actions.length > maxActions) {
        let cut = maxActions;
        if (actions[cut - 1]?.type === "click" && actions[cut]?.type === "type") {
          cut = Math.max(1, cut - 1);
        }
        return finish(actions.slice(0, cut));
      }
      return finish(actions);
    }

    // 2. Add / create task workflow: "add task <title>" / "switch to tasks and add task <title>"
    const compoundTaskMatch = trimmed.match(
      /^(?:switch\s+to|open|go\s+to|focus)\s+(?:the\s+)?(.+?)\s+and\s+(?:add|create|new)\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)\s+["']?(.+?)["']?$/i,
    );
    const taskMatch =
      compoundTaskMatch ??
      trimmed.match(
        /^(?:add|create|new)\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)\s+["']?(.+?)["']?$/i,
      );
    if (taskMatch) {
      const switchTarget = compoundTaskMatch ? compoundTaskMatch[1].trim() : null;
      const taskTitle = (compoundTaskMatch ? compoundTaskMatch[2] : taskMatch[1]).trim();
      const inputRole = /(textfield|textarea|textbox|input|search|edit)/i;
      const taskInput =
        findNodeByHints(nodes, ["new task", "add task", "task", "todo", "title", "add item"], inputRole) ??
        nodes.find((n) => n.enabled && inputRole.test(n.role));
      const addBtn = findNodeByHints(nodes, ["add task", "add", "create", "save"], /(button|link)/i);

      const alreadyTyped = stepAlreadyExecuted(
        previousSteps,
        (a) => a.type === "type" && a.text === taskTitle,
      );
      const alreadyClickedAdd =
        addBtn &&
        stepAlreadyExecuted(previousSteps, (a) => a.type === "click" && a.axNodeId === addBtn.id);

      if (alreadyTyped && (!addBtn || alreadyClickedAdd)) {
        return finish([{ type: "done", summary: `Added task "${taskTitle}"` }]);
      }

      const actions: AgentAction[] = [];

      if (switchTarget) {
        const navInfo = resolveNavigationTarget(switchTarget);
        const alreadyOnRoute = navInfo.route
          ? isOnTargetRoute(snapshot.activeUrl, navInfo.route.route)
          : false;

        if (!alreadyOnRoute) {
          const navNode = findNodeByHints(
            nodes,
            navInfo.hints,
            /(tab|button|link|menu|item)/i,
          );
          const targetRouteUrl = navInfo.route
            ? buildKnownRouteUrl(snapshot.activeUrl, navInfo.route.slug)
            : null;
          const alreadyClickedNav = navNode
            ? stepAlreadyExecuted(
                previousSteps,
                (a) => a.type === "click" && a.axNodeId === navNode.id,
              )
            : false;
          const alreadyOpenedRoute = targetRouteUrl
            ? stepAlreadyExecuted(
                previousSteps,
                (a) => a.type === "open_url" && a.url === targetRouteUrl,
              )
            : false;

          if (navNode && !alreadyClickedNav) {
            const navPt = centerOf(navNode);
            return finish([
              {
                type: "click",
                x: navPt.x,
                y: navPt.y,
                button: "left",
                clicks: 1,
                axNodeId: navNode.id,
                label: navNode.title || switchTarget,
                speed,
              },
            ]);
          }

          if (targetRouteUrl && !alreadyOpenedRoute) {
            return finish([{ type: "open_url", url: targetRouteUrl }]);
          }

          if (
            !navNode &&
            !targetRouteUrl &&
            !stepAlreadyExecuted(previousSteps, (a) => a.type === "focus_app")
          ) {
            actions.push({ type: "focus_app", appName: switchTarget });
            if (!taskInput) {
              return finish(actions);
            }
          }
        }
      }

      if (taskInput) {
        if (!alreadyTyped) {
          const pt = centerOf(taskInput);
          actions.push(
            {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "left",
              clicks: 1,
              axNodeId: taskInput.id,
              label: taskInput.title,
              speed,
            },
            {
              type: "type",
              text: taskTitle,
              submit: !addBtn,
              axNodeId: taskInput.id,
            },
          );
        }
        if (addBtn && !alreadyClickedAdd) {
          const btnPt = centerOf(addBtn);
          actions.push({
            type: "click",
            x: btnPt.x,
            y: btnPt.y,
            button: "left",
            clicks: 1,
            axNodeId: addBtn.id,
            label: addBtn.title,
            speed,
          });
        }
        return finish(actions);
      }

      if (addBtn) {
        const pt = centerOf(addBtn);
        actions.push({
          type: "click",
          x: pt.x,
          y: pt.y,
          button: "left",
          clicks: 1,
          axNodeId: addBtn.id,
          label: addBtn.title,
          speed,
        });
        return finish(actions);
      }

      if (actions.length > 0) {
        return finish(actions);
      }
    }

    // 3. Type into field: "type <text> into <field> [and submit]"
    const typeIntoMatch = trimmed.match(
      /^(?:type|enter|write|input)\s+["']?(.+?)["']?\s+(?:into|in)\s+(?:the\s+)?["']?(.+?)["']?(?:\s+and\s+(submit|press\s+enter))?$/i,
    );
    if (typeIntoMatch) {
      const text = typeIntoMatch[1].trim();
      const fieldQuery = typeIntoMatch[2].replace(/\s+(?:field|input|box)$/i, "").trim();
      const submit = Boolean(typeIntoMatch[3]);

      if (stepAlreadyExecuted(previousSteps, (a) => a.type === "type" && a.text === text)) {
        return finish([{ type: "done", summary: `Typed "${text}" into ${fieldQuery}` }]);
      }

      const best = matchBestAxNode(fieldQuery, nodes);
      if (best) {
        const pt = centerOf(best.node);
        return finish([
          {
            type: "click",
            x: pt.x,
            y: pt.y,
            button: "left",
            clicks: 1,
            axNodeId: best.node.id,
            label: best.node.title,
            speed,
          },
          {
            type: "type",
            text,
            submit,
            axNodeId: best.node.id,
          },
        ]);
      }
      return finish([{ type: "type", text, submit }]);
    }

    // 4. Open URL
    const openUrlMatch = trimmed.match(/^(?:open\s+url|open|go\s+to|navigate\s+to)\s+(https?:\/\/\S+|[a-z0-9.-]+\.[a-z]{2,}\S*)$/i);
    if (openUrlMatch) {
      const rawUrl = openUrlMatch[1];
      const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      if (stepAlreadyExecuted(previousSteps, (a) => a.type === "open_url" && a.url === url)) {
        return finish([{ type: "done", summary: `Opened ${url}` }]);
      }
      return finish([{ type: "open_url", url }]);
    }

    // 5. Switch to / open / go to / focus app or known route
    const focusMatch = trimmed.match(
      /^(switch\s+to|focus|open\s+app|open|go\s+to|navigate\s+to)\s+(?:the\s+)?(.+)$/i,
    );
    if (focusMatch) {
      const verb = focusMatch[1].toLowerCase();
      const targetName = focusMatch[2].trim().replace(/[.!?]+$/, "");
      const navInfo = resolveNavigationTarget(targetName);

      if (navInfo.route) {
        if (isOnTargetRoute(snapshot.activeUrl, navInfo.route.route)) {
          return finish([{ type: "done", summary: `Already on ${navInfo.route.route}` }]);
        }

        const navNode = findNodeByHints(nodes, navInfo.hints, /(tab|button|link|menu|item)/i);
        const targetRouteUrl = buildKnownRouteUrl(snapshot.activeUrl, navInfo.route.slug);
        const alreadyClickedNav = navNode
          ? stepAlreadyExecuted(
              previousSteps,
              (a) => a.type === "click" && a.axNodeId === navNode.id,
            )
          : false;
        const alreadyOpenedRoute = targetRouteUrl
          ? stepAlreadyExecuted(
              previousSteps,
              (a) => a.type === "open_url" && a.url === targetRouteUrl,
            )
          : false;

        if (navNode && !alreadyClickedNav) {
          const navPt = centerOf(navNode);
          return finish([
            {
              type: "click",
              x: navPt.x,
              y: navPt.y,
              button: "left",
              clicks: 1,
              axNodeId: navNode.id,
              label: navNode.title || targetName,
              speed,
            },
          ]);
        }

        if (targetRouteUrl) {
          if (alreadyOpenedRoute) {
            return finish([{ type: "done", summary: `Opened ${targetRouteUrl}` }]);
          }
          return finish([{ type: "open_url", url: targetRouteUrl }]);
        }

        if (navNode && alreadyClickedNav) {
          return finish([{ type: "done", summary: `Opened ${navNode.title || targetName}` }]);
        }
      }

      if (verb === "switch to" || verb === "focus" || verb === "open app" || verb === "open") {
        // For bare "open <target>", prefer clicking a matching on-screen item before focusing an app.
        if (verb === "open" && nodes.length > 0) {
          const directTarget = matchBestAxNode(targetName, nodes);
          if (directTarget && directTarget.score >= 0.72) {
            if (
              stepAlreadyExecuted(
                previousSteps,
                (a) => a.type === "click" && a.axNodeId === directTarget.node.id,
              )
            ) {
              return finish([{ type: "done", summary: `Opened ${directTarget.node.title || targetName}` }]);
            }
            const pt = centerOf(directTarget.node);
            return finish([
              {
                type: "click",
                x: pt.x,
                y: pt.y,
                button: "left",
                clicks: 1,
                axNodeId: directTarget.node.id,
                label: directTarget.node.title || targetName,
                speed,
              },
            ]);
          }
        }
        if (stepAlreadyExecuted(previousSteps, (a) => a.type === "focus_app")) {
          return finish([{ type: "done", summary: `Focused ${targetName}` }]);
        }
        return finish([{ type: "focus_app", appName: targetName }]);
      }
    }

    // 6. Shell command: "run shell <cmd>"
    const shellMatch = trimmed.match(/^(?:run\s+shell|execute\s+shell|shell)\s+(.+)$/i);
    if (shellMatch) {
      const command = shellMatch[1].trim();
      if (stepAlreadyExecuted(previousSteps, (a) => a.type === "shell" && a.command === command)) {
        return finish([{ type: "done", summary: `Executed shell command` }]);
      }
      return finish([{ type: "shell", command }]);
    }

    // 7. Delete / remove workflow: "delete <target>"
    const deleteMatch = trimmed.match(/^(?:delete|remove|trash|erase)\s+(?:the\s+)?(.+)$/i);
    if (deleteMatch) {
      const target = deleteMatch[1].trim();
      const directDelete = matchBestAxNode(`delete ${target}`, nodes);
      const deleteBtn = findNodeByHints(nodes, ["delete", "remove", "trash"], /(button|menu|link)/i);

      const chosen = directDelete?.node ?? deleteBtn;
      if (chosen) {
        if (stepAlreadyExecuted(previousSteps, (a) => a.type === "click" && a.axNodeId === chosen.id)) {
          return finish([{ type: "done", summary: `Deleted ${target}` }]);
        }
        const actions: AgentAction[] = [];
        const itemNode = matchBestAxNode(target, nodes)?.node;
        if (
          itemNode &&
          itemNode.id !== chosen.id &&
          !stepAlreadyExecuted(previousSteps, (a) => a.type === "click" && a.axNodeId === itemNode.id)
        ) {
          const itemPt = centerOf(itemNode);
          actions.push({
            type: "click",
            x: itemPt.x,
            y: itemPt.y,
            button: "left",
            clicks: 1,
            axNodeId: itemNode.id,
            label: itemNode.title,
            speed,
          });
        }
        const delPt = centerOf(chosen);
        actions.push({
          type: "click",
          x: delPt.x,
          y: delPt.y,
          button: "left",
          clicks: 1,
          axNodeId: chosen.id,
          label: chosen.title || `Delete ${target}`,
          speed,
        });
        return finish(actions);
      }
    }

    // 8. Scroll
    const scrollMatch = trimmed.match(/^(?:please\s+)?scroll\s+(up|down|left|right)\b/i);
    if (scrollMatch) {
      if (previousSteps.length > 0) {
        return finish([{ type: "done", summary: `Scrolled ${scrollMatch[1]}` }]);
      }
      const dir = scrollMatch[1].toLowerCase();
      return finish([
        {
          type: "scroll",
          x: Math.round(snapshot.display.frame.x + snapshot.display.widthPoints / 2),
          y: Math.round(snapshot.display.frame.y + snapshot.display.heightPoints / 2),
          deltaX: dir === "left" ? -300 : dir === "right" ? 300 : 0,
          deltaY: dir === "up" ? -300 : dir === "down" ? 300 : 0,
        },
      ]);
    }

    // 9. Click / generic target match (NEVER run on visual/informational questions or when a cloud AI failed on a non-click phrase)
    const hasExplicitClickVerb =
      /^(?:please\s+)?(?:click|tap|press|select|hit|open|check)\s+/i.test(trimmed);
    const externalErrors = input.externalErrors ?? [];
    if (!isInformationalQuestion(trimmed) && (hasExplicitClickVerb || (externalErrors.length === 0 && trimmed.split(/\s+/).length <= 4))) {
      const clickTarget = trimmed
        .replace(/^(?:please\s+)?(?:click|tap|press|select|hit|open|check)\s+(?:on\s+)?(?:the\s+)?/i, "")
        .replace(/\s+(?:button|link|checkbox|tab|item)$/i, "")
        .trim();

      if (clickTarget && nodes.length > 0) {
        const best = matchBestAxNode(clickTarget, nodes);
        if (best && (hasExplicitClickVerb || best.score >= 0.85)) {
          if (stepAlreadyExecuted(previousSteps, (a) => a.type === "click" && a.axNodeId === best.node.id)) {
            return finish([{ type: "done", summary: `Clicked ${best.node.title || clickTarget}` }]);
          }
          const pt = centerOf(best.node);
          return finish([
            {
              type: "click",
              x: pt.x,
              y: pt.y,
              button: "left",
              clicks: 1,
              axNodeId: best.node.id,
              label: best.node.title || clickTarget,
              speed,
            },
          ]);
        }
      }
    }

    if (previousSteps.length > 0) {
      return finish([
        {
          type: "done",
          summary: `Completed ${previousSteps.length} step(s) for "${trimmed}"`,
        },
      ]);
    }

    const noTargetMessage =
      externalErrors.length > 0
        ? `Cloud AI provider error (${externalErrors[0]}), and no local UI target matched "${trimmed}" in ${snapshot.activeAppName || "the active window"}.`
        : `No matching UI target found for "${trimmed}" in ${snapshot.activeAppName || "the active window"}. Connect ChatGPT, OpenCode, or Claude in Menu Bar → Accounts (or start Local MLX) for full AI vision & clicking.`;
    return finish([
      {
        type: "speak",
        text: noTargetMessage,
      },
      {
        type: "done",
        summary: noTargetMessage,
      },
    ]);
  }
}

export class LocalMlxPlannerProvider implements PlannerProvider {
  readonly name = "local-mlx";
  readonly model: string;
  private readonly getBaseUrl: () => string | undefined;
  private readonly isEnabled: () => boolean;
  private readonly getModelName?: () => string | undefined;
  private readonly fetchFn: FetchLike;

  constructor(options: {
    getBaseUrl: () => string | undefined;
    isEnabled?: () => boolean;
    model?: string;
    getModelName?: () => string | undefined;
    fetchFn?: FetchLike;
  }) {
    this.getBaseUrl = options.getBaseUrl;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.model = options.model ?? "mage-vl-cowork-4b";
    this.getModelName = options.getModelName;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return this.isEnabled() && Boolean(this.getBaseUrl());
  }

  private resolveModel(): string {
    return this.getModelName?.() || this.model;
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const start = performance.now();
    const base = this.getBaseUrl()?.replace(/\/+$/, "");
    if (!base) throw new Error("LOCAL_MLX_URL is not configured");
    if (input.signal?.aborted) throw new Error("local-mlx plan aborted");

    const userContent: Array<Record<string, unknown>> = [
      { type: "text", text: formatPlannerPrompt(input) },
    ];
    if (input.snapshot.imageBase64) {
      const mime = input.snapshot.imageMimeType ?? "image/jpeg";
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:${mime};base64,${input.snapshot.imageBase64}`,
        },
      });
    }

    const activeModel = this.resolveModel();
    const body = {
      model: activeModel,
      temperature: 0.1,
      max_tokens: 512,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: PLANNER_SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
    };

    const response = await this.fetchFn(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new LocalMlxHttpError(
        response.status,
        `local-mlx HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`,
      );
    }

    const json = (await response.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
      actions?: unknown[];
      confidence?: number;
    };

    let parsedObj: Record<string, unknown>;
    let rawText: string;

    if (typeof json.choices?.[0]?.message?.content === "string") {
      rawText = json.choices[0].message.content;
      parsedObj = extractJsonObject(rawText);
    } else if (Array.isArray(json.actions)) {
      rawText = JSON.stringify(json);
      parsedObj = json as Record<string, unknown>;
    } else {
      rawText = '{"actions":[]}';
      parsedObj = { actions: [] };
    }

    const actions = parseValidatedActions(parsedObj.actions, input.maxActions ?? 5);
    const rawConfidence =
      typeof parsedObj.confidence === "number"
        ? parsedObj.confidence
        : typeof json.confidence === "number"
          ? json.confidence
          : undefined;
    const confidence =
      rawConfidence !== undefined && Number.isFinite(rawConfidence)
        ? Math.max(0, Math.min(1, rawConfidence))
        : undefined;

    return {
      actions,
      model: typeof json.model === "string" && json.model.trim() ? json.model : activeModel,
      provider: this.name,
      tier: "tier2_local_cua",
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      costUsdEstimate: 0,
      confidence,
      rawText,
    };
  }
}

export class PlannerProviderRouter {
  private readonly configManager: ConfigManager;
  private readonly escalationController?: LocalEscalationController;
  private readonly debugTelemetry?: DebugTelemetryCollector;
  private readonly localMlx: LocalMlxPlannerProvider;
  private readonly opencodeDeepSeek: DeepSeekPlannerProvider;
  private readonly directDeepSeek: DeepSeekPlannerProvider;
  private readonly fireworksDeepSeek: DeepSeekPlannerProvider;
  private readonly claudeCua: ClaudeComputerUsePlannerProvider;
  private readonly openaiSiwc: OpenAISiwcPlannerProvider;
  private readonly geminiCua: GeminiComputerUsePlannerProvider;
  private readonly localPlanner: LocalDeterministicPlannerProvider;

  constructor(
    configManager: ConfigManager,
    siwcClient: OpenAISiwcClient,
    fetchFn: FetchLike = fetch,
    escalationController?: LocalEscalationController,
    debugTelemetry?: DebugTelemetryCollector,
  ) {
    this.configManager = configManager;
    this.escalationController = escalationController;
    this.debugTelemetry = debugTelemetry;
    this.localMlx = new LocalMlxPlannerProvider({
      getBaseUrl: () => this.configManager.getSecrets().LOCAL_MLX_URL,
      isEnabled: () => {
        const cfg = this.configManager.getConfig();
        const url = this.configManager.getSecrets().LOCAL_MLX_URL;
        if (!cfg.localModelsEnabled || !url) return false;
        return this.escalationController ? this.escalationController.canUseLocalModels(url) : true;
      },
      getModelName: () => {
        if (!this.escalationController) return undefined;
        const loaded = this.escalationController.getStatus().mlxLoadedModels;
        return loaded.find((m) => /mage-vl|holo3|qwen3-vl-4b|gemma-4/i.test(m));
      },
      fetchFn,
    });
    this.opencodeDeepSeek = new DeepSeekPlannerProvider({
      transport: "opencode",
      getApiKey: () => this.configManager.getSecrets().OPENCODE_API_KEY,
      fetchFn,
    });
    this.directDeepSeek = new DeepSeekPlannerProvider({
      transport: "direct",
      getApiKey: () => this.configManager.getSecrets().DEEPSEEK_API_KEY,
      fetchFn,
    });
    this.fireworksDeepSeek = new DeepSeekPlannerProvider({
      transport: "fireworks",
      getApiKey: () => this.configManager.getSecrets().FIREWORKS_API_KEY,
      fetchFn,
    });
    this.claudeCua = new ClaudeComputerUsePlannerProvider({
      getApiKey: () => this.configManager.getSecrets().ANTHROPIC_API_KEY,
      fetchFn,
    });
    this.openaiSiwc = new OpenAISiwcPlannerProvider({
      siwcClient,
      getFallbackApiKey: () => this.configManager.getSecrets().OPENAI_API_KEY,
    });
    this.geminiCua = new GeminiComputerUsePlannerProvider({
      getApiKey: () => this.configManager.getSecrets().GEMINI_API_KEY,
      fetchFn,
    });
    this.localPlanner = new LocalDeterministicPlannerProvider();
  }

  getOrderedProviders(): PlannerProvider[] {
    const pref = this.configManager.getConfig().preferredPlannerProvider;
    const defaultOrder: PlannerProvider[] = [
      this.localMlx,
      this.opencodeDeepSeek,
      this.directDeepSeek,
      this.fireworksDeepSeek,
      this.claudeCua,
      this.openaiSiwc,
      this.geminiCua,
      this.localPlanner,
    ];

    if (pref === "auto") {
      return defaultOrder.filter((p) => p.isConfigured());
    }

    const map: Record<string, PlannerProvider> = {
      opencode: this.opencodeDeepSeek,
      deepseek: this.directDeepSeek,
      fireworks: this.fireworksDeepSeek,
      anthropic: this.claudeCua,
      "openai-siwc": this.openaiSiwc,
      gemini: this.geminiCua,
      "local-mlx": this.localMlx,
      "local-planner": this.localPlanner,
    };

    const chosen = map[pref];
    const ordered = chosen ? [chosen, ...defaultOrder.filter((p) => p !== chosen)] : defaultOrder;
    return ordered.filter((p) => p.isConfigured());
  }

  selectProvider(): PlannerProvider {
    return this.getOrderedProviders()[0] ?? this.localPlanner;
  }

  hasExternalPlanner(): boolean {
    return this.getOrderedProviders().some((p) => p.name !== "local-planner");
  }

  async plan(input: PlannerInput): Promise<PlannerResult> {
    const providers = this.getOrderedProviders();
    const externalErrors: string[] = [];
    for (const provider of providers) {
      if (input.signal?.aborted) {
        throw new Error("Plan aborted");
      }
      if (provider.name === "local-planner") {
        return this.localPlanner.plan(
          externalErrors.length > 0 ? { ...input, externalErrors } : input,
        );
      }
      try {
        const providerStart = performance.now();
        const result = await provider.plan(input);
        const providerDuration = Math.max(1, Math.round(performance.now() - providerStart));
        this.debugTelemetry?.record({
          kind: "provider.http",
          name: provider.name,
          status: result.actions.length > 0 ? "ok" : "warn",
          turnId: input.turnId,
          durationMs: providerDuration,
          attributes: {
            provider: provider.name,
            model: result.model,
            actionCount: result.actions.length,
            actionTypes: result.actions.map((a) => a.type),
            rawTextSnippet: result.rawText?.slice(0, 320),
          },
          error: result.actions.length === 0 ? "Provider returned 0 valid actions" : undefined,
        });
        if (provider.name === "local-mlx" && this.escalationController) {
          if (
            result.confidence !== undefined &&
            result.confidence < this.escalationController.getConfidenceThreshold()
          ) {
            this.escalationController.recordEscalation(
              `Local MLX planner confidence ${result.confidence.toFixed(2)} below threshold ${this.escalationController.getConfidenceThreshold().toFixed(2)}`,
            );
            continue;
          }
          if (result.actions.length === 0) {
            const fail = this.escalationController.recordLocalFailure(
              "Local MLX planner returned empty action list",
            );
            if (!fail.escalated) {
              this.escalationController.recordEscalation(
                "Local MLX planner returned empty action list",
              );
            }
            continue;
          }
          this.escalationController.recordLocalHit();
        }
        if (result.actions.length > 0) {
          return result;
        }
        const emptyReason = `${provider.name} returned no valid actions`;
        externalErrors.push(emptyReason);
        console.warn(`[openskydive:planner] ${emptyReason}`, result.rawText?.slice(0, 200) ?? "");
      } catch (err) {
        if (input.signal?.aborted) {
          throw err;
        }
        const reason = err instanceof Error ? err.message : String(err);
        const httpMatch = reason.match(/HTTP\s+(\d{3})/);
        this.debugTelemetry?.record({
          kind: "provider.http",
          name: provider.name,
          status: "error",
          turnId: input.turnId,
          attributes: {
            provider: provider.name,
            model: provider.model,
            httpStatus: httpMatch ? Number.parseInt(httpMatch[1], 10) : undefined,
          },
          error: reason,
        });
        if (provider.name === "local-mlx" && this.escalationController) {
          const fail = this.escalationController.recordLocalFailure(reason);
          if (!fail.escalated) {
            this.escalationController.recordEscalation(reason);
          }
        } else {
          externalErrors.push(reason);
          console.error(`[openskydive:planner] ${provider.name} failed:`, reason);
        }
        // Fall through cleanly to next configured planner
      }
    }
    if (input.signal?.aborted) {
      throw new Error("Plan aborted");
    }
    return this.localPlanner.plan(
      externalErrors.length > 0 ? { ...input, externalErrors } : input,
    );
  }
}
