import { pathToFileURL } from "node:url";
import { loadConfigFromEnv } from "./config.js";
import { createDaemonServer } from "./server.js";

export * from "./config.js";
export * from "./engine/annotations.js";
export * from "./engine/escape-hatches.js";
export * from "./engine/frame-stream.js";
export * from "./engine/local-escalation.js";
export * from "./engine/macro-compiler.js";
export * from "./engine/tier0.js";
export * from "./engine/safety.js";
export * from "./engine/orchestrator.js";
export * from "./engine/voice-stream.js";
export * from "./providers/decision.js";
export * from "./providers/openai-siwc.js";
export * from "./providers/planner.js";
export * from "./server.js";

async function main(): Promise<void> {
  const config = loadConfigFromEnv();
  const instance = await createDaemonServer({
    host: config.host,
    port: config.port,
    config,
  });

  const publicCfg = instance.configManager.getPublicConfig();
  const configuredProviders = Object.entries(publicCfg.providers)
    .filter(([, v]) => v.configured)
    .map(([k]) => k);

  console.log(
    `[openskydive-daemon] Listening on ${instance.url} (ws: ${instance.wsUrl}) | providers: ${
      configuredProviders.length > 0 ? configuredProviders.join(", ") : "local-only"
    }`,
  );

  const shutdown = async (signalName: string) => {
    console.log(`[openskydive-daemon] Received ${signalName}, shutting down...`);
    await instance.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void main().catch((err) => {
    console.error("[openskydive-daemon] Fatal startup error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
