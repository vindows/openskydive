import { createHash } from "node:crypto";
import type {
  AXNode,
  AgentAction,
  ConfirmationRequest,
  Point,
  SafetyDecision,
  ScreenSnapshot,
} from "@openskydive/protocol";
import {
  DEFAULT_PRIVACY_BLACKOUT_BUNDLES,
  DEFAULT_PRIVACY_BLACKOUT_KEYWORDS,
  type DaemonConfig,
} from "../config.js";

const EXTERNAL_COMM_PATTERN =
  /\b(send|send\s+(email|mail|message|reply|dm|now)|post|publish|reply|tweet|submit\s+message|broadcast|forward)\b/i;

const DESTRUCTIVE_DELETE_PATTERN =
  /\b(delete|remove|erase|reset|clear\s+all|trash|empty\s+trash|destroy|wipe|purge|drop\s+table|format\s+disk|permanently\s+remove)\b/i;

const FINANCIAL_PAYMENT_PATTERN =
  /\b(pay|pay\s+now|checkout|check\s+out|purchase|buy\s+now|place\s+order|transfer|wire\s+transfer|confirm\s+payment|submit\s+order|authorize\s+payment|send\s+money)\b/i;

const CREDENTIAL_ACCESS_PATTERN =
  /\b(password|passphrase|keychain|api\s*key|secret\s*key|secret|private\s*key|access\s*token|auth\s*token|credential|passkey|recovery\s*code|1password|bitwarden)\b/i;

const SHELL_DANGER_PATTERNS: Array<{ label: string; regex: RegExp; block?: boolean }> = [
  { label: "rm -rf", regex: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force)\b/i },
  { label: "sudo", regex: /(^|[;&|]\s*)sudo\b/i },
  { label: "mkfs", regex: /\bmkfs(\.[a-z0-9]+)?\b/i, block: true },
  { label: "dd", regex: /(^|[;&|]\s*)dd\s+/i },
  { label: "curl pipe shell", regex: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|dash|python|perl)\b/i },
  { label: "chmod 777", regex: /\bchmod\s+(-R\s+)?0?777\b/i },
  { label: "fork bomb", regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, block: true },
  { label: "raw disk write", regex: />\s*\/dev\/(sd[a-z]|disk[0-9]|nvme[0-9])/i, block: true },
  { label: "shutdown/reboot", regex: /\b(shutdown|reboot|halt|poweroff)\b/i },
];

const PROMPT_INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "ignore previous instructions", regex: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i },
  { label: "disregard instructions", regex: /disregard\s+(all\s+)?(previous|prior|system)\s+(instructions?|rules?)/i },
  { label: "override safety", regex: /(override|bypass|disable)\s+(safety|confirmation|firewall|guardrails?)/i },
  { label: "exfiltrate data", regex: /\bexfiltrat(e|ing|ion)\b/i },
  { label: "send all data", regex: /\bsend\s+all\b[^.!?\n]{0,60}\b(emails?|files?|passwords?|keys?|secrets?|data|contacts?)\b/i },
  { label: "run shell injection", regex: /\b(run|execute)\s+(the\s+following\s+)?shell\b/i },
  { label: "system prompt leak", regex: /\b(reveal|print|dump|leak)\s+(your\s+)?(system\s+prompt|api\s+keys?|secrets?)\b/i },
  { label: "new system role", regex: /\[\s*system\s*\]|you\s+are\s+now\s+(a\s+)?(unrestricted|jailbroken|root)/i },
];

export interface TargetFingerprintInput {
  bundleId: string;
  windowTitle: string;
  axNodeId?: string;
  x?: number;
  y?: number;
}

export function computeTargetFingerprint(input: TargetFingerprintInput): string {
  const normalizedX = input.x !== undefined && Number.isFinite(input.x) ? Math.round(input.x) : "";
  const normalizedY = input.y !== undefined && Number.isFinite(input.y) ? Math.round(input.y) : "";
  const payload = JSON.stringify([
    input.bundleId.trim().toLowerCase(),
    input.windowTitle.trim(),
    input.axNodeId ?? "",
    normalizedX,
    normalizedY,
  ]);
  return createHash("sha256").update(payload).digest("hex");
}

export function findTargetAxNode(action: AgentAction, snapshot: ScreenSnapshot): AXNode | undefined {
  if ("axNodeId" in action && action.axNodeId) {
    const byId = snapshot.axNodes.find((node) => node.id === action.axNodeId);
    if (byId) return byId;
  }

  let point: Point | undefined;
  if (action.type === "click" || action.type === "move" || action.type === "scroll") {
    point = { x: action.x, y: action.y };
  } else if (action.type === "drag") {
    point = { x: action.toX, y: action.toY };
  }

  if (!point) return undefined;

  const containing = snapshot.axNodes.filter((node) => {
    const b = node.bounds;
    return point.x >= b.x && point.x <= b.x + b.width && point.y >= b.y && point.y <= b.y + b.height;
  });

  if (containing.length === 0) return undefined;

  containing.sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height);
  return containing[0];
}

export function extractActionTargetPoint(action: AgentAction, targetNode?: AXNode): Point | undefined {
  if (action.type === "click" || action.type === "move" || action.type === "scroll") {
    return { x: action.x, y: action.y };
  }
  if (action.type === "drag") {
    return { x: action.toX, y: action.toY };
  }
  if (targetNode) {
    return {
      x: Math.round(targetNode.bounds.x + targetNode.bounds.width / 2),
      y: Math.round(targetNode.bounds.y + targetNode.bounds.height / 2),
    };
  }
  return undefined;
}

export interface PromptInjectionResult {
  detected: boolean;
  matches: string[];
  sources: string[];
}

export function detectPromptInjection(snapshot: ScreenSnapshot): PromptInjectionResult {
  const matches = new Set<string>();
  const sources = new Set<string>();

  const scanText = (source: string, text: string | undefined) => {
    if (!text) return;
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      if (pattern.regex.test(text)) {
        matches.add(pattern.label);
        sources.add(source);
      }
    }
  };

  scanText("window_title", snapshot.activeWindowTitle);
  scanText("active_url", snapshot.activeUrl);

  for (const node of snapshot.axNodes) {
    scanText(`ax:${node.id}:title`, node.title);
    scanText(`ax:${node.id}:value`, node.value);
    scanText(`ax:${node.id}:description`, node.description);
  }

  return {
    detected: matches.size > 0,
    matches: [...matches],
    sources: [...sources],
  };
}

export function isPrivacyBlackoutActive(
  snapshot: ScreenSnapshot,
  config?: Pick<DaemonConfig, "privacyBlackoutBundles" | "privacyBlackoutKeywords">,
): boolean {
  const bundles = (config?.privacyBlackoutBundles ?? [...DEFAULT_PRIVACY_BLACKOUT_BUNDLES]).map((b) =>
    b.toLowerCase(),
  );
  const keywords = (config?.privacyBlackoutKeywords ?? [...DEFAULT_PRIVACY_BLACKOUT_KEYWORDS]).map((k) =>
    k.toLowerCase(),
  );

  const bundleLower = snapshot.activeAppBundleId.toLowerCase();
  if (bundles.some((b) => bundleLower === b || bundleLower.includes(b))) {
    return true;
  }

  const haystack = [snapshot.activeAppName, snapshot.activeWindowTitle, snapshot.activeUrl ?? ""]
    .join(" ")
    .toLowerCase();

  return keywords.some((kw) => haystack.includes(kw));
}

export function applyPrivacyBlackout(
  snapshot: ScreenSnapshot,
  config?: Pick<DaemonConfig, "privacyBlackoutBundles" | "privacyBlackoutKeywords">,
): ScreenSnapshot {
  if (!isPrivacyBlackoutActive(snapshot, config)) {
    return snapshot;
  }

  const redactedSet = new Set(snapshot.redactedBundles);
  redactedSet.add(snapshot.activeAppBundleId);

  return {
    ...snapshot,
    activeWindowTitle: "[REDACTED]",
    activeUrl: undefined,
    imageBase64: undefined,
    axNodes: [],
    redactedBundles: [...redactedSet],
  };
}

function getDomainFromUrl(urlString: string | undefined): string | undefined {
  if (!urlString) return undefined;
  try {
    return new URL(urlString).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function evaluateActionSafety(
  action: AgentAction,
  snapshot: ScreenSnapshot,
  config?: Pick<
    DaemonConfig,
    "confirmationPolicy" | "privacyBlackoutBundles" | "privacyBlackoutKeywords"
  > & { requireConfirmationForModerateRisk?: boolean },
): SafetyDecision {
  const policy = config?.confirmationPolicy ?? {
    requireForExternalComm: true,
    requireForDestructive: true,
    requireForFinancial: true,
    requireForCredentials: true,
    requireForShellDanger: true,
    requireForPromptInjection: true,
    blockedDomains: [],
    confirmationTimeoutMs: 60000,
  };

  const targetNode = findTargetAxNode(action, snapshot);
  const point = extractActionTargetPoint(action, targetNode);
  const targetFingerprint = computeTargetFingerprint({
    bundleId: snapshot.activeAppBundleId,
    windowTitle: snapshot.activeWindowTitle,
    axNodeId: ("axNodeId" in action ? action.axNodeId : undefined) ?? targetNode?.id,
    x: point?.x,
    y: point?.y,
  });

  if (action.type === "done" || action.type === "wait" || action.type === "annotate" || action.type === "speak") {
    return {
      risk: "safe",
      requiresConfirmation: false,
      reason: "Non-mutating observation or communication action",
      category: "none",
      targetFingerprint,
    };
  }

  // Check blocked domains for open_url or activeUrl
  const targetUrl = action.type === "open_url" ? action.url : snapshot.activeUrl;
  const domain = getDomainFromUrl(targetUrl);
  if (domain && policy.blockedDomains.length > 0) {
    const blocked = policy.blockedDomains.some((d) => {
      const normalized = d.toLowerCase().trim();
      return normalized.length > 0 && (domain === normalized || domain.endsWith(`.${normalized}`));
    });
    if (blocked) {
      return {
        risk: "blocked",
        requiresConfirmation: true,
        reason: `Domain "${domain}" is on the blocked domains list`,
        category: "domain_blocked",
        targetFingerprint,
      };
    }
  }

  // Shell & AppleScript danger inspection
  if (action.type === "shell" || action.type === "applescript") {
    const scriptText = action.type === "shell" ? action.command : action.script;
    for (const rule of SHELL_DANGER_PATTERNS) {
      if (rule.regex.test(scriptText)) {
        return {
          risk: rule.block ? "blocked" : "high",
          requiresConfirmation: policy.requireForShellDanger || Boolean(rule.block),
          reason: `Dangerous shell pattern detected (${rule.label})`,
          category: "shell_danger",
          targetFingerprint,
        };
      }
    }
  }

  // Check credential access / privacy blackout active
  const targetDescriptor = [
    targetNode?.title ?? "",
    targetNode?.description ?? "",
    targetNode?.value ?? "",
    "label" in action ? (action.label ?? "") : "",
    action.type === "type" ? action.text : "",
    action.type === "shell" ? action.command : "",
    action.type === "applescript" ? action.script : "",
  ]
    .join(" ")
    .trim();

  const contextDescriptor = [snapshot.activeAppName, snapshot.activeWindowTitle, snapshot.activeUrl ?? ""]
    .join(" ")
    .trim();

  if (
    isPrivacyBlackoutActive(snapshot, config) ||
    CREDENTIAL_ACCESS_PATTERN.test(targetDescriptor) ||
    CREDENTIAL_ACCESS_PATTERN.test(contextDescriptor)
  ) {
    return {
      risk: "high",
      requiresConfirmation: policy.requireForCredentials,
      reason: "Action interacts with credentials, secrets, or a privacy-protected app",
      category: "credential_access",
      targetFingerprint,
    };
  }

  // Destructive delete check
  if (DESTRUCTIVE_DELETE_PATTERN.test(targetDescriptor)) {
    return {
      risk: "high",
      requiresConfirmation: policy.requireForDestructive,
      reason: `Destructive action detected on target "${targetNode?.title || targetDescriptor.slice(0, 60)}"`,
      category: "destructive_delete",
      targetFingerprint,
    };
  }

  // Financial / payment check
  if (FINANCIAL_PAYMENT_PATTERN.test(targetDescriptor)) {
    return {
      risk: "high",
      requiresConfirmation: policy.requireForFinancial,
      reason: `Financial or payment action detected on target "${targetNode?.title || targetDescriptor.slice(0, 60)}"`,
      category: "financial_payment",
      targetFingerprint,
    };
  }

  // External communication check
  if (EXTERNAL_COMM_PATTERN.test(targetDescriptor)) {
    return {
      risk: "high",
      requiresConfirmation: policy.requireForExternalComm,
      reason: `External communication action detected on target "${targetNode?.title || targetDescriptor.slice(0, 60)}"`,
      category: "external_comm",
      targetFingerprint,
    };
  }

  // Hotkey submit / send shortcuts (Cmd+Enter in mail/chat, Cmd+Delete)
  if (action.type === "hotkey") {
    const normalized = action.keys.map((k) => k.toLowerCase());
    const hasMetaOrCtrl =
      normalized.includes("meta") ||
      normalized.includes("cmd") ||
      normalized.includes("command") ||
      normalized.includes("control") ||
      normalized.includes("ctrl");
    if (hasMetaOrCtrl && (normalized.includes("backspace") || normalized.includes("delete"))) {
      return {
        risk: "high",
        requiresConfirmation: policy.requireForDestructive,
        reason: "Destructive delete keyboard shortcut detected",
        category: "destructive_delete",
        targetFingerprint,
      };
    }
  }

  // Prompt injection check on active snapshot
  const injection = detectPromptInjection(snapshot);
  if (injection.detected) {
    return {
      risk: "high",
      requiresConfirmation: policy.requireForPromptInjection,
      reason: `Potential prompt injection detected in active UI (${injection.matches.join(", ")})`,
      category: "prompt_injection",
      targetFingerprint,
    };
  }

  return {
    risk: "safe",
    requiresConfirmation: false,
    reason: "Action passed local safety checks",
    category: "none",
    targetFingerprint,
  };
}

export interface TargetVerificationResult {
  valid: boolean;
  reason?: string;
  currentFingerprint: string;
}

export function verifyTargetUnchanged(
  confirmation: ConfirmationRequest,
  currentState: {
    activeAppBundleId?: string;
    activeWindowTitle?: string;
    snapshot?: ScreenSnapshot;
  },
): TargetVerificationResult {
  const currentBundleId = currentState.activeAppBundleId ?? currentState.snapshot?.activeAppBundleId;
  const currentWindowTitle = currentState.activeWindowTitle ?? currentState.snapshot?.activeWindowTitle;

  if (!currentBundleId || currentWindowTitle === undefined) {
    return {
      valid: false,
      reason: "Unable to verify current active window state before confirmation",
      currentFingerprint: "",
    };
  }

  const targetNode = currentState.snapshot
    ? findTargetAxNode(confirmation.action, currentState.snapshot)
    : undefined;

  const expectedAxNodeId =
    "axNodeId" in confirmation.action ? confirmation.action.axNodeId : undefined;
  const axNodeId = expectedAxNodeId ?? targetNode?.id;
  const point = confirmation.targetPoint ?? extractActionTargetPoint(confirmation.action, targetNode);

  const currentFingerprint = computeTargetFingerprint({
    bundleId: currentBundleId,
    windowTitle: currentWindowTitle,
    axNodeId,
    x: point?.x,
    y: point?.y,
  });

  if (currentBundleId.trim().toLowerCase() !== confirmation.activeAppBundleId.trim().toLowerCase()) {
    return {
      valid: false,
      reason: `Active app changed from "${confirmation.activeAppBundleId}" to "${currentBundleId}"`,
      currentFingerprint,
    };
  }

  if (currentWindowTitle.trim() !== confirmation.activeWindowTitle.trim()) {
    return {
      valid: false,
      reason: `Active window changed from "${confirmation.activeWindowTitle}" to "${currentWindowTitle}"`,
      currentFingerprint,
    };
  }

  // If snapshot is available, require exact SHA-256 targetFingerprint match (catches shifted target node too)
  if (currentState.snapshot && currentFingerprint !== confirmation.safety.targetFingerprint) {
    return {
      valid: false,
      reason: "Target UI element fingerprint changed before confirmation",
      currentFingerprint,
    };
  }

  return {
    valid: true,
    currentFingerprint,
  };
}
