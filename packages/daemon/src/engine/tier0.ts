import type { AXNode, AgentAction, CursorSpeed, ScreenSnapshot } from "@openskydive/protocol";

export interface Tier0Match {
  actions: AgentAction[];
  confidence: number;
  latencyMs: number;
  rule: "focus_app" | "open_url" | "hotkey" | "scroll" | "ax_click";
  matchedNode?: AXNode;
}

const KNOWN_APPS: Record<string, { appName: string; bundleId: string }> = {
  safari: { appName: "Safari", bundleId: "com.apple.Safari" },
  chrome: { appName: "Google Chrome", bundleId: "com.google.Chrome" },
  "google chrome": { appName: "Google Chrome", bundleId: "com.google.Chrome" },
  arc: { appName: "Arc", bundleId: "company.thebrowser.Browser" },
  dia: { appName: "Dia", bundleId: "company.thebrowser.dia" },
  comet: { appName: "Comet", bundleId: "ai.perplexity.comet" },
  brave: { appName: "Brave Browser", bundleId: "com.brave.Browser" },
  edge: { appName: "Microsoft Edge", bundleId: "com.microsoft.edgemac" },
  firefox: { appName: "Firefox", bundleId: "org.mozilla.firefox" },
  finder: { appName: "Finder", bundleId: "com.apple.finder" },
  mail: { appName: "Mail", bundleId: "com.apple.mail" },
  notes: { appName: "Notes", bundleId: "com.apple.Notes" },
  terminal: { appName: "Terminal", bundleId: "com.apple.Terminal" },
  iterm: { appName: "iTerm2", bundleId: "com.googlecode.iterm2" },
  warp: { appName: "Warp", bundleId: "dev.warp.Warp-Stable" },
  slack: { appName: "Slack", bundleId: "com.tinyspeck.slackmacgap" },
  messages: { appName: "Messages", bundleId: "com.apple.MobileSMS" },
  calendar: { appName: "Calendar", bundleId: "com.apple.iCal" },
  reminders: { appName: "Reminders", bundleId: "com.apple.reminders" },
  music: { appName: "Music", bundleId: "com.apple.Music" },
  maps: { appName: "Maps", bundleId: "com.apple.Maps" },
  photos: { appName: "Photos", bundleId: "com.apple.Photos" },
  calculator: { appName: "Calculator", bundleId: "com.apple.calculator" },
  facetime: { appName: "FaceTime", bundleId: "com.apple.FaceTime" },
  preview: { appName: "Preview", bundleId: "com.apple.Preview" },
  xcode: { appName: "Xcode", bundleId: "com.apple.dt.Xcode" },
  "activity monitor": { appName: "Activity Monitor", bundleId: "com.apple.ActivityMonitor" },
  vscode: { appName: "Visual Studio Code", bundleId: "com.microsoft.VSCode" },
  "vs code": { appName: "Visual Studio Code", bundleId: "com.microsoft.VSCode" },
  cursor: { appName: "Cursor", bundleId: "com.todesktop.230313mzl4w4u92" },
  settings: { appName: "System Settings", bundleId: "com.apple.systempreferences" },
  "system settings": { appName: "System Settings", bundleId: "com.apple.systempreferences" },
  "system preferences": { appName: "System Settings", bundleId: "com.apple.systempreferences" },
  spotify: { appName: "Spotify", bundleId: "com.spotify.client" },
  notion: { appName: "Notion", bundleId: "notion.id" },
  linear: { appName: "Linear", bundleId: "com.linear" },
  figma: { appName: "Figma", bundleId: "com.figma.Desktop" },
  discord: { appName: "Discord", bundleId: "com.hnc.Discord" },
  whatsapp: { appName: "WhatsApp", bundleId: "net.whatsapp.WhatsApp" },
  zoom: { appName: "zoom.us", bundleId: "us.zoom.xos" },
};

function lookupKnownApp(rawName: string): { appName: string; bundleId: string } | undefined {
  const lower = rawName.trim().toLowerCase();
  if (KNOWN_APPS[lower]) return KNOWN_APPS[lower];
  const stripped = lower
    .replace(/^(?:(?:the|my|apple|mac|macos)\s+)+/i, "")
    .replace(/\s+(?:app|application)$/i, "")
    .trim();
  return KNOWN_APPS[stripped];
}

export function isInformationalQuestion(instruction: string): boolean {
  const trimmed = instruction.trim();
  if (!trimmed) return false;
  // Explicit action verbs win unless it's clearly asking about what's visible ("what do you see...", "can you tell me...")
  const hasExplicitAction =
    /\b(click|tap|press|open|launch|switch\s+to|focus|type|enter|write|send|delete|remove|scroll|close|quit|minimize|go\s+to|navigate|visit)\b/i.test(
      trimmed,
    );
  if (hasExplicitAction) return false;

  return (
    /^(?:what|who|where|when|why|how|which|is\s+there|are\s+there|do\s+you\s+see|can\s+you\s+(?:see|tell|describe|explain|read|summarize)|could\s+you\s+(?:see|tell|describe|explain|read|summarize)|tell\s+me|describe|explain|summarize|read)\b/i.test(
      trimmed,
    ) || /\?$/.test(trimmed)
  );
}

const MULTI_STEP_OR_PLANNING_REGEX =
  /(?:^|[\s"'])\/canvas\b|\b(and\s+then|then\s+|multi-?step|canvas\s+shapes?|compose\s+(?:an?\s+)?(?:email|mail|message|reply)|draft\s+(?:an?\s+)?(?:email|mail|message|reply|note|post)|write\s+an?\s+(?:email|message|reply)|subject\b|body\b|add\s+(?:a\s+)?(?:task|todo|item)|create\s+(?:a\s+)?(?:task|todo|event)|type\s+.+\s+(?:into|in)\s+|enter\s+.+\s+(?:into|in)\s+|fill\s+|search\s+for\s+|find\s+and\s+|what\s+is|what\s+do\s+you\s+see|why\s+is|how\s+do|summarize|explain|describe)\b/i;

const INTERACTIVE_ROLE_PATTERN =
  /(button|link|checkbox|radio|menu|tab|textfield|textarea|textbox|input|combobox|search|switch|toggle|listitem|cell|row)/i;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);

  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }

  return prev[b.length];
}

function hasWordBoundarySubstring(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(haystack);
}

export function scoreAxLabelMatch(query: string, candidate: string): number {
  const q = normalizeText(query);
  const c = normalizeText(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1.0;

  // Never let a 1-character label (like "⌘N" -> "n") match a multi-character phrase by substring
  if (c.length < 2 && q.length > 1) {
    return 0;
  }

  const ratio = Math.min(q.length, c.length) / Math.max(q.length, c.length);

  if (c.startsWith(q)) {
    if (q.length < 2 && ratio < 0.5) return 0;
    return 0.85 + 0.12 * ratio;
  }

  if (q.startsWith(c)) {
    if (c.length >= 3 && hasWordBoundarySubstring(q, c) && ratio >= 0.45) {
      return 0.82 + 0.14 * ratio;
    }
    return 0.35 + 0.35 * ratio;
  }

  if (c.includes(q)) {
    if (q.length >= 2 && (hasWordBoundarySubstring(c, q) || ratio >= 0.4)) {
      return 0.76 + 0.16 * ratio;
    }
    return 0.35 + 0.35 * ratio;
  }

  if (q.includes(c)) {
    if (c.length >= 3 && hasWordBoundarySubstring(q, c) && ratio >= 0.5) {
      return 0.76 + 0.16 * ratio;
    }
    return 0.3 + 0.35 * ratio;
  }

  const qTokens = new Set(q.split(" "));
  const cTokens = new Set(c.split(" "));
  let intersection = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) intersection++;
  }
  const union = new Set([...qTokens, ...cTokens]).size;
  const jaccard = union > 0 ? intersection / union : 0;

  const maxLen = Math.max(q.length, c.length);
  const editSim = maxLen > 0 ? 1 - levenshtein(q, c) / maxLen : 0;

  return Math.max(jaccard * 0.9, editSim * 0.88);
}

function matchHotkey(
  normalizedInstruction: string,
  platform: NodeJS.Platform,
): AgentAction | null {
  const mod = platform === "darwin" ? "Meta" : "Control";
  const table: Array<{ patterns: string[]; keys: string[] }> = [
    { patterns: ["copy", "copy selection", "copy text"], keys: [mod, "c"] },
    { patterns: ["paste", "paste text", "paste clipboard"], keys: [mod, "v"] },
    { patterns: ["cut", "cut selection"], keys: [mod, "x"] },
    { patterns: ["undo"], keys: [mod, "z"] },
    { patterns: ["redo"], keys: [mod, "Shift", "z"] },
    { patterns: ["select all"], keys: [mod, "a"] },
    { patterns: ["save", "save file", "save document"], keys: [mod, "s"] },
    { patterns: ["new tab", "open new tab"], keys: [mod, "t"] },
    { patterns: ["close tab"], keys: [mod, "w"] },
    { patterns: ["reopen tab", "reopen closed tab"], keys: [mod, "Shift", "t"] },
    { patterns: ["refresh", "reload", "reload page", "refresh page"], keys: [mod, "r"] },
    { patterns: ["find", "open find", "find in page"], keys: [mod, "f"] },
    { patterns: ["print", "print page"], keys: [mod, "p"] },
    { patterns: ["minimize", "minimize window"], keys: [mod, "m"] },
    { patterns: ["hide", "hide app", "hide window"], keys: [mod, "h"] },
    { patterns: ["quit", "quit app"], keys: [mod, "q"] },
    { patterns: ["spotlight", "open spotlight"], keys: ["Meta", "Space"] },
    { patterns: ["press enter", "hit enter", "enter", "press return"], keys: ["Enter"] },
    { patterns: ["press escape", "hit escape", "escape", "esc"], keys: ["Escape"] },
    { patterns: ["press tab", "next field"], keys: ["Tab"] },
    { patterns: ["previous field"], keys: ["Shift", "Tab"] },
  ];

  for (const entry of table) {
    if (entry.patterns.includes(normalizedInstruction)) {
      return { type: "hotkey", keys: entry.keys };
    }
  }
  return null;
}

function matchOpenUrl(instruction: string): string | null {
  const urlMatch = instruction.match(
    /^(?:open|go\s+to|navigate\s+to|visit|browse\s+to|load)\s+(?:url\s+)?([^\s]+)$/i,
  );
  if (!urlMatch) return null;

  const raw = urlMatch[1].replace(/[.,;!]+$/, "");
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).toString();
    } catch {
      return null;
    }
  }

  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(raw)) {
    try {
      return new URL(`https://${raw}`).toString();
    } catch {
      return null;
    }
  }

  return null;
}

function stripConversationalPrefix(instruction: string): string {
  return instruction
    .trim()
    .replace(
      /^(?:(?:hey\s+(?:open\s*)?skydive|skydive|please|can\s+you|could\s+you|would\s+you|will\s+you|go\s+ahead\s+and)\s*,?\s*)+/i,
      "",
    )
    .replace(/\s+please[.!?]*$/i, "")
    .trim();
}

function matchFocusApp(instruction: string, snapshot: ScreenSnapshot): AgentAction | null {
  const cleaned = stripConversationalPrefix(instruction);
  const explicitMatch = cleaned.match(
    /^(?:switch\s+to|focus|activate|bring\s+up|go\s+to\s+app)\s+(.+?)$/i,
  );
  if (explicitMatch) {
    const rawName = explicitMatch[1].trim().replace(/[.!?]+$/, "");
    const known = lookupKnownApp(rawName);
    if (known) {
      return { type: "focus_app", appName: known.appName, bundleId: known.bundleId };
    }
    if (rawName.length > 0 && rawName.split(/\s+/).length <= 3) {
      return { type: "focus_app", appName: rawName };
    }
  }

  const openMatch = cleaned.match(/^(?:open|launch|start)\s+(.+?)$/i);
  if (openMatch) {
    const rawName = openMatch[1].trim().replace(/[.!?]+$/, "");
    const known = lookupKnownApp(rawName);
    if (known) {
      // Only treat as focus_app if there isn't an exact AX button with the same name
      const exactAx = snapshot.axNodes.find(
        (n) => normalizeText(n.title) === normalizeText(rawName) && n.enabled,
      );
      if (!exactAx) {
        return { type: "focus_app", appName: known.appName, bundleId: known.bundleId };
      }
    }
  }

  return null;
}

export function matchBestAxNode(
  targetPhrase: string,
  nodes: AXNode[],
): { node: AXNode; score: number } | null {
  const enabledNodes = nodes.filter((n) => n.enabled);
  if (enabledNodes.length === 0) return null;

  const scored: Array<{ node: AXNode; score: number }> = [];

  for (const node of enabledNodes) {
    const candidates = [node.title, node.description ?? "", node.value ?? ""].filter(
      (s) => s.trim().length > 0,
    );
    let best = 0;
    for (const candidate of candidates) {
      const s = scoreAxLabelMatch(targetPhrase, candidate);
      if (s > best) best = s;
    }

    if (best > 0 && INTERACTIVE_ROLE_PATTERN.test(node.role)) {
      best = Math.min(1, best + 0.04);
    }

    if (best >= 0.72) {
      scored.push({ node, score: best });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);

  // If two distinct nodes tie very closely and neither is an exact match, defer to Tier 1/2
  if (
    scored.length > 1 &&
    scored[0].score < 0.98 &&
    scored[0].score - scored[1].score < 0.05
  ) {
    return null;
  }

  return scored[0];
}

export interface Tier0Options {
  platform?: NodeJS.Platform;
  cursorSpeed?: CursorSpeed;
}

export function matchTier0(
  instruction: string,
  snapshot: ScreenSnapshot,
  options: Tier0Options = {},
): Tier0Match | null {
  const start = performance.now();
  const trimmed = instruction.trim();
  if (!trimmed) return null;

  // Defer pure questions, multi-step, compound, or open-ended requests to Tier 1 / Tier 2
  if (isInformationalQuestion(trimmed) || MULTI_STEP_OR_PLANNING_REGEX.test(trimmed)) {
    return null;
  }
  if (/\band\b/i.test(trimmed) && trimmed.split(/\s+/).length > 4) {
    return null;
  }

  const cleaned = stripConversationalPrefix(trimmed);
  const normalized = normalizeText(cleaned);
  const platform = options.platform ?? process.platform;

  // 1. Open URL
  const url = matchOpenUrl(cleaned);
  if (url) {
    return {
      actions: [{ type: "open_url", url }],
      confidence: 0.98,
      latencyMs: Math.max(0.01, performance.now() - start),
      rule: "open_url",
    };
  }

  // 2. Focus App
  const focusAction = matchFocusApp(cleaned, snapshot);
  if (focusAction) {
    return {
      actions: [focusAction],
      confidence: 0.95,
      latencyMs: Math.max(0.01, performance.now() - start),
      rule: "focus_app",
    };
  }

  // 3. Hotkeys (only if not explicitly asking to click a button named e.g. "Save")
  if (!/^(?:click|tap|press\s+the|select|check|uncheck|toggle)\s+/i.test(cleaned)) {
    const hotkeyAction = matchHotkey(normalized, platform);
    if (hotkeyAction) {
      return {
        actions: [hotkeyAction],
        confidence: 0.96,
        latencyMs: Math.max(0.01, performance.now() - start),
        rule: "hotkey",
      };
    }
  }

  // 3b. Directional Scroll (deterministic at display center)
  const scrollMatch = cleaned.match(
    /^scroll\s+(up|down|left|right)(?:\s+(?:a\s+bit|a\s+little|more|further|the\s+page))?[.!?]*$/i,
  );
  if (scrollMatch) {
    const dir = scrollMatch[1].toLowerCase();
    const x = Math.round(snapshot.display.frame.x + snapshot.display.widthPoints / 2);
    const y = Math.round(snapshot.display.frame.y + snapshot.display.heightPoints / 2);
    return {
      actions: [
        {
          type: "scroll",
          x,
          y,
          deltaX: dir === "left" ? -300 : dir === "right" ? 300 : 0,
          deltaY: dir === "up" ? -300 : dir === "down" ? 300 : 0,
        },
      ],
      confidence: 0.96,
      latencyMs: Math.max(0.01, performance.now() - start),
      rule: "scroll",
    };
  }

  // 4. Direct AX node click/toggle/select
  const clickMatch = cleaned.match(
    /^(?:click|tap|press|select|check|uncheck|toggle|open|hit)\s+(?:on\s+)?(?:the\s+)?(.+?)(?:\s+(?:button|link|checkbox|tab|field|input|item|menu))?$/i,
  );
  const targetPhrase = clickMatch ? clickMatch[1].trim().replace(/^["']|["']$/g, "") : null;

  if (targetPhrase && snapshot.axNodes.length > 0) {
    const best = matchBestAxNode(targetPhrase, snapshot.axNodes);
    if (best) {
      const { node, score } = best;
      const x = Math.round(node.bounds.x + node.bounds.width / 2);
      const y = Math.round(node.bounds.y + node.bounds.height / 2);
      const isDoubleClick = /^double\s+click/i.test(trimmed);

      const action: AgentAction = {
        type: "click",
        x,
        y,
        button: "left",
        clicks: isDoubleClick ? 2 : 1,
        axNodeId: node.id,
        label: node.title || targetPhrase,
        speed: options.cursorSpeed ?? "fast",
      };

      return {
        actions: [action],
        confidence: Number(score.toFixed(3)),
        latencyMs: Math.max(0.01, performance.now() - start),
        rule: "ax_click",
        matchedNode: node,
      };
    }
  }

  return null;
}
