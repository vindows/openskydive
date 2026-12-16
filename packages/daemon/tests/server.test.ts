import type { DaemonToClientMessage, ScreenSnapshot } from "@openskydive/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createDaemonServer, type DaemonServerInstance } from "../src/server.js";

function makeSnapshot(): ScreenSnapshot {
  return {
    frameId: "ws-frame-1",
    timestampMs: Date.now(),
    display: {
      id: "main",
      widthPoints: 1280,
      heightPoints: 800,
      scaleFactor: 1,
      frame: { x: 0, y: 0, width: 1280, height: 800 },
      isCursorScreen: true,
    },
    activeAppBundleId: "com.openskydive.demo",
    activeAppName: "Demo App",
    activeWindowTitle: "Main Window",
    imageMimeType: "image/jpeg",
    redactedBundles: [],
    settled: true,
    axNodes: [
      {
        id: "btn-save",
        role: "AXButton",
        title: "Save Draft",
        enabled: true,
        focused: false,
        bounds: { x: 200, y: 200, width: 100, height: 36 },
        actions: ["AXPress"],
        source: "ax",
      },
      {
        id: "btn-send",
        role: "AXButton",
        title: "Send",
        enabled: true,
        focused: false,
        bounds: { x: 350, y: 200, width: 80, height: 36 },
        actions: ["AXPress"],
        source: "ax",
      },
    ],
  };
}

function connectWs(url: string): Promise<{ ws: WebSocket; messages: DaemonToClientMessage[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: DaemonToClientMessage[] = [];
    ws.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString("utf-8")) as DaemonToClientMessage);
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });
}

async function waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Daemon HTTP + WebSocket server (ephemeral port 0)", () => {
  let daemon: DaemonServerInstance | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
  });

  it("exposes REST endpoints and never leaks secret API keys in /api/config", async () => {
    daemon = await createDaemonServer({ port: 0, host: "127.0.0.1" });
    expect(daemon.port).toBeGreaterThan(0);

    const health = await fetch(`${daemon.url}/health`).then((r) => r.json());
    expect(health).toMatchObject({
      ok: true,
      service: "@openskydive/daemon",
      version: "0.1.0",
    });

    // Update API key via POST /api/config
    const secretVal = "sk-super-secret-do-not-leak-999";
    const postRes = await fetch(`${daemon.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cursorSpeed: "instant",
        keys: { OPENCODE_API_KEY: secretVal },
      }),
    });
    const postText = await postRes.text();
    expect(postRes.status).toBe(200);
    expect(postText).not.toContain(secretVal);

    const cfgJson = JSON.parse(postText) as {
      cursorSpeed: string;
      providers: { opencode: { configured: boolean }; deepseek: { configured: boolean } };
    };
    expect(cfgJson.cursorSpeed).toBe("instant");
    expect(cfgJson.providers.opencode.configured).toBe(true);
    expect(cfgJson.providers.deepseek.configured).toBe(false);

    // GET /api/config must also never expose raw secrets
    const getText = await fetch(`${daemon.url}/api/config`).then((r) => r.text());
    expect(getText).not.toContain(secretVal);

    // POST /api/siwc/start returns PKCE S256 authorizeUrl without leaking codeVerifier
    const siwcRes = await fetch(`${daemon.url}/api/siwc/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listenLoopback: false }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(siwcRes.ok).toBe(true);
    expect(String(siwcRes.authorizeUrl)).toContain("https://auth.openai.com/api/accounts/authorize");
    expect(siwcRes.codeChallengeMethod).toBe("S256");
    expect(siwcRes.codeVerifier).toBeUndefined();
  });

  it("routes execute_actions strictly to actuator WS client while broadcasting status, confirmation, and telemetry to all clients", async () => {
    daemon = await createDaemonServer({ port: 0, host: "127.0.0.1" });

    const actuator = await connectWs(`${daemon.wsUrl}`);
    const consoleClient = await connectWs(`${daemon.wsUrl}?role=console`);

    // First client sending frame_update becomes the active actuator
    actuator.ws.send(JSON.stringify({ type: "frame_update", snapshot: makeSnapshot() }));

    await waitFor(async () => {
      const st = (await fetch(`${daemon!.url}/api/status`).then((r) => r.json())) as {
        hasActuator: boolean;
      };
      return st.hasActuator ? true : undefined;
    });

    // Actuator automatically replies to execute_actions with action_result
    actuator.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as DaemonToClientMessage;
      if (msg.type === "execute_actions") {
        actuator.ws.send(
          JSON.stringify({
            type: "action_result",
            turnId: msg.turnId,
            actionIndex: 0,
            ok: true,
          }),
        );
      }
    });

    // 1. Safe Tier 0 click via REST /api/instruct?wait=true
    const safeTurnRes = await fetch(`${daemon.url}/api/instruct?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "click Save Draft" }),
    }).then((r) => r.json() as Promise<{ ok: boolean; turn: { status: string; stepsExecuted: number } }>);

    expect(safeTurnRes.ok).toBe(true);
    expect(safeTurnRes.turn.status).toBe("completed");
    expect(safeTurnRes.turn.stepsExecuted).toBe(1);

    // Actuator received execute_actions; consoleClient did NOT receive execute_actions
    expect(actuator.messages.some((m) => m.type === "execute_actions")).toBe(true);
    expect(consoleClient.messages.some((m) => m.type === "execute_actions")).toBe(false);

    // Both clients received telemetry and turn_completed broadcasts
    expect(consoleClient.messages.some((m) => m.type === "telemetry")).toBe(true);
    expect(consoleClient.messages.some((m) => m.type === "turn_completed")).toBe(true);

    // 2. High-risk action ("click Send") pauses for confirmation broadcast to console, approved via REST /api/confirm
    const sendTurnPromise = fetch(`${daemon.url}/api/instruct?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "click Send" }),
    }).then((r) => r.json() as Promise<{ ok: boolean; turn: { status: string; stepsExecuted: number } }>);

    const confirmMsg = await waitFor(() =>
      consoleClient.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "request_confirmation" }> =>
          m.type === "request_confirmation",
      ),
    );

    const confirmRes = await fetch(`${daemon.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmationId: confirmMsg.confirmation.confirmationId,
        approved: true,
        currentActiveAppBundleId: "com.openskydive.demo",
        currentActiveWindowTitle: "Main Window",
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; resolved: boolean }>);

    expect(confirmRes.ok).toBe(true);
    expect(confirmRes.resolved).toBe(true);

    const sendTurn = await sendTurnPromise;
    expect(sendTurn.turn.status).toBe("completed");
    expect(sendTurn.turn.stepsExecuted).toBe(1);

    // Verify telemetry & snapshot endpoints reflect the executed turns
    const telemetry = (await fetch(`${daemon.url}/api/telemetry`).then((r) => r.json())) as {
      steps: unknown[];
      turns: unknown[];
    };
    expect(telemetry.turns.length).toBeGreaterThanOrEqual(2);
    expect(telemetry.steps.length).toBeGreaterThanOrEqual(2);

    const snapshotRes = (await fetch(`${daemon.url}/api/snapshot`).then((r) => r.json())) as {
      ok: boolean;
      snapshot: ScreenSnapshot;
    };
    expect(snapshotRes.ok).toBe(true);
    expect(snapshotRes.snapshot.frameId).toBe("ws-frame-1");

    actuator.ws.close();
    consoleClient.ws.close();
  });

  it("handles ?role= and register messages, relays redacted frame_update on connect/frame/action_result, and forwards speak to actuator", async () => {
    daemon = await createDaemonServer({ port: 0, host: "127.0.0.1" });

    // Actuator connects with ?role=actuator
    const actuator = await connectWs(`${daemon.wsUrl}?role=actuator`);
    const consoleA = await connectWs(`${daemon.wsUrl}?role=console`);

    // 1. Actuator sends frame_update -> consoleA receives frame_update; actuator does not
    actuator.ws.send(JSON.stringify({ type: "frame_update", snapshot: makeSnapshot() }));
    const frameOnA = await waitFor(() =>
      consoleA.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "frame_update" }> =>
          m.type === "frame_update" && m.snapshot.frameId === "ws-frame-1",
      ),
    );
    expect(frameOnA.snapshot.activeAppName).toBe("Demo App");
    expect(actuator.messages.some((m) => m.type === "frame_update")).toBe(false);

    // 2. Late-joining consoleB with ?role=console immediately receives latest snapshot on connect
    const consoleB = await connectWs(`${daemon.wsUrl}?role=console`);
    const initialFrameB = await waitFor(() =>
      consoleB.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "frame_update" }> =>
          m.type === "frame_update" && m.snapshot.frameId === "ws-frame-1",
      ),
    );
    expect(initialFrameB.snapshot.frameId).toBe("ws-frame-1");

    // 3. Unknown client sending {"type":"register","role":"console"} receives latest snapshot
    const consoleC = await connectWs(`${daemon.wsUrl}`);
    consoleC.ws.send(JSON.stringify({ type: "register", role: "console" }));
    const registeredFrameC = await waitFor(() =>
      consoleC.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "frame_update" }> =>
          m.type === "frame_update" && m.snapshot.frameId === "ws-frame-1",
      ),
    );
    expect(registeredFrameC.snapshot.frameId).toBe("ws-frame-1");

    // 4. Privacy blackout snapshot sent via frame_update is redacted before relay to consoles
    actuator.ws.send(
      JSON.stringify({
        type: "frame_update",
        snapshot: {
          ...makeSnapshot(),
          frameId: "ws-frame-secret",
          activeAppBundleId: "com.1password.1password",
          activeAppName: "1Password",
          activeWindowTitle: "Master Vault",
          imageBase64: "c2VjcmV0LWltYWdl",
        },
      }),
    );
    const redactedFrame = await waitFor(() =>
      consoleA.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "frame_update" }> =>
          m.type === "frame_update" && m.snapshot.frameId === "ws-frame-secret",
      ),
    );
    expect(redactedFrame.snapshot.imageBase64).toBeUndefined();
    expect(redactedFrame.snapshot.axNodes).toEqual([]);
    expect(redactedFrame.snapshot.activeWindowTitle).toBe("[REDACTED]");
    expect(redactedFrame.snapshot.redactedBundles).toContain("com.1password.1password");

    // Restore normal snapshot for speak + action_result.snapshotAfter tests
    actuator.ws.send(
      JSON.stringify({
        type: "frame_update",
        snapshot: { ...makeSnapshot(), frameId: "ws-frame-normal" },
      }),
    );
    await waitFor(() =>
      consoleA.messages.find(
        (m) => m.type === "frame_update" && m.snapshot.frameId === "ws-frame-normal",
      ),
    );

    // 5. Forward speak action to actuator and relay redacted action_result.snapshotAfter to consoles
    const receivedActionTypes: string[] = [];
    actuator.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as DaemonToClientMessage;
      if (msg.type === "execute_actions") {
        for (const a of msg.actions) receivedActionTypes.push(a.type);
        actuator.ws.send(
          JSON.stringify({
            type: "action_result",
            turnId: msg.turnId,
            actionIndex: 0,
            ok: true,
            snapshotAfter: {
              ...makeSnapshot(),
              frameId: "ws-frame-after-speak",
              activeAppBundleId: "com.apple.keychainaccess",
              activeAppName: "Keychain Access",
              activeWindowTitle: "Login Keychain",
              imageBase64: "c2VjcmV0LWFmdGVy",
            },
          }),
        );
      }
    });

    const speakTurn = (await fetch(`${daemon.url}/api/instruct?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "what is on my screen?" }),
    }).then((r) => r.json())) as { ok: boolean; turn: { status: string; stepsExecuted: number } };

    expect(speakTurn.ok).toBe(true);
    expect(speakTurn.turn.status).toBe("completed");
    expect(receivedActionTypes).toContain("speak");

    const afterFrame = await waitFor(() =>
      consoleA.messages.find(
        (m): m is Extract<DaemonToClientMessage, { type: "frame_update" }> =>
          m.type === "frame_update" && m.snapshot.frameId === "ws-frame-after-speak",
      ),
    );
    expect(afterFrame.snapshot.imageBase64).toBeUndefined();
    expect(afterFrame.snapshot.activeWindowTitle).toBe("[REDACTED]");
    expect(afterFrame.snapshot.redactedBundles).toContain("com.apple.keychainaccess");

    actuator.ws.close();
    consoleA.ws.close();
    consoleB.ws.close();
    consoleC.ws.close();
  });

  it("hydrates OpenAISiwcClient from env tokens at startup and accepts all Web Console config fields", async () => {
    const { loadConfigFromEnv } = await import("../src/config.js");
    const envConfig = loadConfigFromEnv({
      OPENAI_SIWC_ACCESS_TOKEN: "siwc-access-secret-123",
      OPENAI_SIWC_REFRESH_TOKEN: "siwc-refresh-secret-456",
    });

    daemon = await createDaemonServer({ port: 0, host: "127.0.0.1", config: envConfig });

    expect(daemon.siwcClient.isAuthenticated()).toBe(true);
    const status = (await fetch(`${daemon.url}/api/status`).then((r) => r.json())) as {
      siwc: { authenticated: boolean; hasRefreshToken: boolean };
    };
    expect(status.siwc.authenticated).toBe(true);
    expect(status.siwc.hasRefreshToken).toBe(true);

    // Ensure SIWC tokens are never leaked in /api/config
    const initialCfgText = await fetch(`${daemon.url}/api/config`).then((r) => r.text());
    expect(initialCfgText).not.toContain("siwc-access-secret-123");
    expect(initialCfgText).not.toContain("siwc-refresh-secret-456");

    // POST /api/config with every field used by the Web Console
    const updateRes = await fetch(`${daemon.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        OPENCODE_API_KEY: "oc-k",
        TYPESAFE_API_KEY: "ts-k",
        DEEPSEEK_API_KEY: "ds-k",
        FIREWORKS_API_KEY: "fw-k",
        ANTHROPIC_API_KEY: "ant-k",
        GEMINI_API_KEY: "gm-k",
        OPENAI_API_KEY: "oa-k",
        LOCAL_MLX_URL: "http://127.0.0.1:8080",
        privacyBlackoutBundles: ["com.1password.1password"],
        privacyBlackoutKeywords: ["vault"],
        localModelsEnabled: false,
        cursorSpeed: "balanced",
        preferredDecisionProvider: "typesafe",
        preferredPlannerProvider: "deepseek",
        requireConfirmationForModerateRisk: true,
      }),
    });

    const updateText = await updateRes.text();
    expect(updateRes.status).toBe(200);
    expect(updateText).not.toContain("oc-k");
    expect(updateText).not.toContain("ts-k");
    expect(updateText).not.toContain("ds-k");

    const updated = JSON.parse(updateText) as {
      cursorSpeed: string;
      localModelsEnabled: boolean;
      preferredDecisionProvider: string;
      preferredPlannerProvider: string;
      requireConfirmationForModerateRisk: boolean;
      privacyBlackoutBundles: string[];
      privacyBlackoutKeywords: string[];
      providers: Record<string, { configured: boolean; url?: string | null }>;
    };
    expect(updated.cursorSpeed).toBe("balanced");
    expect(updated.localModelsEnabled).toBe(false);
    expect(updated.preferredDecisionProvider).toBe("typesafe");
    expect(updated.preferredPlannerProvider).toBe("deepseek");
    expect(updated.requireConfirmationForModerateRisk).toBe(true);
    expect(updated.privacyBlackoutBundles).toEqual(["com.1password.1password"]);
    expect(updated.privacyBlackoutKeywords).toEqual(["vault"]);
    expect(updated.providers.opencode.configured).toBe(true);
    expect(updated.providers.typesafe.configured).toBe(true);
    expect(updated.providers.deepseek.configured).toBe(true);
    expect(updated.providers.fireworks.configured).toBe(true);
    expect(updated.providers.anthropic.configured).toBe(true);
    expect(updated.providers.gemini.configured).toBe(true);
    expect(updated.providers.openai.configured).toBe(true);
    expect(updated.providers.openaiSiwc.configured).toBe(true);
    expect(updated.providers.localMlx.configured).toBe(true);
    expect(updated.providers.localMlx.url).toBe("http://127.0.0.1:8080");
  });
});
