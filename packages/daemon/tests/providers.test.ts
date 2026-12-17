import { createHash } from "node:crypto";
import type { ScreenSnapshot } from "@openskydive/protocol";
import { describe, expect, it, vi } from "vitest";
import { ConfigManager, loadConfigFromEnv } from "../src/config.js";
import {
  DecisionProviderRouter,
  GeminiDecisionProvider,
  LocalHeuristicDecisionProvider,
  OpenAIDecisionProvider,
  OpenCodeQuotaClient,
  TypeSafeDecisionProvider,
} from "../src/providers/decision.js";
import {
  OpenAISiwcClient,
  base64UrlEncode,
  computeCodeChallenge,
  generatePkcePair,
} from "../src/providers/openai-siwc.js";
import {
  ClaudeComputerUsePlannerProvider,
  DeepSeekPlannerProvider,
  GeminiComputerUsePlannerProvider,
  LocalDeterministicPlannerProvider,
  PlannerProviderRouter,
  scaleGeminiNormalizedPoint,
  toGlobalDisplayPoint,
} from "../src/providers/planner.js";

function makeSnapshot(withImage = true): ScreenSnapshot {
  return {
    frameId: "frame-p1",
    timestampMs: Date.now(),
    display: {
      id: "main",
      widthPoints: 1920,
      heightPoints: 1080,
      scaleFactor: 1,
      frame: { x: 0, y: 0, width: 1920, height: 1080 },
      isCursorScreen: true,
    },
    activeAppBundleId: "com.apple.mail",
    activeAppName: "Mail",
    activeWindowTitle: "Compose",
    imageBase64: withImage ? "iVBORw0KGgoAAAANSUhEUg==" : undefined,
    imageMimeType: "image/jpeg",
    redactedBundles: [],
    settled: true,
    axNodes: [
      {
        id: "to-input",
        role: "AXTextField",
        title: "To",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 100, width: 400, height: 30 },
        actions: [],
        source: "ax",
      },
      {
        id: "subject-input",
        role: "AXTextField",
        title: "Subject",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 150, width: 400, height: 30 },
        actions: [],
        source: "ax",
      },
      {
        id: "body-input",
        role: "AXTextArea",
        title: "Body",
        enabled: true,
        focused: false,
        bounds: { x: 100, y: 200, width: 400, height: 200 },
        actions: [],
        source: "ax",
      },
      {
        id: "send-btn",
        role: "AXButton",
        title: "Send",
        enabled: true,
        focused: false,
        bounds: { x: 520, y: 420, width: 80, height: 32 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("Decision Providers & Router", () => {
  it("TypeSafe jev-1.14 sets TypeSafe-Danger-Zone-Images header with images and pairs box with noul", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        answers: [
          { type: "noul", noul: 0.92, confidence: 0.92 },
          { type: "box", box: { top: 100, bottom: 132, left: 500, right: 580 }, confidence: 0.89 },
        ],
      }),
    );

    const provider = new TypeSafeDecisionProvider({
      apiKey: "ts-test-key",
      fetchFn: mockFetch,
    });

    const ans = await provider.ask(
      { type: "box", instructions: "Locate the Send button" },
      { snapshot: makeSnapshot(true), sessionId: "sess-1" },
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    const headers = init?.headers as Record<string, string>;
    expect(headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
    expect(headers["Authorization"]).toBe("Bearer ts-test-key");

    const parsedBody = JSON.parse(String(init?.body)) as {
      model: string;
      questions: Array<{ type: string }>;
    };
    expect(parsedBody.model).toBe("jev-1.14");
    expect(parsedBody.questions.map((q) => q.type)).toEqual(["noul", "box"]);

    expect(ans.type).toBe("box");
    expect(ans.box).toEqual({ top: 100, bottom: 132, left: 500, right: 580 });
    expect(ans.confidence).toBeCloseTo(0.89, 2);

    // When paired noul existence check < 0.5, box must be omitted
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        answers: [
          { type: "noul", noul: 0.12, confidence: 0.88 },
          { type: "box", box: { top: 1, bottom: 2, left: 3, right: 4 }, confidence: 0.9 },
        ],
      }),
    );
    const missingAns = await provider.ask(
      { type: "box", instructions: "Locate nonexistent button" },
      { snapshot: makeSnapshot(false) },
    );
    const [, init2] = mockFetch.mock.calls[1];
    expect((init2?.headers as Record<string, string>)["TypeSafe-Danger-Zone-Images"]).toBeUndefined();
    expect(missingAns.box).toBeUndefined();
    expect(missingAns.confidence).toBeLessThan(0.5);
  });

  it("OpenCode Go routes with x-opencode-session header and fetches quota usage", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          answers: [{ type: "noul", noul: 0.87, confidence: 0.87 }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          plan: "go",
          remaining_credits: 420,
          limit_credits: 1000,
        }),
      );

    const openCodeJev = new TypeSafeDecisionProvider({
      apiKey: "oc-secret",
      useOpenCodeGo: true,
      fetchFn: mockFetch,
    });

    await openCodeJev.ask(
      { type: "noul", instructions: "Is UI settled?" },
      { snapshot: makeSnapshot(false), sessionId: "turn-99" },
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://opencode.ai/inference/go/systemone/v1/systemone");
    const headers = init?.headers as Record<string, string>;
    expect(headers["x-opencode-session"]).toBe("turn-99");
    expect(headers["User-Agent"]).toBe("openskydive/0.1");

    const quotaClient = new OpenCodeQuotaClient({
      getApiKey: () => "oc-secret",
      fetchFn: mockFetch,
    });
    const usage = await quotaClient.getUsage();
    expect(usage.ok).toBe(true);
    expect(usage.usage).toMatchObject({ remaining_credits: 420 });
    expect(mockFetch.mock.calls[1][0]).toBe("https://opencode.ai/inference/go/v1/usage");
  });

  it("supports Gemini decision and OpenAI gpt-6-luna-decision + router priority", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          answer: { type: "noul", noul: 0.91, confidence: 0.91 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ score: 8.5, confidence: 0.85 }) }] } },
          ],
        }),
      );

    const openaiDec = new OpenAIDecisionProvider({
      getApiKey: () => "sk-openai",
      useOpenCodeGo: true,
      fetchFn: mockFetch,
    });
    const oAns = await openaiDec.ask(
      { type: "noul", instructions: "Done?" },
      { sessionId: "s-1" },
    );
    expect(oAns.noul).toBeCloseTo(0.91);
    expect(mockFetch.mock.calls[0][0]).toBe("https://opencode.ai/inference/go/openai/v1/decisions");

    const geminiDec = new GeminiDecisionProvider({
      getApiKey: () => "gm-key",
      fetchFn: mockFetch,
    });
    const gAns = await geminiDec.ask(
      { type: "score", instructions: "Rate match", min: 0, max: 10 },
      {},
    );
    expect(gAns.score).toBe(8.5);

    const cm = new ConfigManager(
      loadConfigFromEnv({}, { secrets: { TYPESAFE_API_KEY: "ts-k", OPENAI_API_KEY: "oa-k" } }),
    );
    const router = new DecisionProviderRouter(cm, mockFetch);
    expect(router.getOrderedProviders().map((p) => p.name)).toEqual([
      "typesafe-jev",
      "openai-gpt-6-luna-decision",
      "local-heuristic",
    ]);

    const local = new LocalHeuristicDecisionProvider();
    const reflex = await local.reflex({ instruction: "click Send", snapshot: makeSnapshot(false) });
    expect(reflex.provider).toBe("local-heuristic");
    expect(reflex.latencyMs).toBeLessThan(20);
    expect(reflex.selectedAxNodeId).toBe("send-btn");
    expect(reflex.needsConfirmation).toBeGreaterThan(0.8);
  });
});

describe("Planner Providers & OpenAI SIWC", () => {
  it("DeepSeek V4.1 Flash sends vision payload, non-thinking mode, and OpenCode Go headers", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                actions: [
                  { type: "click", x: 300, y: 115, button: "left", clicks: 1 },
                  { type: "type", text: "alice@example.com", submit: false },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 600, completion_tokens: 80 },
      }),
    );

    const planner = new DeepSeekPlannerProvider({
      transport: "opencode",
      getApiKey: () => "oc-key",
      fetchFn: mockFetch,
    });

    const result = await planner.plan({
      instruction: "Type alice@example.com into To",
      snapshot: makeSnapshot(true),
      sessionId: "turn-42",
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    const headers = init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe("openskydive/0.1");
    expect(headers["x-opencode-session"]).toBe("turn-42");

    const body = JSON.parse(String(init?.body)) as {
      model: string;
      thinking: { type: string };
      messages: Array<{ role: string; content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    expect(body.model).toBe("deepseek-v4.1-flash");
    expect(body.thinking).toEqual({ type: "disabled" });
    const imgPart = body.messages[1].content.find((p) => p.type === "image_url");
    expect(imgPart?.image_url?.url).toContain("data:image/jpeg;base64,");

    expect(result.actions).toHaveLength(2);
    expect(result.actions[0].type).toBe("click");
    expect(result.actions[1].type).toBe("type");
  });

  it("OpenCode planner falls back from Go to Console pay-as-you-go and router surfaces real API errors", async () => {
    const fallbackFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "Go plan required" }, 403))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  actions: [{ type: "speak", text: "Done via OpenCode Console" }],
                }),
              },
            },
          ],
        }),
      );

    const openCodePlanner = new DeepSeekPlannerProvider({
      transport: "opencode",
      getApiKey: () => "oc-payg-key",
      fetchFn: fallbackFetch,
    });

    const fallbackResult = await openCodePlanner.plan({
      instruction: "Tell me what is on screen",
      snapshot: makeSnapshot(true),
      sessionId: "turn-99",
    });

    expect(fallbackFetch).toHaveBeenCalledTimes(2);
    expect(fallbackFetch.mock.calls[0][0]).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    expect(fallbackFetch.mock.calls[1][0]).toBe(
      "https://opencode.ai/inference/openai/v1/chat/completions",
    );
    expect(fallbackResult.actions[0]).toMatchObject({
      type: "speak",
      text: "Done via OpenCode Console",
    });

    const failingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: "invalid_api_key" }, 401));
    const cm = new ConfigManager(
      loadConfigFromEnv({}, { secrets: { OPENCODE_API_KEY: "oc-bad-key" } }),
    );
    const siwc = new OpenAISiwcClient({ fetchFn: failingFetch });
    const router = new PlannerProviderRouter(cm, siwc, failingFetch);

    const errPlan = await router.plan({
      instruction: "Explain the chart on screen",
      snapshot: makeSnapshot(true),
    });

    const speakAction = errPlan.actions.find((a) => a.type === "speak");
    expect(speakAction?.type).toBe("speak");
    if (speakAction?.type === "speak") {
      expect(speakAction.text).toContain("HTTP 401");
      expect(speakAction.text).not.toContain("Connect ChatGPT, OpenCode, or Claude");
    }
  });

  it("auto-routes OpenRouter sk-or- keys in OPENCODE_API_KEY and falls back to openrouter/free on HTTP 402", async () => {
    const orFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: "Insufficient credits", code: 402 } }, 402),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
          choices: [
            {
              message: {
                content:
                  '{"actions":[{"type":"speak","text":"I see a browser window."},{"type":"done","summary":"Described screen."}]',
              },
            },
          ],
        }),
      );

    const planner = new DeepSeekPlannerProvider({
      transport: "opencode",
      getApiKey: () => "sk-or-v1-testkey123",
      fetchFn: orFetch,
    });

    const result = await planner.plan({
      instruction: "What do you see on the screen?",
      snapshot: makeSnapshot(true),
      sessionId: "turn-or-1",
    });

    expect(orFetch).toHaveBeenCalledTimes(2);
    expect(orFetch.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(orFetch.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    const firstBody = JSON.parse(String(orFetch.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(orFetch.mock.calls[1][1]?.body));
    expect(firstBody.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(secondBody.model).toBe("openrouter/free");
    expect(result.provider).toBe("openrouter");
    expect(result.costUsdEstimate).toBe(0);
    expect(result.actions[0]).toMatchObject({ type: "speak", text: "I see a browser window." });

    const orDecision = new TypeSafeDecisionProvider({
      getApiKey: () => "sk-or-v1-testkey123",
      useOpenCodeGo: true,
      fetchFn: orFetch,
    });
    expect(orDecision.isConfigured()).toBe(false);
  });

  it("Claude Computer Use sends computer_toolset_20260801 & browser_toolset_20260801 and parses batched tool_use", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        content: [
          {
            type: "tool_use",
            id: "tu_1",
            name: "computer",
            input: { action: "left_click", coordinate: [300, 115] },
          },
          {
            type: "tool_use",
            id: "tu_2",
            name: "computer",
            input: { action: "type", text: "Hello Claude" },
          },
        ],
        usage: { input_tokens: 900, output_tokens: 120 },
      }),
    );

    const claude = new ClaudeComputerUsePlannerProvider({
      getApiKey: () => "sk-ant-test",
      model: "claude-haiku-5-5",
      fetchFn: mockFetch,
    });

    const result = await claude.plan({
      instruction: "Click and type",
      snapshot: makeSnapshot(true),
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      tools: Array<{ type: string; name: string }>;
    };
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.tools.map((t) => t.type)).toEqual([
      "computer_toolset_20260801",
      "browser_toolset_20260801",
    ]);
    expect(result.actions).toEqual([
      { type: "click", x: 300, y: 115, button: "left", clicks: 1, speed: "fast" },
      { type: "type", text: "Hello Claude", submit: false },
    ]);
  });

  it("Gemini Computer Use scales 0-999 grid to display pixels, sets store:false, and maps safety_decision", async () => {
    const snap = makeSnapshot(true);
    const scaled = scaleGeminiNormalizedPoint(500, 500, snap.display);
    expect(scaled).toEqual({ x: 961, y: 541 });

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: "click_at",
                    args: {
                      x: 999,
                      y: 0,
                      safety_decision: "require_confirmation",
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
    );

    const gemini = new GeminiComputerUsePlannerProvider({
      getApiKey: () => "gm-test-key",
      fetchFn: mockFetch,
    });

    const result = await gemini.plan({
      instruction: "Click top right",
      snapshot: snap,
    });

    const [, init] = mockFetch.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as { store: boolean };
    expect(body.store).toBe(false);
    expect(result.requiresConfirmation).toBe(true);
    expect(result.actions[0]).toMatchObject({
      type: "click",
      x: 1920,
      y: 0,
    });
  });

  it("OpenAI SIWC computes valid PKCE S256 verifier/challenge, serializes rotating refresh tokens, and parses SSE responses", async () => {
    const pair = generatePkcePair();
    const expectedChallenge = base64UrlEncode(
      createHash("sha256").update(pair.codeVerifier, "ascii").digest(),
    );
    expect(pair.codeChallengeMethod).toBe("S256");
    expect(pair.codeChallenge).toBe(expectedChallenge);
    expect(computeCodeChallenge(pair.codeVerifier)).toBe(expectedChallenge);

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 15));
        return jsonResponse({
          access_token: "access-rotated-2",
          refresh_token: "refresh-rotated-2",
          expires_in: 3600,
        });
      })
      .mockResolvedValueOnce(
        new Response(
          [
            `event: response.output_text.delta`,
            `data: {"type":"response.output_text.delta","delta":"{\\"actions\\":[{\\"type\\":\\"done\\",\\"summary\\":\\"ok\\"}]}"}`,
            ``,
            `data: [DONE]`,
          ].join("\n"),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );

    const siwc = new OpenAISiwcClient({
      fetchFn: mockFetch,
      initialTokens: {
        accessToken: "expired-access",
        refreshToken: "refresh-1",
        expiresAtMs: Date.now() - 10_000,
        tokenType: "Bearer",
      },
    });

    const flow = await siwc.startAuthFlow({ listenLoopback: false });
    const parsedUrl = new URL(flow.authorizeUrl);
    expect(parsedUrl.origin + parsedUrl.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(parsedUrl.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(parsedUrl.searchParams.get("ext_agent_host_id")).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(parsedUrl.searchParams.get("agent_name_hint")).toBe("OpenSkydive");
    expect(parsedUrl.searchParams.get("nonce")).toBeTruthy();
    expect(parsedUrl.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(parsedUrl.searchParams.get("redirect_uri")).toContain("/auth/callback");
    expect(parsedUrl.searchParams.get("resource")).toBe("https://api.openai.com/v1");
    expect(parsedUrl.searchParams.get("code_challenge_method")).toBe("S256");

    // Verify dynamic registration callback saves and exchanges issued oaiapp_... client_id (not dynamic_agent_client)
    const exchangeFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: "siwc-live-access",
          refresh_token: "siwc-live-refresh",
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const freshSiwc = new OpenAISiwcClient({ fetchFn: exchangeFetch });
    const freshFlow = await freshSiwc.startAuthFlow({ listenLoopback: false });
    const exchanged = await freshSiwc.exchangeCode("auth-code-123", freshFlow.state, "oaiapp_issued_xyz");
    expect(exchanged.clientId).toBe("oaiapp_issued_xyz");
    expect(exchangeFetch).toHaveBeenCalledTimes(1);
    const [exUrl, exInit] = exchangeFetch.mock.calls[0];
    expect(exUrl).toBe("https://auth.openai.com/api/accounts/oauth/token");
    expect(String(exInit?.body)).toContain("client_id=oaiapp_issued_xyz");
    expect(String(exInit?.body)).not.toContain("dynamic_agent_client");

    // Two concurrent token requests must serialize into a single refresh call
    const [t1, t2] = await Promise.all([siwc.getValidAccessToken(), siwc.getValidAccessToken()]);
    expect(t1).toBe("access-rotated-2");
    expect(t2).toBe("access-rotated-2");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const resp = await siwc.callResponsesApi({
      model: "gpt-5.4-mini",
      input: "test",
    });
    expect(resp.text).toContain('"summary":"ok"');
    const [respUrl, respInit] = mockFetch.mock.calls[1];
    expect(respUrl).toBe("https://api.openai.com/v1/responses");
    const respBody = JSON.parse(String(respInit?.body)) as { store: boolean; stream: boolean };
    expect(respBody.store).toBe(false);
    expect(respBody.stream).toBe(true);
  });

  it("Local Deterministic Planner decomposes compose email into batched AX actions", async () => {
    const planner = new LocalDeterministicPlannerProvider();
    const res = await planner.plan({
      instruction:
        "compose email to alice@example.com subject Launch Update body All green and send",
      snapshot: makeSnapshot(false),
      maxActions: 8,
    });

    expect(res.provider).toBe("local-planner");
    expect(res.actions.map((a) => a.type)).toEqual([
      "click",
      "type",
      "click",
      "type",
      "click",
      "type",
      "click",
    ]);
    expect(res.actions[6]).toMatchObject({ type: "click", axNodeId: "send-btn" });
  });

  it("Local Deterministic Planner emits 5+ actions for multi-step /canvas shapes and terminates cleanly", async () => {
    const planner = new LocalDeterministicPlannerProvider();
    const canvasSnap = {
      ...makeSnapshot(false),
      activeUrl: "http://127.0.0.1:4800/canvas",
      axNodes: [],
    };

    const res = await planner.plan({
      instruction: "Click multi-step canvas shapes",
      snapshot: canvasSnap,
    });

    expect(res.provider).toBe("local-planner");
    expect(res.actions.length).toBeGreaterThanOrEqual(5);
    expect(res.actions.some((a) => a.type === "wait")).toBe(true);
    expect(res.actions.filter((a) => a.type === "click").length).toBeGreaterThanOrEqual(3);

    // Once all planned clicks have executed, planner emits done
    const executedClicks = res.actions
      .filter((a) => a.type === "click")
      .map((action, stepIndex) => ({
        turnId: 1,
        stepIndex,
        tier: "tier2_local_cua" as const,
        provider: "local-planner",
        model: "deterministic-ax-planner-v1",
        latencyMs: 1,
        costUsdEstimate: 0,
        action,
        status: "executed" as const,
        timestampMs: Date.now(),
      }));

    const doneRes = await planner.plan({
      instruction: "Click multi-step canvas shapes",
      snapshot: canvasSnap,
      previousSteps: executedClicks,
    });
    expect(doneRes.actions).toHaveLength(1);
    expect(doneRes.actions[0].type).toBe("done");
  });

  it("Local Deterministic Planner handles natural scroll, bare open <app>, and spoken guidance on miss", async () => {
    const planner = new LocalDeterministicPlannerProvider();
    const snap = makeSnapshot(false);

    const scrollRes = await planner.plan({
      instruction: "please scroll down a bit",
      snapshot: snap,
    });
    expect(scrollRes.actions[0]).toMatchObject({ type: "scroll", deltaY: 300 });

    const openAppRes = await planner.plan({
      instruction: "open Safari",
      snapshot: snap,
    });
    expect(openAppRes.actions[0]).toMatchObject({ type: "focus_app", appName: "Safari" });

    const missRes = await planner.plan({
      instruction: "frobnicate the quantum widget",
      snapshot: snap,
    });
    expect(missRes.actions.map((a) => a.type)).toEqual(["speak", "done"]);
    expect(missRes.actions[0]).toMatchObject({
      type: "speak",
      text: expect.stringContaining("No matching UI target found"),
    });
  });

  it("PlannerProviderRouter.hasExternalPlanner tracks live ConfigManager secret updates", () => {
    const cm = new ConfigManager(loadConfigFromEnv({}, { secrets: {} }));
    const router = new PlannerProviderRouter(cm, new OpenAISiwcClient({ fetchFn: vi.fn() }));
    expect(router.hasExternalPlanner()).toBe(false);

    cm.update({ keys: { ANTHROPIC_API_KEY: "sk-ant-test" } });
    expect(router.hasExternalPlanner()).toBe(true);

    cm.update({ keys: { ANTHROPIC_API_KEY: "" } });
    expect(router.hasExternalPlanner()).toBe(false);
  });

  it("toGlobalDisplayPoint offsets secondary-display local coordinates into global macOS coordinates", () => {
    const secondDisplay = {
      id: "ext-2",
      widthPoints: 1920,
      heightPoints: 1080,
      scaleFactor: 2,
      frame: { x: 1512, y: 0, width: 1920, height: 1080 },
      isCursorScreen: false,
    };
    expect(toGlobalDisplayPoint(240, 80, secondDisplay)).toEqual({ x: 1752, y: 80 });
    // Already-global coordinates on display 2 stay untouched
    expect(toGlobalDisplayPoint(2100, 80, secondDisplay)).toEqual({ x: 2100, y: 80 });
  });
});
