import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike } from "./decision.js";

export const OPENAI_SIWC_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_SIWC_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_SIWC_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_SIWC_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_SIWC_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state: string;
  nonce: string;
}

export interface SiwcTokens {
  accessToken: string;
  refreshToken?: string;
  clientId?: string;
  expiresAtMs: number;
  tokenType: string;
  scope?: string;
}

export interface SiwcAuthFlowStart {
  authorizeUrl: string;
  state: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export interface SiwcPendingSession {
  pkce: PkcePair;
  redirectUri: string;
  clientId: string;
  createdAtMs: number;
}

export function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateCodeVerifier(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

export function computeCodeChallenge(codeVerifier: string): string {
  const hash = createHash("sha256").update(codeVerifier, "ascii").digest();
  return base64UrlEncode(hash);
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = generateCodeVerifier(32);
  const codeChallenge = computeCodeChallenge(codeVerifier);
  const state = base64UrlEncode(randomBytes(24));
  const nonce = base64UrlEncode(randomBytes(24));
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
    nonce,
  };
}

const VALID_SIWC_HOST_ID_REGEX =
  /^(?:urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:[A-Za-z0-9._:-]+|did:key:[A-Za-z0-9._:-]+)$/i;

let cachedDefaultExtAgentHostId: string | null = null;

function resolveDefaultExtAgentHostId(): string {
  const fromEnv = process.env.OPENAI_SIWC_HOST_ID?.trim();
  if (fromEnv && VALID_SIWC_HOST_ID_REGEX.test(fromEnv)) {
    return fromEnv;
  }
  if (!cachedDefaultExtAgentHostId) {
    cachedDefaultExtAgentHostId = `urn:uuid:${randomUUID().toLowerCase()}`;
  }
  return cachedDefaultExtAgentHostId;
}

export function buildSiwcAuthorizeUrl(params: {
  redirectUri: string;
  codeChallenge: string;
  state: string;
  nonce?: string;
  clientId?: string;
  extAgentHostId?: string;
  agentNameHint?: string;
  resource?: string;
  scope?: string;
}): string {
  const clientId = params.clientId ?? OPENAI_SIWC_CLIENT_ID;
  const candidateHostId = params.extAgentHostId?.trim();
  const hostId =
    candidateHostId && VALID_SIWC_HOST_ID_REGEX.test(candidateHostId)
      ? candidateHostId
      : resolveDefaultExtAgentHostId();

  const url = new URL(OPENAI_SIWC_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("ext_agent_host_id", hostId);
  if (clientId === OPENAI_SIWC_CLIENT_ID) {
    url.searchParams.set("agent_name_hint", params.agentNameHint ?? "OpenSkydive");
  }
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce ?? base64UrlEncode(randomBytes(16)));
  url.searchParams.set("resource", params.resource ?? OPENAI_SIWC_RESOURCE);
  url.searchParams.set("scope", params.scope ?? OPENAI_SIWC_SCOPES);
  return url.toString();
}

export interface LoopbackCallbackHandle {
  port: number;
  redirectUri: string;
  waitForCallback: () => Promise<{ code: string; state: string; clientId?: string }>;
  close: () => Promise<void>;
}

export async function startLoopbackCallbackServer(
  options: { port?: number; timeoutMs?: number } = {},
): Promise<LoopbackCallbackHandle> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  let resolveCb!: (value: { code: string; state: string; clientId?: string }) => void;
  let rejectCb!: (reason?: unknown) => void;
  let settled = false;

  const callbackPromise = new Promise<{ code: string; state: string; clientId?: string }>(
    (resolve, reject) => {
      resolveCb = resolve;
      rejectCb = reject;
    },
  );

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/auth/callback" && reqUrl.pathname !== "/oauth/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");
    const clientId = reqUrl.searchParams.get("client_id") ?? undefined;
    const error = reqUrl.searchParams.get("error");

    if (error) {
      res.writeHead(400, { "Content-Type": "text/html" });
      res.end("<h1>Sign in failed</h1><p>You may close this tab.</p>");
      if (!settled) {
        settled = true;
        rejectCb(new Error(`OAuth callback error: ${error}`));
      }
      return;
    }

    if (!code || !state) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing code or state");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>OpenSkydive Signed In</h1><p>You may close this window and return to OpenSkydive.</p>");

    if (!settled) {
      settled = true;
      resolveCb({ code, state, clientId });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${address.port}/auth/callback`;

  const close = async () => {
    if (!server.listening) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCb(new Error("OAuth loopback callback timed out"));
      void close();
    }
  }, timeoutMs);
  timer.unref?.();

  const waitForCallback = async () => {
    try {
      return await callbackPromise;
    } finally {
      clearTimeout(timer);
      await close();
    }
  };

  return {
    port: address.port,
    redirectUri,
    waitForCallback,
    close,
  };
}

export interface OpenAISiwcClientOptions {
  clientId?: string;
  tokenUrl?: string;
  responsesUrl?: string;
  fetchFn?: FetchLike;
  initialTokens?: SiwcTokens;
  now?: () => number;
}

export class OpenAISiwcClient {
  private clientId: string;
  private readonly tokenUrl: string;
  private readonly responsesUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;

  private tokens: SiwcTokens | null;
  private refreshInFlight: Promise<SiwcTokens> | null = null;
  private pendingSessions = new Map<string, SiwcPendingSession>();
  private activeLoopback: LoopbackCallbackHandle | null = null;

  constructor(options: OpenAISiwcClientOptions = {}) {
    this.clientId =
      options.clientId ??
      options.initialTokens?.clientId ??
      OPENAI_SIWC_CLIENT_ID;
    this.tokenUrl = options.tokenUrl ?? OPENAI_SIWC_TOKEN_URL;
    this.responsesUrl = options.responsesUrl ?? OPENAI_RESPONSES_URL;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.tokens = options.initialTokens ? { ...options.initialTokens } : null;
  }

  isAuthenticated(): boolean {
    return Boolean(this.tokens?.accessToken || this.tokens?.refreshToken);
  }

  getTokenStatus(): { authenticated: boolean; hasRefreshToken: boolean; expiresAtMs: number | null } {
    return {
      authenticated: Boolean(this.tokens?.accessToken || this.tokens?.refreshToken),
      hasRefreshToken: Boolean(this.tokens?.refreshToken),
      expiresAtMs: this.tokens?.expiresAtMs ?? null,
    };
  }

  setTokens(tokens: SiwcTokens | null): void {
    this.tokens = tokens ? { ...tokens } : null;
    if (tokens?.clientId && tokens.clientId !== OPENAI_SIWC_CLIENT_ID) {
      this.clientId = tokens.clientId;
    } else if (!tokens) {
      this.clientId = OPENAI_SIWC_CLIENT_ID;
    }
  }

  hydrateFromTokens(params: {
    accessToken?: string;
    refreshToken?: string;
    clientId?: string;
    expiresAtMs?: number;
  }): boolean {
    const accessToken = params.accessToken?.trim() || "";
    const refreshToken = params.refreshToken?.trim() || undefined;
    const clientId = params.clientId?.trim() || undefined;
    if (clientId && clientId !== OPENAI_SIWC_CLIENT_ID) {
      this.clientId = clientId;
    }
    if (!accessToken && !refreshToken) {
      return false;
    }
    const defaultExpiresAtMs = accessToken ? this.now() + 3600 * 1000 : 0;
    this.tokens = {
      accessToken,
      refreshToken,
      clientId: this.clientId !== OPENAI_SIWC_CLIENT_ID ? this.clientId : undefined,
      expiresAtMs: params.expiresAtMs ?? defaultExpiresAtMs,
      tokenType: "Bearer",
    };
    return true;
  }

  async startAuthFlow(options: { listenLoopback?: boolean; port?: number } = {}): Promise<SiwcAuthFlowStart> {
    if (this.activeLoopback) {
      await this.activeLoopback.close();
      this.activeLoopback = null;
    }

    const pkce = generatePkcePair();
    let redirectUri = `http://127.0.0.1:${options.port ?? 1455}/auth/callback`;

    if (options.listenLoopback !== false) {
      const loopback = await startLoopbackCallbackServer({ port: options.port ?? 0 });
      this.activeLoopback = loopback;
      redirectUri = loopback.redirectUri;

      // Handle callback in background without crashing daemon on timeout/cancel
      void loopback
        .waitForCallback()
        .then(async ({ code, state, clientId }) => {
          await this.exchangeCode(code, state, clientId);
        })
        .catch(() => {
          // Callback timed out or server closed
        })
        .finally(() => {
          if (this.activeLoopback === loopback) {
            this.activeLoopback = null;
          }
        });
    }

    this.pendingSessions.set(pkce.state, {
      pkce,
      redirectUri,
      clientId: this.clientId,
      createdAtMs: this.now(),
    });

    const authorizeUrl = buildSiwcAuthorizeUrl({
      redirectUri,
      codeChallenge: pkce.codeChallenge,
      state: pkce.state,
      nonce: pkce.nonce,
      clientId: this.clientId,
    });

    return {
      authorizeUrl,
      state: pkce.state,
      redirectUri,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: "S256",
    };
  }

  async close(): Promise<void> {
    if (this.activeLoopback) {
      await this.activeLoopback.close();
      this.activeLoopback = null;
    }
  }

  async exchangeCode(code: string, state: string, issuedClientId?: string): Promise<SiwcTokens> {
    const session = this.pendingSessions.get(state);
    if (!session) {
      throw new Error("Unknown or expired OAuth state parameter");
    }
    this.pendingSessions.delete(state);

    const effectiveClientId =
      issuedClientId && issuedClientId.trim().length > 0
        ? issuedClientId.trim()
        : session.clientId;
    if (effectiveClientId && effectiveClientId !== OPENAI_SIWC_CLIENT_ID) {
      this.clientId = effectiveClientId;
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: effectiveClientId,
      code,
      redirect_uri: session.redirectUri,
      code_verifier: session.pkce.codeVerifier,
      resource: OPENAI_SIWC_RESOURCE,
    });

    const response = await this.fetchFn(this.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "openskydive/0.1",
      },
      body: body.toString(),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`SIWC token exchange HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const json = (await response.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
    };

    const tokens: SiwcTokens = {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      clientId: effectiveClientId !== OPENAI_SIWC_CLIENT_ID ? effectiveClientId : undefined,
      expiresAtMs: this.now() + (json.expires_in ?? 3600) * 1000,
      tokenType: json.token_type ?? "Bearer",
      scope: json.scope,
    };

    this.tokens = tokens;
    return tokens;
  }

  /**
   * Serialized rotating refresh token manager: ensures concurrent callers share a single
   * refresh request so single-use rotating refresh tokens are never double-spent.
   */
  async refreshAccessToken(): Promise<SiwcTokens> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const currentRefreshToken = this.tokens?.refreshToken;
    if (!currentRefreshToken) {
      throw new Error("No SIWC refresh token available");
    }

    this.refreshInFlight = (async () => {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.clientId,
        refresh_token: currentRefreshToken,
        resource: OPENAI_SIWC_RESOURCE,
      });

      const response = await this.fetchFn(this.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "openskydive/0.1",
        },
        body: body.toString(),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`SIWC token refresh HTTP ${response.status}: ${text.slice(0, 200)}`);
      }

      const json = (await response.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        scope?: string;
      };

      const rotated: SiwcTokens = {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? currentRefreshToken,
        expiresAtMs: this.now() + (json.expires_in ?? 3600) * 1000,
        tokenType: json.token_type ?? "Bearer",
        scope: json.scope ?? this.tokens?.scope,
      };

      this.tokens = rotated;
      return rotated;
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  async getValidAccessToken(fallbackApiKey?: string): Promise<string> {
    if (this.tokens) {
      const skewMs = 30_000;
      if (this.now() + skewMs < this.tokens.expiresAtMs) {
        return this.tokens.accessToken;
      }
      if (this.tokens.refreshToken) {
        const refreshed = await this.refreshAccessToken();
        return refreshed.accessToken;
      }
      return this.tokens.accessToken;
    }

    if (fallbackApiKey) {
      return fallbackApiKey;
    }

    throw new Error("OpenAI SIWC is not authenticated and no OPENAI_API_KEY is configured");
  }

  async callResponsesApi(params: {
    model: string;
    input: unknown;
    instructions?: string;
    fallbackApiKey?: string;
    signal?: AbortSignal;
  }): Promise<{ text: string; rawEvents: unknown[] }> {
    if (params.signal?.aborted) {
      throw new Error("OpenAI Responses request aborted");
    }
    const accessToken = await this.getValidAccessToken(params.fallbackApiKey);

    if (params.signal?.aborted) {
      throw new Error("OpenAI Responses request aborted");
    }

    const response = await this.fetchFn(this.responsesUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
        "User-Agent": "openskydive/0.1",
      },
      body: JSON.stringify({
        model: params.model,
        instructions: params.instructions,
        input: params.input,
        store: false,
        stream: true,
      }),
      signal: params.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`OpenAI Responses HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const bodyText = await response.text();

    if (contentType.includes("text/event-stream") || bodyText.startsWith("event:") || bodyText.startsWith("data:")) {
      const rawEvents: unknown[] = [];
      let textAccumulator = "";

      for (const line of bodyText.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const evt = JSON.parse(payload) as Record<string, unknown>;
          rawEvents.push(evt);
          if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
            textAccumulator += evt.delta;
          } else if (evt.type === "response.output_text.done" && typeof evt.text === "string" && !textAccumulator) {
            textAccumulator = evt.text;
          } else if (evt.type === "response.completed" && !textAccumulator) {
            const resp = evt.response as { output_text?: string } | undefined;
            if (resp?.output_text) textAccumulator = resp.output_text;
          }
        } catch {
          // Ignore malformed SSE fragment
        }
      }

      return { text: textAccumulator, rawEvents };
    }

    const json = JSON.parse(bodyText) as {
      output_text?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
    };
    const extracted =
      json.output_text ??
      json.output?.[0]?.content?.map((c) => c.text ?? "").join("") ??
      "";
    return { text: extracted, rawEvents: [json] };
  }
}
