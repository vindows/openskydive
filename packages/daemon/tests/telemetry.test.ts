import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigManager, loadConfigFromEnv } from "../src/config.js";
import { createDaemonServer, type DaemonServerInstance } from "../src/server.js";
import {
  DebugTelemetryCollector,
  redactSensitiveString,
} from "../src/telemetry/debug-telemetry.js";

describe("Debug Telemetry & Trace Layer", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("persists redacted JSONL spans, computes provider stats, and wipes cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openskydive-tel-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const traceFile = join(dir, "traces.jsonl");

    const otlpFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    const collector = new DebugTelemetryCollector({
      enabled: true,
      filePath: traceFile,
      otlpEndpoint: "http://127.0.0.1:4318",
      fetchFn: otlpFetch,
    });

    collector.record({
      kind: "turn.start",
      name: "submitInstruction",
      turnId: 7,
      attributes: {
        instruction: "What do you see on the screen?",
        activeAppName: "Cursor",
        apiKey: "oc_supersecret123456",
        imageBase64: "AAAA",
      },
    });
    collector.record({
      kind: "provider.http",
      name: "opencode-go-deepseek-flash",
      status: "error",
      turnId: 7,
      durationMs: 145,
      attributes: {
        provider: "opencode-go-deepseek-flash",
        httpStatus: 401,
      },
      error: "Bearer oc_secret999999 failed with HTTP 401",
    });

    await collector.flush();

    const raw = await readFile(traceFile, "utf8");
    expect(raw).not.toContain("oc_supersecret123456");
    expect(raw).not.toContain("oc_secret999999");
    expect(raw).toContain("[REDACTED]");
    expect(raw).toContain("imageBase64Bytes");

    const summary = collector.getSummary();
    expect(summary.errorCount).toBe(1);
    expect(summary.providerStats["opencode-go-deepseek-flash"]).toMatchObject({
      attempts: 1,
      errors: 1,
      lastStatus: 401,
    });
    expect(summary.recentTurns[0]).toMatchObject({
      turnId: 7,
      instruction: "What do you see on the screen?",
      activeApp: "Cursor",
      errorCount: 1,
    });
    expect(otlpFetch).toHaveBeenCalled();
    expect(otlpFetch.mock.calls[0][0]).toBe("http://127.0.0.1:4318/v1/traces");

    expect(redactSensitiveString("Authorization: Bearer sk-abc1234567890xyz")).toBe(
      "Authorization: Bearer [REDACTED]",
    );

    await collector.clear();
    expect(collector.getEvents()).toHaveLength(0);
  });

  it("exposes /api/telemetry/traces, /api/telemetry/summary, /api/telemetry/ingest, and DELETE wipe", async () => {
    const server: DaemonServerInstance = await createDaemonServer({
      host: "127.0.0.1",
      port: 0,
      telemetryFilePath: null,
      configManager: new ConfigManager(
        loadConfigFromEnv({}, { secrets: { OPENCODE_API_KEY: "Bearer oc_test_key" } }),
      ),
    });
    cleanups.push(() => server.close());

    // Confirm Bearer prefix was automatically stripped from secret
    expect(server.configManager.getSecrets().OPENCODE_API_KEY).toBe("oc_test_key");

    const ingestRes = await fetch(`${server.url}/api/telemetry/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "macos",
        kind: "macos.permissions",
        name: "socket_connected",
        attributes: { screenRecording: "granted", accessibility: "granted" },
      }),
    });
    expect(ingestRes.status).toBe(200);

    const summaryRes = await fetch(`${server.url}/api/telemetry/summary`);
    const summaryJson = (await summaryRes.json()) as {
      ok: boolean;
      recentClientEvents: Array<{ kind: string }>;
    };
    expect(summaryJson.ok).toBe(true);
    expect(summaryJson.recentClientEvents.some((e) => e.kind === "macos.permissions")).toBe(true);

    const delRes = await fetch(`${server.url}/api/telemetry/traces`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const afterRes = await fetch(`${server.url}/api/telemetry/traces`);
    const afterJson = (await afterRes.json()) as { count: number };
    expect(afterJson.count).toBe(0);
  });
});
