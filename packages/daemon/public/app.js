const state = {
  ws: null,
  connected: false,
  reconnectDelayMs: 600,
  inputMode: "text",
  cursorSpeed: "fast",
  latestSnapshot: null,
  annotations: [],
  telemetrySteps: [],
  pendingConfirmation: null,
  showAxBoxes: false,
  lastEscMs: 0,
  privacyBlackoutBundles: [
    "com.agilebits.onepassword7",
    "com.1password.1password",
    "com.apple.keychainaccess",
    "org.whispersystems.signal-desktop",
  ],
  openaiSiwcConnected: false,
  streamTelemetry: {
    fps: 0,
    changedTileRatio: 0,
    settled: true,
    voiceMode: "push_to_talk",
    bargeInCount: 0,
    ignoredAmbientCount: 0,
    speculativePrepCount: 0,
    totalFramesIngested: 0,
  },
  claudeCli: {
    checked: false,
    available: false,
    complianceNote: "",
    version: "",
  },
  localStatus: {
    mlxHealthy: false,
    localModelsEnabled: false,
    backend: "offline",
    loadedModels: [],
    memoryPressure: "normal",
    localHitsCount: 0,
    escalationsCount: 0,
    macroHitsCount: 0,
  },
  macros: [],
  recentFrameTimes: [],
};

const el = {
  commandPill: document.getElementById("command-pill"),
  modeToggleBtn: document.getElementById("mode-toggle-btn"),
  modeIcon: document.getElementById("mode-icon"),
  modeLabel: document.getElementById("mode-label"),
  instructionInput: document.getElementById("instruction-input"),
  cursorSpeedSelect: document.getElementById("cursor-speed-select"),
  stopBtn: document.getElementById("stop-btn"),
  connDot: document.getElementById("conn-dot"),
  daemonStateLabel: document.getElementById("daemon-state-label"),
  activeTierBadge: document.getElementById("active-tier-badge"),
  openProvidersBtn: document.getElementById("open-providers-btn"),
  inspectorDrawer: document.getElementById("inspector-drawer"),
  inspectorToggleBtn: document.getElementById("inspector-toggle-btn"),
  inspectorCloseBtn: document.getElementById("inspector-close-btn"),

  streamTelemetryStrip: document.getElementById("stream-telemetry-strip"),
  streamFpsValue: document.getElementById("stream-fps-value"),
  streamDiffValue: document.getElementById("stream-diff-value"),
  uiSettledBadge: document.getElementById("ui-settled-badge"),
  uiSettledLed: document.getElementById("ui-settled-led"),
  uiSettledLabel: document.getElementById("ui-settled-label"),
  voiceModeToggleBtn: document.getElementById("voice-mode-toggle-btn"),
  voiceModeLed: document.getElementById("voice-mode-led"),
  voiceModeLabel: document.getElementById("voice-mode-label"),
  bargeInCount: document.getElementById("barge-in-count"),
  ignoredAmbientCount: document.getElementById("ignored-ambient-count"),
  claudeCliBadge: document.getElementById("claude-cli-badge"),
  claudeCliLed: document.getElementById("claude-cli-led"),
  claudeCliLabel: document.getElementById("claude-cli-label"),

  activeAppPill: document.getElementById("active-app-pill"),
  activeTitleLabel: document.getElementById("active-title-label"),
  activeUrlLabel: document.getElementById("active-url-label"),
  privacyShieldBadge: document.getElementById("privacy-shield-badge"),
  toggleAxBoxes: document.getElementById("toggle-ax-boxes"),
  axNodeCount: document.getElementById("ax-node-count"),
  clearOverlaysBtn: document.getElementById("clear-overlays-btn"),

  viewportEmpty: document.getElementById("viewport-empty"),
  viewportImage: document.getElementById("viewport-image"),
  privacyVeil: document.getElementById("privacy-veil"),
  privacyBundlesList: document.getElementById("privacy-bundles-list"),
  vectorOverlay: document.getElementById("vector-overlay"),
  vectorOverlayDefs: document.getElementById("vector-overlay-defs"),
  axBoxesLayer: document.getElementById("ax-boxes-layer"),
  annotationsSvgLayer: document.getElementById("annotations-svg-layer"),
  cursorFlightLayer: document.getElementById("cursor-flight-layer"),
  htmlOverlay: document.getElementById("html-overlay"),

  confirmationToast: document.getElementById("confirmation-toast"),
  confirmRiskBadge: document.getElementById("confirm-risk-badge"),
  confirmCategoryBadge: document.getElementById("confirm-category-badge"),
  confirmFpBadge: document.getElementById("confirm-fp-badge"),
  confirmActionTitle: document.getElementById("confirm-action-title"),
  confirmReason: document.getElementById("confirm-reason"),
  confirmApp: document.getElementById("confirm-app"),
  confirmWindow: document.getElementById("confirm-window"),
  confirmApproveBtn: document.getElementById("confirm-approve-btn"),
  confirmDenyBtn: document.getElementById("confirm-deny-btn"),

  frameMetaLabel: document.getElementById("frame-meta-label"),
  statusMessageLabel: document.getElementById("status-message-label"),

  kpiSteps: document.getElementById("kpi-steps"),
  kpiLatency: document.getElementById("kpi-latency"),
  kpiCost: document.getElementById("kpi-cost"),
  telemetryBody: document.getElementById("telemetry-body"),

  voiceTestBar: document.getElementById("voice-test-bar"),
  voiceSimStatus: document.getElementById("voice-sim-status"),
  voiceSimInput: document.getElementById("voice-sim-input"),
  voiceSimFinalBtn: document.getElementById("voice-sim-final-btn"),
  voiceSimPartialBtn: document.getElementById("voice-sim-partial-btn"),
  voiceSimAmbientBtn: document.getElementById("voice-sim-ambient-btn"),
  voiceSimBargeinBtn: document.getElementById("voice-sim-bargein-btn"),

  railTabs: Array.from(document.querySelectorAll(".rail-tab")),
  panelWaterfall: document.getElementById("panel-waterfall"),
  panelLocalMacros: document.getElementById("panel-local-macros"),
  providerDrawer: document.getElementById("provider-drawer"),
  providerConfigForm: document.getElementById("provider-config-form"),

  localSidecarBadge: document.getElementById("local-sidecar-badge"),
  localBackendValue: document.getElementById("local-backend-value"),
  localMemoryBadge: document.getElementById("local-memory-badge"),
  localLoadedModels: document.getElementById("local-loaded-models"),
  memPressureNormalBtn: document.getElementById("mem-pressure-normal-btn"),
  memPressureCriticalBtn: document.getElementById("mem-pressure-critical-btn"),
  localHitsCount: document.getElementById("local-hits-count"),
  localEscalationsCount: document.getElementById("local-escalations-count"),
  localMacroHitsCount: document.getElementById("local-macro-hits-count"),
  compileLastRunBtn: document.getElementById("compile-last-run-btn"),
  macroActionStatus: document.getElementById("macro-action-status"),
  macrosList: document.getElementById("macros-list"),

  cfgDecisionProvider: document.getElementById("cfg-decision-provider"),
  cfgPlannerProvider: document.getElementById("cfg-planner-provider"),
  cfgOpencodeKey: document.getElementById("cfg-opencode-key"),
  cfgTypesafeKey: document.getElementById("cfg-typesafe-key"),
  cfgDeepseekKey: document.getElementById("cfg-deepseek-key"),
  cfgFireworksKey: document.getElementById("cfg-fireworks-key"),
  cfgAnthropicKey: document.getElementById("cfg-anthropic-key"),
  cfgGeminiKey: document.getElementById("cfg-gemini-key"),
  cfgOpenaiKey: document.getElementById("cfg-openai-key"),
  cfgLocalMlxEnabled: document.getElementById("cfg-local-mlx-enabled"),
  cfgLocalMlxUrl: document.getElementById("cfg-local-mlx-url"),

  badgeOpencode: document.getElementById("badge-opencode"),
  badgeTypesafe: document.getElementById("badge-typesafe"),
  badgeDeepseek: document.getElementById("badge-deepseek"),
  badgeFireworks: document.getElementById("badge-fireworks"),
  badgeAnthropic: document.getElementById("badge-anthropic"),
  badgeGemini: document.getElementById("badge-gemini"),
  badgeOpenai: document.getElementById("badge-openai"),
  badgeLocalMlx: document.getElementById("badge-local-mlx"),

  siwcConnectBtn: document.getElementById("siwc-connect-btn"),
  siwcStatusBadge: document.getElementById("siwc-status-badge"),
  siwcAuthOutput: document.getElementById("siwc-auth-output"),

  privacyChips: document.getElementById("privacy-chips"),
  privacyAddInput: document.getElementById("privacy-add-input"),
  privacyAddBtn: document.getElementById("privacy-add-btn"),
  configSaveStatus: document.getElementById("config-save-status"),

  quota5hBar: document.getElementById("quota-5h-bar"),
  quota5hLabel: document.getElementById("quota-5h-label"),
  quotaWeeklyBar: document.getElementById("quota-weekly-bar"),
  quotaWeeklyLabel: document.getElementById("quota-weekly-label"),
  quotaMonthlyBar: document.getElementById("quota-monthly-bar"),
  quotaMonthlyLabel: document.getElementById("quota-monthly-label"),
};

function formatDaemonState(rawState) {
  switch (rawState) {
    case "idle":
      return "Idle";
    case "listening":
      return "Listening";
    case "thinking":
      return "Thinking";
    case "acting":
      return "Acting";
    case "awaiting_confirmation":
      return "Confirm Action";
    case "paused_takeover":
      return "Takeover Paused";
    case "error":
      return "Error";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting";
    default:
      return String(rawState || "idle")
        .split("_")
        .filter(Boolean)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join(" ");
  }
}

function setDaemonState(rawState) {
  el.daemonStateLabel.textContent = formatDaemonState(rawState);
}

function formatDurationMs(ms, spaced = false) {
  const val = Number(ms);
  const unit = spaced ? " ms" : "ms";
  if (!Number.isFinite(val) || val <= 0) {
    return `<1${unit}`;
  }
  if (val < 1) {
    const rounded = Number(val.toFixed(1));
    return rounded > 0 ? `${rounded}${unit}` : `<1${unit}`;
  }
  if (val < 10 && !Number.isInteger(val)) {
    return `${val.toFixed(1)}${unit}`;
  }
  return `${Math.round(val)}${unit}`;
}

function tierLabel(tier) {
  switch (tier) {
    case "tier0_deterministic":
      return "Tier 0";
    case "tier1_system1_decision":
      return "System 1";
    case "tier1_local_mlx":
      return "Local MLX";
    case "tier2_fast_cloud":
      return "System 2";
    case "tier2_local_cua":
      return "Local CUA";
    case "tier3_frontier":
    case "tier3_claude_cli":
      return "System 2+";
    case "macro_compiled":
      return "Macro (<50ms)";
    default:
      return "Idle";
  }
}

function tierMeta(tier) {
  const label = tierLabel(tier);
  switch (tier) {
    case "tier0_deterministic":
      return { label, cls: "tier-0" };
    case "tier1_system1_decision":
    case "tier1_local_mlx":
      return { label, cls: "tier-1" };
    case "tier2_fast_cloud":
    case "tier2_local_cua":
      return { label, cls: "tier-2" };
    case "tier3_frontier":
    case "tier3_claude_cli":
      return { label, cls: "tier-3" };
    case "macro_compiled":
      return { label, cls: "tier-macro" };
    default:
      return { label, cls: "tier-idle" };
  }
}

function setActiveTier(tier) {
  const meta = tierMeta(tier);
  el.activeTierBadge.textContent = meta.label;
  el.activeTierBadge.className = `tier-badge ${meta.cls}`;
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"]/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  })[ch]);
}

function setProviderBadge(badgeEl, configured, configuredText = "Configured", unconfiguredText = "Not configured") {
  if (!badgeEl) return;
  badgeEl.textContent = configured ? configuredText : unconfiguredText;
  badgeEl.className = `mini-tag ${configured ? "tag-green" : ""}`;
}

function applyPublicConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return;

  if (cfg.cursorSpeed) {
    state.cursorSpeed = cfg.cursorSpeed;
    el.cursorSpeedSelect.value = cfg.cursorSpeed;
  }
  if (cfg.preferredDecisionProvider && el.cfgDecisionProvider) {
    el.cfgDecisionProvider.value = cfg.preferredDecisionProvider;
  }
  if (cfg.preferredPlannerProvider && el.cfgPlannerProvider) {
    el.cfgPlannerProvider.value = cfg.preferredPlannerProvider;
  }
  if (typeof cfg.localModelsEnabled === "boolean") {
    el.cfgLocalMlxEnabled.checked = cfg.localModelsEnabled;
  }
  if (Array.isArray(cfg.privacyBlackoutBundles)) {
    state.privacyBlackoutBundles = [...cfg.privacyBlackoutBundles];
    renderPrivacyChips();
  }

  const p = cfg.providers || {};
  setProviderBadge(el.badgeOpencode, Boolean(p.opencode?.configured));
  setProviderBadge(el.badgeTypesafe, Boolean(p.typesafe?.configured));
  setProviderBadge(el.badgeDeepseek, Boolean(p.deepseek?.configured), "DS: Ready", "DS: Off");
  setProviderBadge(el.badgeFireworks, Boolean(p.fireworks?.configured), "FW: Ready", "FW: Off");
  setProviderBadge(el.badgeAnthropic, Boolean(p.anthropic?.configured));
  setProviderBadge(el.badgeGemini, Boolean(p.gemini?.configured), "Gemini: Ready", "Gemini: Off");
  setProviderBadge(el.badgeOpenai, Boolean(p.openai?.configured), "OpenAI: Ready", "OpenAI: Off");
  setProviderBadge(el.badgeLocalMlx, Boolean(p.localMlx?.configured));

  if (p.localMlx && typeof p.localMlx.url === "string") {
    el.cfgLocalMlxUrl.value = p.localMlx.url;
  } else if (p.localMlx && p.localMlx.url === null) {
    el.cfgLocalMlxUrl.value = "";
  }
}

function wsSend(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(payload));
  return true;
}

function setInspectorOpen(open) {
  if (el.inspectorDrawer) {
    el.inspectorDrawer.classList.toggle("open", Boolean(open));
  }
}

function switchTab(tabName, options = {}) {
  el.railTabs.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  el.panelWaterfall.classList.toggle("active", tabName === "waterfall");
  if (el.panelLocalMacros) {
    el.panelLocalMacros.classList.toggle("active", tabName === "local-macros");
  }
  el.providerDrawer.classList.toggle("active", tabName === "providers");
  if (options.openDrawer !== false) {
    setInspectorOpen(true);
  }
  if (tabName === "local-macros") {
    void Promise.all([fetchLocalStatus(), fetchMacros()]);
  }
}

function toggleInputMode() {
  state.inputMode = state.inputMode === "text" ? "voice" : "text";
  const isVoice = state.inputMode === "voice";
  el.modeIcon.textContent = isVoice ? "🎙" : "⌨";
  el.modeLabel.textContent = isVoice ? "Voice" : "Text";
  el.modeToggleBtn.classList.toggle("voice-active", isVoice);
  el.instructionInput.placeholder = isVoice
    ? "Voice mode active — speak or type live steering command..."
    : "Tell OpenSkydive what to click, type, or verify...";
  el.instructionInput.focus();
}

function triggerTakeover(reason) {
  wsSend({
    type: "human_takeover",
    reason,
    timestampMs: Date.now(),
  });
  el.statusMessageLabel.textContent = `Instant human takeover triggered (${reason})`;
}

function moveCursor(x, y) {
  el.cursorFlightLayer.classList.remove("hidden");
  el.cursorFlightLayer.setAttribute("transform", `translate(${Math.round(x)}, ${Math.round(y)})`);
}

function renderStreamTelemetry() {
  const t = state.streamTelemetry;
  if (el.streamFpsValue) {
    el.streamFpsValue.textContent = Number.isFinite(t.fps) ? t.fps.toFixed(1) : "0.0";
  }
  if (el.streamDiffValue) {
    const pct = Number.isFinite(t.changedTileRatio) ? Math.max(0, Math.min(100, t.changedTileRatio * 100)) : 0;
    el.streamDiffValue.textContent = `${pct.toFixed(1)}%`;
  }
  if (el.uiSettledBadge && el.uiSettledLed && el.uiSettledLabel) {
    const settled = t.settled !== false;
    el.uiSettledBadge.className = `strip-badge ${settled ? "settled-true" : "settled-false"}`;
    el.uiSettledLed.className = `led-dot ${settled ? "led-green" : "led-amber"}`;
    el.uiSettledLabel.textContent = settled ? "UI Settled" : "UI Updating";
  }
  if (el.voiceModeToggleBtn && el.voiceModeLed && el.voiceModeLabel) {
    const isHandsFree = t.voiceMode === "hands_free";
    el.voiceModeToggleBtn.dataset.mode = isHandsFree ? "hands_free" : "push_to_talk";
    el.voiceModeToggleBtn.classList.toggle("mode-hands-free", isHandsFree);
    el.voiceModeLed.className = `led-dot ${isHandsFree ? "led-green" : "led-blue"}`;
    el.voiceModeLabel.textContent = isHandsFree ? "Hands-Free" : "Push-to-Talk";
  }
  if (el.bargeInCount) {
    el.bargeInCount.textContent = String(t.bargeInCount || 0);
  }
  if (el.ignoredAmbientCount) {
    el.ignoredAmbientCount.textContent = String(t.ignoredAmbientCount || 0);
  }
  if (el.claudeCliBadge && el.claudeCliLed && el.claudeCliLabel) {
    const cli = state.claudeCli;
    if (!cli.checked) {
      el.claudeCliBadge.className = "strip-badge claude-checking";
      el.claudeCliLed.className = "led-dot led-muted";
      el.claudeCliLabel.textContent = "Claude CLI: Checking";
    } else if (cli.available) {
      el.claudeCliBadge.className = "strip-badge claude-ready";
      el.claudeCliLed.className = "led-dot led-purple";
      el.claudeCliLabel.textContent = "Claude CLI: Ready";
      if (cli.complianceNote || cli.version) {
        el.claudeCliBadge.title = [cli.version, cli.complianceNote].filter(Boolean).join(" — ");
      }
    } else {
      el.claudeCliBadge.className = "strip-badge claude-unavailable";
      el.claudeCliLed.className = "led-dot led-muted";
      el.claudeCliLabel.textContent = "Claude CLI: Off";
      if (cli.complianceNote) {
        el.claudeCliBadge.title = cli.complianceNote;
      }
    }
  }
}

function applyStreamStatusPayload(data) {
  if (!data || typeof data !== "object") return;
  const rawStream = data.frameStream ?? data.stream ?? data;
  const rawVoice = data.voiceStream ?? data.voice ?? data;
  const stream = rawStream && typeof rawStream === "object" ? rawStream : data;
  const voice = rawVoice && typeof rawVoice === "object" ? rawVoice : data;

  const fpsCandidate =
    stream.estimatedFps ??
    stream.fps ??
    stream.currentFps ??
    stream.framesPerSecond ??
    data.estimatedFps ??
    data.fps;
  if (typeof fpsCandidate === "number" && Number.isFinite(fpsCandidate)) {
    state.streamTelemetry.fps = fpsCandidate;
  }

  const diffCandidate =
    stream.lastChangedTileRatio ??
    stream.changedTileRatio ??
    stream.diffRatio ??
    data.lastChangedTileRatio ??
    data.changedTileRatio;
  if (typeof diffCandidate === "number" && Number.isFinite(diffCandidate)) {
    state.streamTelemetry.changedTileRatio = diffCandidate;
  }

  const settledCandidate =
    stream.settled ?? stream.uiSettled ?? stream.isSettled ?? data.settled;
  if (typeof settledCandidate === "boolean") {
    state.streamTelemetry.settled = settledCandidate;
  }

  const totalFrames = stream.totalFramesIngested ?? data.totalFramesIngested;
  if (typeof totalFrames === "number" && Number.isFinite(totalFrames)) {
    state.streamTelemetry.totalFramesIngested = totalFrames;
  }

  const modeCandidate = voice.mode ?? voice.voiceMode ?? data.voiceMode ?? data.mode;
  if (modeCandidate === "hands_free" || modeCandidate === "push_to_talk") {
    state.streamTelemetry.voiceMode = modeCandidate;
  }

  const bargeIn = voice.bargeInCount ?? data.bargeInCount;
  if (typeof bargeIn === "number" && Number.isFinite(bargeIn)) {
    state.streamTelemetry.bargeInCount = bargeIn;
  }

  const ignoredAmbient = voice.ignoredAmbientCount ?? data.ignoredAmbientCount;
  if (typeof ignoredAmbient === "number" && Number.isFinite(ignoredAmbient)) {
    state.streamTelemetry.ignoredAmbientCount = ignoredAmbient;
  }

  const specPrep = voice.speculativePrepCount ?? data.speculativePrepCount;
  if (typeof specPrep === "number" && Number.isFinite(specPrep)) {
    state.streamTelemetry.speculativePrepCount = specPrep;
  }

  const cliObj = data.claudeCli ?? data.worker?.claudeCli;
  if (typeof cliObj === "boolean") {
    state.claudeCli.checked = true;
    state.claudeCli.available = cliObj;
  } else if (cliObj && typeof cliObj === "object") {
    state.claudeCli.checked = true;
    state.claudeCli.available = Boolean(cliObj.available ?? cliObj.installed);
    if (typeof cliObj.complianceNote === "string") {
      state.claudeCli.complianceNote = cliObj.complianceNote;
    }
    if (typeof cliObj.version === "string") {
      state.claudeCli.version = cliObj.version;
    }
  } else if (typeof data.claudeCliAvailable === "boolean") {
    state.claudeCli.checked = true;
    state.claudeCli.available = data.claudeCliAvailable;
  }

  renderStreamTelemetry();
}

function recordIncomingFrameMetrics(snapshot) {
  const now = performance.now();
  state.recentFrameTimes.push(now);
  const cutoff = now - 2000;
  while (state.recentFrameTimes.length > 0 && state.recentFrameTimes[0] < cutoff) {
    state.recentFrameTimes.shift();
  }
  if (state.recentFrameTimes.length >= 2) {
    const spanSec = (state.recentFrameTimes[state.recentFrameTimes.length - 1] - state.recentFrameTimes[0]) / 1000;
    if (spanSec > 0.05) {
      state.streamTelemetry.fps = (state.recentFrameTimes.length - 1) / spanSec;
    }
  }
  if (typeof snapshot.changedTileRatio === "number" && Number.isFinite(snapshot.changedTileRatio)) {
    state.streamTelemetry.changedTileRatio = snapshot.changedTileRatio;
  }
  if (typeof snapshot.settled === "boolean") {
    state.streamTelemetry.settled = snapshot.settled;
  }
  renderStreamTelemetry();
}

function renderSnapshot(snapshot) {
  if (!snapshot) return;
  state.latestSnapshot = snapshot;
  recordIncomingFrameMetrics(snapshot);

  const width = snapshot.display?.widthPoints || 1280;
  const height = snapshot.display?.heightPoints || 800;
  el.vectorOverlay.setAttribute("viewBox", `0 0 ${width} ${height}`);

  el.activeAppPill.textContent = snapshot.activeAppName || snapshot.activeAppBundleId || "Desktop";
  el.activeTitleLabel.textContent = snapshot.activeWindowTitle || "(Untitled Window)";
  el.activeUrlLabel.textContent = snapshot.activeUrl || "";
  el.axNodeCount.textContent = String((snapshot.axNodes || []).length);
  el.frameMetaLabel.textContent = `Frame ${snapshot.frameId} · ${width}×${height}`;

  const redacted = Array.isArray(snapshot.redactedBundles) && snapshot.redactedBundles.length > 0;
  el.privacyShieldBadge.classList.toggle("hidden", !redacted);

  if (redacted) {
    el.viewportEmpty.classList.add("hidden");
    el.viewportImage.classList.add("hidden");
    el.privacyVeil.classList.remove("hidden");
    el.privacyBundlesList.innerHTML = snapshot.redactedBundles
      .map((b) => `<span class="bundle-chip">${escapeHtml(b)}</span>`)
      .join("");
  } else if (snapshot.imageBase64) {
    const mime = snapshot.imageMimeType || "image/jpeg";
    el.viewportImage.src = `data:${mime};base64,${snapshot.imageBase64}`;
    el.viewportImage.classList.remove("hidden");
    el.viewportEmpty.classList.add("hidden");
    el.privacyVeil.classList.add("hidden");
  } else {
    el.viewportImage.classList.add("hidden");
    el.privacyVeil.classList.add("hidden");
    el.viewportEmpty.classList.remove("hidden");
  }

  renderAxBoxes();
  renderAnnotations();
}

function renderAxBoxes() {
  el.axBoxesLayer.innerHTML = "";
  if (!state.showAxBoxes || !state.latestSnapshot?.axNodes?.length) return;

  const ns = "http://www.w3.org/2000/svg";
  for (const node of state.latestSnapshot.axNodes) {
    const g = document.createElementNS(ns, "g");
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", String(node.bounds.x));
    rect.setAttribute("y", String(node.bounds.y));
    rect.setAttribute("width", String(node.bounds.width));
    rect.setAttribute("height", String(node.bounds.height));
    rect.setAttribute("rx", "4");
    rect.setAttribute("class", node.focused ? "ax-box-focused" : "ax-box");
    g.appendChild(rect);

    const text = document.createElementNS(ns, "text");
    text.setAttribute("x", String(node.bounds.x + 4));
    text.setAttribute("y", String(Math.max(12, node.bounds.y - 3)));
    text.setAttribute("class", "ax-label-text");
    text.textContent = `${node.role}: ${node.title || node.id}`.slice(0, 34);
    g.appendChild(text);

    el.axBoxesLayer.appendChild(g);
  }
}

function ensureArrowheadMarker(color) {
  if (!el.vectorOverlayDefs) return "skydive-arrowhead";
  const safeKey = String(color || "#3B82F6").replace(/[^a-zA-Z0-9]/g, "");
  const markerId = `skydive-arrow-${safeKey || "default"}`;
  if (document.getElementById(markerId)) {
    return markerId;
  }
  const ns = "http://www.w3.org/2000/svg";
  const marker = document.createElementNS(ns, "marker");
  marker.setAttribute("id", markerId);
  marker.setAttribute("markerWidth", "10");
  marker.setAttribute("markerHeight", "7");
  marker.setAttribute("refX", "8");
  marker.setAttribute("refY", "3.5");
  marker.setAttribute("orient", "auto");
  const poly = document.createElementNS(ns, "polygon");
  poly.setAttribute("points", "0 0, 10 3.5, 0 7");
  poly.setAttribute("fill", color || "#3B82F6");
  marker.appendChild(poly);
  el.vectorOverlayDefs.appendChild(marker);
  return markerId;
}

function clampPct(value, min = 2, max = 92) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function renderAnnotations() {
  el.annotationsSvgLayer.innerHTML = "";
  el.htmlOverlay.innerHTML = "";

  const width = state.latestSnapshot?.display?.widthPoints || 1280;
  const height = state.latestSnapshot?.display?.heightPoints || 800;
  const ns = "http://www.w3.org/2000/svg";

  for (const ann of state.annotations) {
    const color = ann.color || "#3B82F6";

    if (ann.kind === "cursor_point") {
      moveCursor(ann.x, ann.y);
      continue;
    }

    if (ann.kind === "circle") {
      const r = Math.max(16, (ann.width || 48) / 2);
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", "annotation-circle-group");
      g.setAttribute("data-annotation-id", ann.id);
      g.setAttribute("data-annotation-kind", "circle");

      const pulse = document.createElementNS(ns, "circle");
      pulse.setAttribute("cx", String(ann.x));
      pulse.setAttribute("cy", String(ann.y));
      pulse.setAttribute("r", String(r + 5));
      pulse.setAttribute("stroke", color);
      pulse.setAttribute("class", "annotation-pulse-ring");
      g.appendChild(pulse);

      const circle = document.createElementNS(ns, "circle");
      circle.setAttribute("cx", String(ann.x));
      circle.setAttribute("cy", String(ann.y));
      circle.setAttribute("r", String(r));
      circle.setAttribute("fill", ann.backgroundColor || "rgba(59,130,246,0.1)");
      circle.setAttribute("stroke", color);
      circle.setAttribute("stroke-width", "3");
      circle.setAttribute("class", "annotation-circle");
      g.appendChild(circle);

      if (ann.text) {
        const tag = document.createElementNS(ns, "text");
        tag.setAttribute("x", String(ann.x));
        tag.setAttribute("y", String(ann.y + r + 16));
        tag.setAttribute("text-anchor", "middle");
        tag.setAttribute("class", "annotation-svg-tag");
        tag.textContent = ann.text;
        g.appendChild(tag);
      }

      el.annotationsSvgLayer.appendChild(g);
    } else if (ann.kind === "box") {
      const w = ann.width || 120;
      const h = ann.height || 44;
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", "annotation-box-group");
      g.setAttribute("data-annotation-id", ann.id);
      g.setAttribute("data-annotation-kind", "box");

      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", String(ann.x));
      rect.setAttribute("y", String(ann.y));
      rect.setAttribute("width", String(w));
      rect.setAttribute("height", String(h));
      rect.setAttribute("rx", "6");
      rect.setAttribute("fill", ann.backgroundColor || "rgba(59,130,246,0.12)");
      rect.setAttribute("stroke", color);
      rect.setAttribute("stroke-width", "2.5");
      rect.setAttribute("class", "annotation-box");
      g.appendChild(rect);

      if (ann.text) {
        const tag = document.createElementNS(ns, "text");
        tag.setAttribute("x", String(ann.x + 6));
        tag.setAttribute("y", String(Math.max(14, ann.y - 6)));
        tag.setAttribute("class", "annotation-svg-tag");
        tag.textContent = ann.text;
        g.appendChild(tag);
      }

      el.annotationsSvgLayer.appendChild(g);
    } else if (ann.kind === "arrow") {
      const toX = ann.toX ?? ann.x + 80;
      const toY = ann.toY ?? ann.y + 40;
      const markerId = ensureArrowheadMarker(color);
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", "annotation-arrow-group");
      g.setAttribute("data-annotation-id", ann.id);
      g.setAttribute("data-annotation-kind", "arrow");

      const originDot = document.createElementNS(ns, "circle");
      originDot.setAttribute("cx", String(ann.x));
      originDot.setAttribute("cy", String(ann.y));
      originDot.setAttribute("r", "4");
      originDot.setAttribute("fill", color);
      g.appendChild(originDot);

      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", String(ann.x));
      line.setAttribute("y1", String(ann.y));
      line.setAttribute("x2", String(toX));
      line.setAttribute("y2", String(toY));
      line.setAttribute("stroke", color);
      line.setAttribute("stroke-width", "3");
      line.setAttribute("stroke-linecap", "round");
      line.setAttribute("marker-end", `url(#${markerId})`);
      line.setAttribute("class", "annotation-arrow");
      g.appendChild(line);

      if (ann.text) {
        const dx = toX - ann.x;
        const dy = toY - ann.y;
        const len = Math.hypot(dx, dy) || 1;
        let nx = -dy / len;
        let ny = dx / len;
        // Prefer the upper normal (negative Y in SVG screen coordinates) so labels sit above the shaft
        if (ny > 0 || (ny === 0 && nx < 0)) {
          nx = -nx;
          ny = -ny;
        }
        const normalOffset = 16;
        const labelX = Math.round((ann.x + toX) / 2 + nx * normalOffset);
        const labelY = Math.round((ann.y + toY) / 2 + ny * normalOffset);
        const anchor = nx > 0.2 ? "start" : nx < -0.2 ? "end" : "middle";

        const tag = document.createElementNS(ns, "text");
        tag.setAttribute("x", String(labelX));
        tag.setAttribute("y", String(labelY));
        tag.setAttribute("text-anchor", anchor);
        if (Math.abs(ny) < 0.2) {
          tag.setAttribute("dominant-baseline", "middle");
        }
        tag.setAttribute("class", "annotation-svg-tag");
        tag.textContent = ann.text;
        g.appendChild(tag);
      }

      el.annotationsSvgLayer.appendChild(g);
    } else if (ann.kind === "label") {
      const pill = document.createElement("div");
      pill.className = "overlay-label-pill";
      pill.dataset.annotationId = ann.id;
      pill.dataset.annotationKind = "label";
      pill.style.left = `${clampPct((ann.x / width) * 100, 1, 82)}%`;
      pill.style.top = `${clampPct((ann.y / height) * 100, 2, 90)}%`;
      pill.style.background = ann.backgroundColor || color;
      if (ann.backgroundColor && ann.color && ann.backgroundColor !== ann.color) {
        pill.style.borderColor = ann.color;
        pill.innerHTML = `<span class="overlay-label-dot" style="background:${escapeHtml(ann.color)}"></span><span>${escapeHtml(ann.text || "Note")}</span>`;
      } else {
        pill.innerHTML = `<span>${escapeHtml(ann.text || "Note")}</span>`;
      }
      if (ann.dismissible !== false) {
        const xBtn = document.createElement("button");
        xBtn.type = "button";
        xBtn.className = "dismiss-x";
        xBtn.setAttribute("aria-label", `Dismiss ${ann.text || "label"}`);
        xBtn.textContent = "×";
        xBtn.addEventListener("click", () => dismissAnnotation(ann.id));
        pill.appendChild(xBtn);
      }
      el.htmlOverlay.appendChild(pill);
    } else if (ann.kind === "checklist") {
      const items = Array.isArray(ann.items) ? ann.items : [];
      const card = document.createElement("div");
      card.className = "overlay-checklist-card";
      card.dataset.annotationId = ann.id;
      card.dataset.annotationKind = "checklist";
      card.style.left = `${clampPct((ann.x / width) * 100, 1, 68)}%`;
      card.style.top = `${clampPct((ann.y / height) * 100, 2, 74)}%`;
      if (ann.backgroundColor) {
        card.style.background = ann.backgroundColor;
      }
      if (ann.color) {
        card.style.borderColor = ann.color;
      }

      const checkedCount = items.filter((item) => item.checked).length;
      const totalCount = items.length;
      const pct = totalCount > 0 ? Math.round((checkedCount / totalCount) * 100) : 0;

      const head = document.createElement("div");
      head.className = "checklist-head";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = ann.text || "Checklist";
      head.appendChild(titleSpan);

      const headRight = document.createElement("div");
      headRight.className = "checklist-head-right";

      const progressBadge = document.createElement("span");
      progressBadge.className = "checklist-progress-badge";
      progressBadge.textContent = `${checkedCount}/${totalCount}`;
      headRight.appendChild(progressBadge);

      if (ann.dismissible !== false) {
        const xBtn = document.createElement("button");
        xBtn.type = "button";
        xBtn.className = "dismiss-x";
        xBtn.setAttribute("aria-label", `Dismiss ${ann.text || "checklist"}`);
        xBtn.textContent = "×";
        xBtn.addEventListener("click", () => dismissAnnotation(ann.id));
        headRight.appendChild(xBtn);
      }
      head.appendChild(headRight);
      card.appendChild(head);

      const progressTrack = document.createElement("div");
      progressTrack.className = "checklist-progress-track";
      const progressFill = document.createElement("div");
      progressFill.className = "checklist-progress-fill";
      progressFill.style.width = `${pct}%`;
      progressTrack.appendChild(progressFill);
      card.appendChild(progressTrack);

      const updateProgress = () => {
        const done = items.filter((item) => item.checked).length;
        const ratio = items.length > 0 ? Math.round((done / items.length) * 100) : 0;
        progressBadge.textContent = `${done}/${items.length}`;
        progressFill.style.width = `${ratio}%`;
      };

      for (const item of items) {
        const row = document.createElement("label");
        row.className = `checklist-item${item.checked ? " checked" : ""}`;
        row.dataset.itemId = item.id;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = Boolean(item.checked);
        cb.addEventListener("change", () => {
          item.checked = cb.checked;
          row.classList.toggle("checked", item.checked);
          updateProgress();
        });
        const span = document.createElement("span");
        span.textContent = item.text;
        row.appendChild(cb);
        row.appendChild(span);
        card.appendChild(row);
      }
      el.htmlOverlay.appendChild(card);
    }
  }
}

function dismissAnnotation(annotationId) {
  state.annotations = state.annotations.filter((a) => a.id !== annotationId);
  renderAnnotations();
  wsSend({ type: "clear_annotation", annotationId });
  fetch(`/api/annotations?id=${encodeURIComponent(annotationId)}`, { method: "DELETE" }).catch(() => {});
}

function renderConfirmationToast(confirmation) {
  state.pendingConfirmation = confirmation;
  if (!confirmation) {
    el.confirmationToast.classList.add("hidden");
    return;
  }

  const risk = confirmation.safety?.risk || "high";
  el.confirmRiskBadge.textContent = `${risk.toUpperCase()} RISK`;
  el.confirmRiskBadge.className = `risk-badge risk-${risk}`;
  el.confirmCategoryBadge.textContent = confirmation.safety?.category || "unknown";
  el.confirmFpBadge.textContent = `fp: ${(confirmation.safety?.targetFingerprint || "").slice(0, 12)}`;

  const action = confirmation.action || {};
  const label = action.label || action.text || action.url || action.command || "";
  el.confirmActionTitle.textContent = `Approve ${action.type || "action"}${label ? `: "${label}"` : ""}`;
  el.confirmReason.textContent = confirmation.safety?.reason || "Action requires explicit user approval.";
  el.confirmApp.textContent = confirmation.activeAppBundleId || "unknown";
  el.confirmWindow.textContent = confirmation.activeWindowTitle || "(untitled)";

  el.confirmationToast.classList.remove("hidden");
}

function respondConfirmation(approved) {
  const conf = state.pendingConfirmation;
  if (!conf) return;
  const payload = {
    type: "confirmation_response",
    confirmationId: conf.confirmationId,
    approved,
  };
  if (state.latestSnapshot) {
    if (typeof state.latestSnapshot.activeAppBundleId === "string") {
      payload.currentActiveAppBundleId = state.latestSnapshot.activeAppBundleId;
    }
    if (typeof state.latestSnapshot.activeWindowTitle === "string") {
      payload.currentActiveWindowTitle = state.latestSnapshot.activeWindowTitle;
    }
  }
  wsSend(payload);
  renderConfirmationToast(null);
}

function renderTelemetry() {
  const steps = state.telemetrySteps;
  el.kpiSteps.textContent = String(steps.length);

  if (steps.length === 0) {
    el.kpiLatency.textContent = "0 ms";
    el.kpiCost.textContent = "$0.0000";
    el.telemetryBody.innerHTML = `<tr class="empty-row"><td colspan="5">No telemetry steps recorded yet.</td></tr>`;
    return;
  }

  const avgMs = steps.reduce((acc, s) => acc + (Number(s.latencyMs) || 0), 0) / steps.length;
  const totalCost = steps.reduce((acc, s) => acc + (Number(s.costUsdEstimate) || 0), 0);
  el.kpiLatency.textContent = formatDurationMs(avgMs, true);
  el.kpiCost.textContent = `$${totalCost.toFixed(4)}`;

  const maxLatency = Math.max(200, ...steps.map((s) => Number(s.latencyMs) || 0));
  el.telemetryBody.innerHTML = steps
    .slice(-50)
    .reverse()
    .map((s) => {
      const tm = tierMeta(s.tier);
      const barPx = Math.max(4, Math.round(((Number(s.latencyMs) || 0) / maxLatency) * 26));
      return `
        <tr data-step="${s.turnId}-${s.stepIndex}">
          <td><span class="tier-badge ${tm.cls}">${tm.label}</span></td>
          <td>
            <div class="model-cell-provider">${escapeHtml(s.provider)}</div>
            <div class="model-cell-name">${escapeHtml(s.model)}</div>
          </td>
          <td>
            <div class="latency-bar-wrap">
              <span class="latency-bar" style="width:${barPx}px"></span>
              <span>${formatDurationMs(s.latencyMs, false)}</span>
            </div>
          </td>
          <td style="font-family:var(--mono);">$${(Number(s.costUsdEstimate) || 0).toFixed(4)}</td>
          <td><span class="status-pill st-${escapeHtml(s.status)}">${escapeHtml(s.status)}</span></td>
        </tr>`;
    })
    .join("");
}

function renderPrivacyChips() {
  el.privacyChips.innerHTML = "";
  for (const bundle of state.privacyBlackoutBundles) {
    const chip = document.createElement("span");
    chip.className = "bundle-chip";
    chip.innerHTML = `<span>${escapeHtml(bundle)}</span>`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "×";
    btn.title = `Remove ${bundle}`;
    btn.addEventListener("click", () => {
      state.privacyBlackoutBundles = state.privacyBlackoutBundles.filter((b) => b !== bundle);
      renderPrivacyChips();
    });
    chip.appendChild(btn);
    el.privacyChips.appendChild(chip);
  }
}

function renderQuotaWindow(barEl, labelEl, win, fallbackText) {
  if (!win || typeof win !== "object") {
    barEl.style.width = "0%";
    labelEl.textContent = fallbackText;
    return;
  }
  let usedPct = typeof win.usedPct === "number" ? win.usedPct : typeof win.used_pct === "number" ? win.used_pct : null;
  let remainingPct =
    typeof win.remainingPct === "number"
      ? win.remainingPct
      : typeof win.remaining_pct === "number"
        ? win.remaining_pct
        : null;

  if (usedPct === null && remainingPct !== null) {
    usedPct = 100 - remainingPct;
  } else if (remainingPct === null && usedPct !== null) {
    remainingPct = 100 - usedPct;
  }

  const clampedUsed = usedPct !== null && Number.isFinite(usedPct) ? Math.max(0, Math.min(100, usedPct)) : 0;
  const clampedRemaining =
    remainingPct !== null && Number.isFinite(remainingPct) ? Math.max(0, Math.min(100, Math.round(remainingPct))) : null;

  barEl.style.width = `${clampedUsed}%`;
  if (typeof win.remainingLabel === "string" && win.remainingLabel.trim()) {
    labelEl.textContent = win.remainingLabel;
  } else if (clampedRemaining !== null) {
    labelEl.textContent = `${clampedRemaining}% left`;
  } else {
    labelEl.textContent = fallbackText;
  }
}

function renderQuotaUnconfigured(labelText = "Not configured") {
  el.quota5hBar.style.width = "0%";
  el.quota5hLabel.textContent = labelText;
  el.quotaWeeklyBar.style.width = "0%";
  el.quotaWeeklyLabel.textContent = labelText;
  el.quotaMonthlyBar.style.width = "0%";
  el.quotaMonthlyLabel.textContent = labelText;
}

async function fetchOpenCodeUsage() {
  try {
    const usageRes = await fetch("/api/opencode/usage");
    if (!usageRes.ok) {
      renderQuotaUnconfigured("Unavailable");
      return;
    }
    const data = await usageRes.json();
    if (!data || data.configured === false) {
      renderQuotaUnconfigured("Not configured");
      return;
    }
    if (!data.ok || !data.usage) {
      renderQuotaUnconfigured("Unavailable");
      return;
    }
    const u = data.usage;
    const w = u.windows || u;
    renderQuotaWindow(el.quota5hBar, el.quota5hLabel, w.fiveHour || w.five_hour || w["5h"], "—");
    renderQuotaWindow(el.quotaWeeklyBar, el.quotaWeeklyLabel, w.weekly || w.week, "—");
    renderQuotaWindow(el.quotaMonthlyBar, el.quotaMonthlyLabel, w.monthly || w.month, "—");
  } catch {
    renderQuotaUnconfigured("Unavailable");
  }
}

async function fetchLatestSnapshot() {
  try {
    const snapRes = await fetch("/api/snapshot");
    if (snapRes.ok) {
      const data = await snapRes.json();
      const snapshot = data && typeof data === "object" && "snapshot" in data ? data.snapshot : data;
      if (snapshot) {
        renderSnapshot(snapshot);
      }
    }
  } catch {
    // Optional snapshot bootstrap
  }
}

let streamStatusInFlight = false;
let streamStatusPending = false;
let lastStreamStatusFetchMs = 0;
let streamStatusTimer = null;

async function fetchStreamStatus() {
  if (streamStatusInFlight) {
    streamStatusPending = true;
    return;
  }
  streamStatusInFlight = true;
  lastStreamStatusFetchMs = performance.now();
  try {
    const res = await fetch("/api/stream/status");
    if (res.ok) {
      const data = await res.json();
      applyStreamStatusPayload(data);
    }
  } catch {
    // Optional M2 stream status endpoint
  } finally {
    streamStatusInFlight = false;
    if (streamStatusPending) {
      streamStatusPending = false;
      void fetchStreamStatus();
    }
  }
}

function scheduleStreamStatusRefresh(immediate = false) {
  if (immediate) {
    if (streamStatusTimer) {
      clearTimeout(streamStatusTimer);
      streamStatusTimer = null;
    }
    void fetchStreamStatus();
    return;
  }
  const elapsed = performance.now() - lastStreamStatusFetchMs;
  if (elapsed >= 180 && !streamStatusInFlight) {
    void fetchStreamStatus();
    return;
  }
  if (!streamStatusTimer) {
    const delay = Math.max(40, 180 - elapsed);
    streamStatusTimer = setTimeout(() => {
      streamStatusTimer = null;
      void fetchStreamStatus();
    }, delay);
  }
}

async function fetchClaudeCliStatus() {
  try {
    const res = await fetch("/api/worker/claude-cli");
    if (res.ok) {
      const data = await res.json();
      state.claudeCli.checked = true;
      state.claudeCli.available = Boolean(data.available ?? data.installed);
      if (typeof data.complianceNote === "string") {
        state.claudeCli.complianceNote = data.complianceNote;
      }
      if (typeof data.version === "string") {
        state.claudeCli.version = data.version;
      }
      renderStreamTelemetry();
      return;
    }
  } catch {
    // Endpoint may not be available on older daemon builds
  }
  if (!state.claudeCli.checked) {
    state.claudeCli.checked = true;
    state.claudeCli.available = false;
    renderStreamTelemetry();
  }
}

async function fetchAnnotations() {
  try {
    const res = await fetch("/api/annotations");
    if (res.ok) {
      const data = await res.json();
      const list = Array.isArray(data) ? data : data.annotations;
      if (Array.isArray(list)) {
        state.annotations = list;
        renderAnnotations();
      }
    }
  } catch {
    // Optional REST annotations bootstrap
  }
}

function normalizeMemoryPressure(raw) {
  const value = String(raw || "normal").toLowerCase();
  if (value === "critical") return "critical";
  if (value === "warning") return "warning";
  return "normal";
}

function applyLocalStatusPayload(data) {
  if (!data || typeof data !== "object") return;
  const sidecar = (data.sidecar && typeof data.sidecar === "object" ? data.sidecar : null)
    || (data.mlxHealth && typeof data.mlxHealth === "object" ? data.mlxHealth : null)
    || (data.health && typeof data.health === "object" ? data.health : null);
  const metrics = data.metrics && typeof data.metrics === "object" ? data.metrics : null;

  const healthyCandidate =
    data.mlxHealthy ??
    data.sidecarHealthy ??
    data.online ??
    data.healthy ??
    sidecar?.healthy ??
    sidecar?.ok;
  if (typeof healthyCandidate === "boolean") {
    state.localStatus.mlxHealthy = healthyCandidate;
  }

  if (typeof data.localModelsEnabled === "boolean") {
    state.localStatus.localModelsEnabled = data.localModelsEnabled;
  }

  const backendCandidate =
    data.backend ??
    data.mlxBackend ??
    sidecar?.backend ??
    sidecar?.runtime;
  if (typeof backendCandidate === "string" && backendCandidate.trim()) {
    state.localStatus.backend = backendCandidate.trim();
  } else if (!state.localStatus.mlxHealthy) {
    state.localStatus.backend = "offline";
  }

  const modelsCandidate =
    data.mlxLoadedModels ??
    data.loadedModels ??
    sidecar?.loadedModels ??
    sidecar?.loaded_models;
  if (Array.isArray(modelsCandidate)) {
    state.localStatus.loadedModels = modelsCandidate.map((m) => String(m)).filter(Boolean);
  }

  const pressureCandidate =
    data.memoryPressure ??
    data.memoryPressureLevel ??
    sidecar?.memoryPressure ??
    sidecar?.memory_pressure;
  if (typeof pressureCandidate === "string" && pressureCandidate.trim()) {
    state.localStatus.memoryPressure = normalizeMemoryPressure(pressureCandidate);
  }

  const localHits =
    data.localHitsCount ??
    data.localHits ??
    metrics?.localHitsCount ??
    metrics?.localHits;
  if (typeof localHits === "number" && Number.isFinite(localHits)) {
    state.localStatus.localHitsCount = localHits;
  }

  const escalations =
    data.escalationsCount ??
    data.cloudEscalationsCount ??
    data.escalations ??
    metrics?.escalationsCount ??
    metrics?.cloudEscalationsCount ??
    metrics?.escalations;
  if (typeof escalations === "number" && Number.isFinite(escalations)) {
    state.localStatus.escalationsCount = escalations;
  }

  const macroHits =
    data.macroHitsCount ??
    data.macroHits ??
    metrics?.macroHitsCount ??
    metrics?.macroHits;
  if (typeof macroHits === "number" && Number.isFinite(macroHits)) {
    state.localStatus.macroHitsCount = macroHits;
  }

  renderLocalStatus();
}

function renderLocalStatus() {
  const ls = state.localStatus;

  if (el.localSidecarBadge) {
    el.localSidecarBadge.textContent = ls.mlxHealthy ? "Online" : "Offline";
    el.localSidecarBadge.className = `mini-tag ${ls.mlxHealthy ? "tag-green" : "tag-red"}`;
  }

  if (el.localBackendValue) {
    el.localBackendValue.textContent = ls.backend || (ls.mlxHealthy ? "mlx" : "offline");
  }

  if (el.localMemoryBadge) {
    const level = normalizeMemoryPressure(ls.memoryPressure);
    const label = level === "critical" ? "Critical" : level === "warning" ? "Warning" : "Normal";
    const cls = level === "critical" ? "tag-red" : level === "warning" ? "tag-amber" : "tag-green";
    el.localMemoryBadge.textContent = label;
    el.localMemoryBadge.className = `mini-tag ${cls}`;
  }

  if (el.localLoadedModels) {
    if (Array.isArray(ls.loadedModels) && ls.loadedModels.length > 0) {
      el.localLoadedModels.innerHTML = ls.loadedModels
        .map((modelName) => `<span class="model-chip">${escapeHtml(modelName)}</span>`)
        .join("");
    } else {
      el.localLoadedModels.innerHTML = `<span class="model-chip model-chip-empty">No models loaded</span>`;
    }
  }

  if (el.localHitsCount) {
    el.localHitsCount.textContent = String(ls.localHitsCount || 0);
  }
  if (el.localEscalationsCount) {
    el.localEscalationsCount.textContent = String(ls.escalationsCount || 0);
  }
  if (el.localMacroHitsCount) {
    el.localMacroHitsCount.textContent = String(ls.macroHitsCount || 0);
  }
}

async function fetchLocalStatus() {
  try {
    const res = await fetch("/api/local/status");
    if (res.ok) {
      const data = await res.json();
      applyLocalStatusPayload(data);
    }
  } catch {
    // Optional M3 local status endpoint
  }
}

function setMacroActionFeedback(message, isError = false) {
  if (!el.macroActionStatus) return;
  if (!message) {
    el.macroActionStatus.classList.add("hidden");
    el.macroActionStatus.classList.remove("error");
    el.macroActionStatus.textContent = "";
    return;
  }
  el.macroActionStatus.textContent = message;
  el.macroActionStatus.classList.toggle("error", isError);
  el.macroActionStatus.classList.remove("hidden");
}

function formatMacroLatencyLabel(avgLatencyMs) {
  const val = Number(avgLatencyMs);
  if (!Number.isFinite(val) || val <= 0) {
    return "<50ms";
  }
  if (val < 50) {
    return `${formatDurationMs(val, false)} (<50ms)`;
  }
  return formatDurationMs(val, false);
}

function renderMacros() {
  if (!el.macrosList) return;
  const macros = Array.isArray(state.macros) ? state.macros : [];
  if (macros.length === 0) {
    el.macrosList.innerHTML = `<div class="macros-empty">No compiled macros yet. Run a task and click Compile Last Run.</div>`;
    return;
  }

  el.macrosList.innerHTML = "";
  for (const macro of macros) {
    const triggerPhrase = Array.isArray(macro.triggerPhrases) && macro.triggerPhrases.length > 0
      ? String(macro.triggerPhrases[0])
      : String(macro.triggerPhrase || macro.trigger || macro.name || "");
    const hitCount = Number.isFinite(Number(macro.hitCount)) ? Number(macro.hitCount) : 0;
    const avgLatencyLabel = formatMacroLatencyLabel(macro.avgLatencyMs);

    const card = document.createElement("div");
    card.className = "macro-item";
    card.dataset.macroId = String(macro.id || "");

    const head = document.createElement("div");
    head.className = "macro-item-head";
    const nameEl = document.createElement("span");
    nameEl.className = "macro-name";
    nameEl.textContent = macro.name || triggerPhrase || "Compiled Macro";
    nameEl.title = nameEl.textContent;
    const latencyEl = document.createElement("span");
    latencyEl.className = "macro-latency-badge";
    latencyEl.textContent = avgLatencyLabel;
    head.appendChild(nameEl);
    head.appendChild(latencyEl);

    const triggerEl = document.createElement("div");
    triggerEl.className = "macro-trigger";
    triggerEl.textContent = triggerPhrase;
    triggerEl.title = triggerPhrase;

    const foot = document.createElement("div");
    foot.className = "macro-item-foot";
    const statsEl = document.createElement("span");
    statsEl.className = "macro-stats";
    statsEl.textContent = `Hits: ${hitCount} · Avg: ${avgLatencyLabel}`;

    const actions = document.createElement("div");
    actions.className = "macro-actions";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "mini-btn macro-run-btn";
    runBtn.textContent = "Run";
    runBtn.addEventListener("click", () => {
      void runCompiledMacro(triggerPhrase);
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mini-btn macro-del-btn";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      void deleteCompiledMacro(macro.id);
    });

    actions.appendChild(runBtn);
    actions.appendChild(delBtn);
    foot.appendChild(statsEl);
    foot.appendChild(actions);

    card.appendChild(head);
    card.appendChild(triggerEl);
    card.appendChild(foot);
    el.macrosList.appendChild(card);
  }
}

async function fetchMacros() {
  try {
    const res = await fetch("/api/macros");
    if (res.ok) {
      const data = await res.json();
      const list = Array.isArray(data) ? data : data.macros;
      if (Array.isArray(list)) {
        state.macros = list;
        renderMacros();
      }
    }
  } catch {
    // Optional M3 macros endpoint
  }
}

async function simulateMemoryPressure(level) {
  const freeRamMb = level === "critical" ? 256 : 8192;
  if (el.memPressureNormalBtn) el.memPressureNormalBtn.disabled = true;
  if (el.memPressureCriticalBtn) el.memPressureCriticalBtn.disabled = true;
  try {
    const res = await fetch("/api/local/memory-pressure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level, freeRamMb }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      applyLocalStatusPayload(data);
      el.statusMessageLabel.textContent = `Simulated ${level} memory pressure (${freeRamMb} MB free)`;
    }
    await fetchLocalStatus();
  } catch {
    // Ignore transient network errors
  } finally {
    if (el.memPressureNormalBtn) el.memPressureNormalBtn.disabled = false;
    if (el.memPressureCriticalBtn) el.memPressureCriticalBtn.disabled = false;
  }
}

async function compileLastRun() {
  if (el.compileLastRunBtn) el.compileLastRunBtn.disabled = true;
  setMacroActionFeedback("Compiling last run…");
  try {
    const res = await fetch("/api/macros/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMacroActionFeedback(data.error || `Compile failed (HTTP ${res.status})`, true);
      return;
    }
    setMacroActionFeedback(`Compiled macro: ${data.macro?.name || "Success"}`);
    await Promise.all([fetchMacros(), fetchLocalStatus()]);
  } catch (err) {
    setMacroActionFeedback(err instanceof Error ? err.message : String(err), true);
  } finally {
    if (el.compileLastRunBtn) el.compileLastRunBtn.disabled = false;
  }
}

async function runCompiledMacro(triggerPhrase) {
  const text = String(triggerPhrase || "").trim();
  if (!text) return;
  const sent = wsSend({
    type: "submit_instruction",
    text,
    source: "text",
    maxSteps: 12,
  });
  if (!sent) {
    try {
      await fetch("/api/instruct", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, source: "text", maxSteps: 12 }),
      });
    } catch {
      // Best effort fallback
    }
  }
  el.statusMessageLabel.textContent = `Replaying macro: ${text}`;
  setTimeout(() => {
    void Promise.all([fetchMacros(), fetchLocalStatus()]);
  }, 300);
}

async function deleteCompiledMacro(id) {
  if (!id) return;
  try {
    const res = await fetch(`/api/macros?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      state.macros = state.macros.filter((m) => m.id !== id);
      renderMacros();
      setMacroActionFeedback("Deleted macro");
      void fetchLocalStatus();
    }
  } catch {
    setMacroActionFeedback("Failed to delete macro", true);
  }
}

async function toggleVoiceMode() {
  const nextMode = state.streamTelemetry.voiceMode === "hands_free" ? "push_to_talk" : "hands_free";
  if (el.voiceModeToggleBtn) el.voiceModeToggleBtn.disabled = true;
  try {
    const res = await fetch("/api/voice/mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: nextMode }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      applyStreamStatusPayload(data);
      const resolvedMode = data.voiceStream?.mode ?? data.mode ?? data.voiceMode ?? nextMode;
      if (resolvedMode === "hands_free" || resolvedMode === "push_to_talk") {
        state.streamTelemetry.voiceMode = resolvedMode;
      }
      renderStreamTelemetry();
      el.statusMessageLabel.textContent = `Voice mode switched to ${
        state.streamTelemetry.voiceMode === "hands_free" ? "Hands-Free" : "Push-to-Talk"
      }`;
      await fetchStreamStatus();
    } else {
      state.streamTelemetry.voiceMode = nextMode;
      renderStreamTelemetry();
    }
  } catch {
    state.streamTelemetry.voiceMode = nextMode;
    renderStreamTelemetry();
  } finally {
    if (el.voiceModeToggleBtn) el.voiceModeToggleBtn.disabled = false;
  }
}

function sendSimulatedAudioChunk(transcriptPartial, isFinal = true, rmsLevel = 0.45) {
  const trimmed = String(transcriptPartial || "").trim();
  if (!trimmed) return;
  const sent = wsSend({
    type: "audio_chunk",
    pcm16Base64: "",
    sampleRateHz: 16000,
    transcriptPartial: trimmed,
    isFinal,
    rmsLevel,
  });
  if (el.voiceSimStatus) {
    el.voiceSimStatus.textContent = sent ? (isFinal ? "Sent final" : "Sent partial") : "WS offline";
  }
  setTimeout(() => {
    void fetchStreamStatus();
  }, 180);
}

function handleDaemonMessage(msg) {
  switch (msg.type) {
    case "frame_update":
      renderSnapshot(msg.snapshot);
      scheduleStreamStatusRefresh(false);
      break;
    case "turn_started":
      el.statusMessageLabel.textContent = `Turn #${msg.turnId}: ${msg.instruction}`;
      break;
    case "execute_actions":
      setActiveTier(msg.tier);
      for (const act of msg.actions || []) {
        if ((act.type === "click" || act.type === "move") && typeof act.x === "number") {
          moveCursor(act.x, act.y);
        } else if (act.type === "annotate" && act.annotation) {
          state.annotations.push(act.annotation);
          renderAnnotations();
        }
      }
      break;
    case "request_confirmation":
      renderConfirmationToast(msg.confirmation);
      break;
    case "overlay_update":
      state.annotations = msg.annotations || [];
      renderAnnotations();
      break;
    case "telemetry":
      if (msg.step) {
        state.telemetrySteps.push(msg.step);
        setActiveTier(msg.step.tier);
        renderTelemetry();
      }
      break;
    case "status":
      setDaemonState(msg.state || "idle");
      if (msg.message) el.statusMessageLabel.textContent = msg.message;
      if (msg.state === "idle") {
        renderConfirmationToast(null);
      }
      break;
    case "turn_completed":
      el.statusMessageLabel.textContent = `${msg.summary} (${formatDurationMs(msg.totalLatencyMs, false)})`;
      renderConfirmationToast(null);
      void fetchLatestSnapshot();
      scheduleStreamStatusRefresh(true);
      void Promise.all([fetchLocalStatus(), fetchMacros()]);
      break;
  }
}

function connectWebSocket() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${location.host}/ws?role=console`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener("open", () => {
    state.connected = true;
    state.reconnectDelayMs = 600;
    el.connDot.classList.add("connected");
    el.connDot.classList.remove("disconnected");
    wsSend({ type: "register", role: "console", clientName: "web-console" });
  });

  ws.addEventListener("message", (event) => {
    try {
      handleDaemonMessage(JSON.parse(event.data));
    } catch {
      // Ignore non-JSON frame
    }
  });

  ws.addEventListener("close", () => {
    state.connected = false;
    el.connDot.classList.remove("connected");
    el.connDot.classList.add("disconnected");
    setDaemonState("reconnecting");
    setTimeout(connectWebSocket, state.reconnectDelayMs);
    state.reconnectDelayMs = Math.min(5000, state.reconnectDelayMs * 1.5);
  });
}

async function refreshSiwcStatus() {
  try {
    const statusRes = await fetch("/api/status");
    if (statusRes.ok) {
      const data = await statusRes.json();
      if (data.siwc && typeof data.siwc.authenticated === "boolean") {
        state.openaiSiwcConnected = data.siwc.authenticated;
        updateSiwcBadge();
        if (state.openaiSiwcConnected && el.siwcAuthOutput) {
          el.siwcAuthOutput.classList.add("hidden");
        }
      }
    }
  } catch {
    // Ignore transient errors
  }
}

async function bootstrapFromRest() {
  await fetchLatestSnapshot();

  try {
    const statusRes = await fetch("/api/status");
    if (statusRes.ok) {
      const data = await statusRes.json();
      if (data.state) setDaemonState(data.state);
      if (data.message) el.statusMessageLabel.textContent = data.message;
      if (Array.isArray(data.annotations)) {
        state.annotations = data.annotations;
        renderAnnotations();
      }
      if (Array.isArray(data.pendingConfirmations) && data.pendingConfirmations.length > 0) {
        renderConfirmationToast(data.pendingConfirmations[0]);
      }
      if (data.siwc && typeof data.siwc.authenticated === "boolean") {
        state.openaiSiwcConnected = data.siwc.authenticated;
        updateSiwcBadge();
      }
    }
  } catch {
    // Daemon may not be reachable yet
  }

  try {
    const telRes = await fetch("/api/telemetry");
    if (telRes.ok) {
      const data = await telRes.json();
      const steps = Array.isArray(data) ? data : data.steps || [];
      if (steps.length > 0) {
        state.telemetrySteps = steps;
        const latestStep = steps[steps.length - 1];
        if (latestStep?.tier) {
          setActiveTier(latestStep.tier);
        }
        renderTelemetry();
      }
    }
  } catch {
    // Best-effort telemetry bootstrap
  }

  try {
    const cfgRes = await fetch("/api/config");
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      applyPublicConfig(cfg);
    }
  } catch {
    // Best-effort config bootstrap
  }

  await fetchOpenCodeUsage();
  await Promise.all([
    fetchStreamStatus(),
    fetchClaudeCliStatus(),
    fetchAnnotations(),
    fetchLocalStatus(),
    fetchMacros(),
  ]);
}

function updateSiwcBadge() {
  el.siwcStatusBadge.textContent = state.openaiSiwcConnected ? "Connected" : "Disconnected";
  el.siwcStatusBadge.className = `mini-tag ${state.openaiSiwcConnected ? "tag-green" : ""}`;
  el.siwcConnectBtn.textContent = state.openaiSiwcConnected
    ? "ChatGPT SIWC Connected (Reconnect)"
    : "Sign in with ChatGPT (SIWC PKCE)";
}

// Event bindings
el.modeToggleBtn.addEventListener("click", toggleInputMode);

el.commandPill.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = el.instructionInput.value.trim();
  if (!text) return;
  wsSend({
    type: "submit_instruction",
    text,
    source: state.inputMode === "voice" ? "voice" : "text",
    maxSteps: 12,
  });
  el.instructionInput.value = "";
});

el.cursorSpeedSelect.addEventListener("change", async () => {
  state.cursorSpeed = el.cursorSpeedSelect.value;
  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cursorSpeed: state.cursorSpeed }),
    });
    if (res.ok) {
      applyPublicConfig(await res.json());
    }
  } catch {
    // Ignore transient network errors
  }
});

el.stopBtn.addEventListener("click", () => triggerTakeover("stop_button"));

el.openProvidersBtn.addEventListener("click", () => switchTab("providers"));

if (el.inspectorToggleBtn) {
  el.inspectorToggleBtn.addEventListener("click", () => {
    const isOpen = el.inspectorDrawer?.classList.contains("open");
    setInspectorOpen(!isOpen);
  });
}

if (el.inspectorCloseBtn) {
  el.inspectorCloseBtn.addEventListener("click", () => setInspectorOpen(false));
}

el.railTabs.forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

el.toggleAxBoxes.addEventListener("change", () => {
  state.showAxBoxes = el.toggleAxBoxes.checked;
  renderAxBoxes();
});

el.clearOverlaysBtn.addEventListener("click", () => {
  state.annotations = [];
  renderAnnotations();
  wsSend({ type: "clear_annotation" });
  fetch("/api/annotations", { method: "DELETE" }).catch(() => {});
});

if (el.memPressureNormalBtn) {
  el.memPressureNormalBtn.addEventListener("click", () => {
    void simulateMemoryPressure("normal");
  });
}

if (el.memPressureCriticalBtn) {
  el.memPressureCriticalBtn.addEventListener("click", () => {
    void simulateMemoryPressure("critical");
  });
}

if (el.compileLastRunBtn) {
  el.compileLastRunBtn.addEventListener("click", () => {
    void compileLastRun();
  });
}

if (el.voiceModeToggleBtn) {
  el.voiceModeToggleBtn.addEventListener("click", () => {
    void toggleVoiceMode();
  });
}

if (el.voiceSimFinalBtn) {
  el.voiceSimFinalBtn.addEventListener("click", () => {
    const text = (el.voiceSimInput?.value || "").trim() || "add task 'Voice console test'";
    sendSimulatedAudioChunk(text, true, 0.5);
    if (el.voiceSimInput) el.voiceSimInput.value = "";
  });
}

if (el.voiceSimPartialBtn) {
  el.voiceSimPartialBtn.addEventListener("click", () => {
    const text = (el.voiceSimInput?.value || "").trim() || "open mail and compose...";
    sendSimulatedAudioChunk(text, false, 0.3);
  });
}

if (el.voiceSimAmbientBtn) {
  el.voiceSimAmbientBtn.addEventListener("click", () => {
    const text = (el.voiceSimInput?.value || "").trim() || "hey Sarah did you see the game last night";
    sendSimulatedAudioChunk(text, true, 0.22);
  });
}

if (el.voiceSimBargeinBtn) {
  el.voiceSimBargeinBtn.addEventListener("click", () => {
    const text =
      (el.voiceSimInput?.value || "").trim() ||
      "wait, stop that and open tasks and add task 'Pivoted live'";
    sendSimulatedAudioChunk(text, true, 0.72);
    if (el.voiceSimInput) el.voiceSimInput.value = "";
  });
}

if (el.voiceSimInput) {
  el.voiceSimInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const text = el.voiceSimInput.value.trim();
      if (text) {
        sendSimulatedAudioChunk(text, true, 0.5);
        el.voiceSimInput.value = "";
      }
    }
  });
}

el.confirmApproveBtn.addEventListener("click", () => respondConfirmation(true));
el.confirmDenyBtn.addEventListener("click", () => respondConfirmation(false));

el.siwcConnectBtn.addEventListener("click", async () => {
  el.siwcConnectBtn.disabled = true;
  el.siwcAuthOutput.classList.remove("hidden", "error");
  el.siwcAuthOutput.textContent = "Starting PKCE loopback auth flow…";

  try {
    const res = await fetch("/api/siwc/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listenLoopback: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.authorizeUrl) {
      const errMsg = data.error || `HTTP ${res.status}`;
      el.siwcAuthOutput.classList.add("error");
      el.siwcAuthOutput.textContent = `SIWC start failed: ${errMsg}`;
      return;
    }

    el.siwcStatusBadge.textContent = "Awaiting Sign-in";
    el.siwcStatusBadge.className = "mini-tag tag-blue";
    el.siwcAuthOutput.innerHTML =
      `Open authorize URL to sign in: <a href="${escapeHtml(data.authorizeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(data.authorizeUrl)}</a>`;

    try {
      window.open(data.authorizeUrl, "_blank", "noopener,noreferrer");
    } catch {
      // Popup blockers are non-fatal; direct link is displayed above
    }

    window.addEventListener("focus", () => void refreshSiwcStatus(), { once: true });
  } catch (err) {
    el.siwcAuthOutput.classList.add("error");
    el.siwcAuthOutput.textContent = `SIWC request error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    el.siwcConnectBtn.disabled = false;
  }
});

el.privacyAddBtn.addEventListener("click", () => {
  const val = el.privacyAddInput.value.trim();
  if (val && !state.privacyBlackoutBundles.includes(val)) {
    state.privacyBlackoutBundles.push(val);
    el.privacyAddInput.value = "";
    renderPrivacyChips();
  }
});

let saveStatusTimer = null;

el.providerConfigForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (saveStatusTimer) {
    clearTimeout(saveStatusTimer);
    saveStatusTimer = null;
  }

  const bundles = state.privacyBlackoutBundles
    .map((b) => String(b).trim())
    .filter((b) => b.length > 0);

  const payload = {
    cursorSpeed: el.cursorSpeedSelect.value,
    localModelsEnabled: el.cfgLocalMlxEnabled.checked,
    privacyBlackoutBundles: bundles,
    preferredDecisionProvider: el.cfgDecisionProvider.value,
    preferredPlannerProvider: el.cfgPlannerProvider.value,
  };

  const optionalKeyInputs = [
    ["OPENCODE_API_KEY", el.cfgOpencodeKey],
    ["TYPESAFE_API_KEY", el.cfgTypesafeKey],
    ["DEEPSEEK_API_KEY", el.cfgDeepseekKey],
    ["FIREWORKS_API_KEY", el.cfgFireworksKey],
    ["ANTHROPIC_API_KEY", el.cfgAnthropicKey],
    ["GEMINI_API_KEY", el.cfgGeminiKey],
    ["OPENAI_API_KEY", el.cfgOpenaiKey],
    ["LOCAL_MLX_URL", el.cfgLocalMlxUrl],
  ];

  let opencodeUpdated = false;
  for (const [key, inputEl] of optionalKeyInputs) {
    const val = inputEl ? inputEl.value.trim() : "";
    if (val.length > 0) {
      payload[key] = val;
      if (key === "OPENCODE_API_KEY") opencodeUpdated = true;
    }
  }

  el.configSaveStatus.classList.remove("error");
  el.configSaveStatus.textContent = "Saving…";

  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = body.error || `HTTP ${res.status}`;
      el.configSaveStatus.classList.add("error");
      el.configSaveStatus.textContent = `Save failed: ${errMsg}`;
      return;
    }

    applyPublicConfig(body);
    for (const [key, inputEl] of optionalKeyInputs) {
      if (key !== "LOCAL_MLX_URL" && inputEl) {
        inputEl.value = "";
      }
    }
    if (opencodeUpdated) {
      void fetchOpenCodeUsage();
    }

    el.configSaveStatus.classList.remove("error");
    el.configSaveStatus.textContent = "Saved";
    saveStatusTimer = setTimeout(() => {
      el.configSaveStatus.textContent = "";
    }, 2500);
  } catch (err) {
    el.configSaveStatus.classList.add("error");
    el.configSaveStatus.textContent = `Save error: ${err instanceof Error ? err.message : String(err)}`;
  }
});

// Global hotkeys: Cmd+D / Ctrl+D for Voice/Text toggle, Esc×2 for instant takeover
window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
    e.preventDefault();
    toggleInputMode();
    return;
  }

  if (e.key === "Escape") {
    const now = Date.now();
    if (now - state.lastEscMs <= 450) {
      state.lastEscMs = 0;
      triggerTakeover("double_esc");
    } else {
      state.lastEscMs = now;
    }
  }
});

renderPrivacyChips();
renderTelemetry();
renderStreamTelemetry();
renderLocalStatus();
renderMacros();
connectWebSocket();
bootstrapFromRest();
setInterval(() => {
  if (state.connected) {
    void fetchStreamStatus();
    void fetchLocalStatus();
    if (el.panelLocalMacros?.classList.contains("active")) {
      void fetchMacros();
    }
  }
}, 1500);
