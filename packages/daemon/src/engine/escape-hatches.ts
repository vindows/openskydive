import { execFileSync, spawn } from "node:child_process";

const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Strictly escapes untrusted text for inclusion inside an AppleScript double-quoted string.
 * Prevents breaking out of string literals or injecting AppleScript statements.
 */
export function escapeAppleScriptString(input: string): string {
  // Strip NUL bytes and unsafe ASCII control characters (preserve tab, LF, CR for explicit escaping)
  const sanitized = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return sanitized
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

function sanitizeSingleLine(input: string): string {
  return input.replace(/[\r\n\u0000-\u001F\u007F]+/g, " ").trim();
}

export interface NewMailDraftParams {
  to: string;
  subject: string;
  body: string;
}

export class EscapeHatchRegistry {
  focusAppScript(appName: string): string {
    const cleaned = sanitizeSingleLine(appName);
    if (!cleaned) {
      throw new Error("App name must be a non-empty string");
    }
    const safeName = escapeAppleScriptString(cleaned);
    return `tell application "${safeName}" to activate`;
  }

  newMailDraftScript(params: NewMailDraftParams): string {
    const cleanedTo = sanitizeSingleLine(params.to);
    if (!cleanedTo) {
      throw new Error("Recipient address must be a non-empty string");
    }
    const safeTo = escapeAppleScriptString(cleanedTo);
    const safeSubject = escapeAppleScriptString(sanitizeSingleLine(params.subject));
    const safeBody = escapeAppleScriptString(params.body);

    return [
      'tell application "Mail"',
      `  set newMessage to make new outgoing message with properties {subject:"${safeSubject}", content:"${safeBody}", visible:true}`,
      "  tell newMessage",
      `    make new to recipient at end of to recipients with properties {address:"${safeTo}"}`,
      "  end tell",
      "  activate",
      "end tell",
    ].join("\n");
  }

  openUrlScript(rawUrl: string): string {
    const cleaned = sanitizeSingleLine(rawUrl);
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error(`Invalid URL: "${cleaned}"`);
    }
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      throw new Error(`Disallowed URL protocol: "${parsed.protocol}"`);
    }
    const safeUrl = escapeAppleScriptString(parsed.toString());
    return `open location "${safeUrl}"`;
  }

  runShortcutScript(shortcutName: string, inputText?: string): string {
    const cleanedName = sanitizeSingleLine(shortcutName);
    if (!cleanedName) {
      throw new Error("Shortcut name must be a non-empty string");
    }
    const safeName = escapeAppleScriptString(cleanedName);
    if (inputText !== undefined) {
      const safeInput = escapeAppleScriptString(inputText);
      return `tell application "Shortcuts Events" to run shortcut "${safeName}" with input "${safeInput}"`;
    }
    return `tell application "Shortcuts Events" to run shortcut "${safeName}"`;
  }

  listTemplates(): string[] {
    return ["focusAppScript", "newMailDraftScript", "openUrlScript", "runShortcutScript"];
  }
}

export const CLAUDE_CLI_COMPLIANCE_NOTE =
  "Invokes only the unmodified official `claude` CLI binary found on PATH, never reads ~/.claude/.credentials.json, and strips ANTHROPIC_API_KEY from child env in subscription mode.";

export interface ClaudeCliStatus {
  available: boolean;
  binaryPath: string | null;
  subscriptionMode: boolean;
  complianceNote: string;
}

export interface ClaudeCliWorkerOptions {
  subscriptionMode?: boolean;
  defaultTimeoutMs?: number;
  binaryResolver?: () => string | null;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface ClaudeCliRunOptions {
  timeoutMs?: number;
  subscriptionMode?: boolean;
}

export interface ClaudeCliRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  events: unknown[];
  timedOut: boolean;
  aborted: boolean;
  latencyMs: number;
}

export function buildSanitizedClaudeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { subscriptionMode?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const subscriptionMode = options.subscriptionMode ?? true;
  if (subscriptionMode) {
    delete env.ANTHROPIC_API_KEY;
  }
  return env;
}

function defaultResolveClaudeBinary(): string | null {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const output = execFileSync(cmd, ["claude"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    const firstLine = output.split(/\r?\n/)[0]?.trim();
    return firstLine && firstLine.length > 0 ? firstLine : null;
  } catch {
    return null;
  }
}

export class ClaudeCliWorker {
  private readonly subscriptionMode: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly binaryResolver: () => string | null;
  private readonly baseEnv?: NodeJS.ProcessEnv;

  constructor(options: ClaudeCliWorkerOptions = {}) {
    this.subscriptionMode = options.subscriptionMode ?? true;
    this.defaultTimeoutMs = Math.max(1000, options.defaultTimeoutMs ?? 120_000);
    this.binaryResolver = options.binaryResolver ?? defaultResolveClaudeBinary;
    this.baseEnv = options.baseEnv;
  }

  getStatus(): ClaudeCliStatus {
    const binaryPath = this.binaryResolver();
    return {
      available: binaryPath !== null,
      binaryPath,
      subscriptionMode: this.subscriptionMode,
      complianceNote: CLAUDE_CLI_COMPLIANCE_NOTE,
    };
  }

  buildChildEnv(subscriptionMode = this.subscriptionMode): NodeJS.ProcessEnv {
    return buildSanitizedClaudeEnv(this.baseEnv ?? process.env, { subscriptionMode });
  }

  async runSubtask(
    prompt: string,
    cwd: string = process.cwd(),
    signal?: AbortSignal,
    options: ClaudeCliRunOptions = {},
  ): Promise<ClaudeCliRunResult> {
    const start = performance.now();
    const binaryPath = this.binaryResolver();
    if (!binaryPath) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "Official `claude` CLI binary not found on PATH",
        events: [],
        timedOut: false,
        aborted: false,
        latencyMs: Math.max(1, Math.round(performance.now() - start)),
      };
    }

    if (signal?.aborted) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "Subtask aborted before launch",
        events: [],
        timedOut: false,
        aborted: true,
        latencyMs: Math.max(1, Math.round(performance.now() - start)),
      };
    }

    const useSubscription = options.subscriptionMode ?? this.subscriptionMode;
    const timeoutMs = Math.max(100, options.timeoutMs ?? this.defaultTimeoutMs);
    const childEnv = this.buildChildEnv(useSubscription);

    return new Promise<ClaudeCliRunResult>((resolve) => {
      const child = spawn(binaryPath, ["-p", prompt, "--output-format", "stream-json"], {
        cwd,
        env: childEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const terminateChild = () => {
        if (child.killed) return;
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (!child.killed) {
            child.kill("SIGKILL");
          }
        }, 1500);
        killTimer.unref?.();
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      const finish = (exitCode: number | null, errMessage?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }

        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = [Buffer.concat(stderrChunks).toString("utf-8"), errMessage ?? ""]
          .filter(Boolean)
          .join("\n")
          .trim();

        const events: unknown[] = [];
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            events.push(JSON.parse(trimmed));
          } catch {
            // Non-JSON diagnostic line; preserve in raw stdout
          }
        }

        resolve({
          ok: !timedOut && !aborted && exitCode === 0,
          exitCode,
          stdout,
          stderr,
          events,
          timedOut,
          aborted,
          latencyMs: Math.max(1, Math.round(performance.now() - start)),
        });
      };

      child.once("error", (err) => finish(null, err.message));
      child.once("close", (code) => finish(code));
    });
  }
}
