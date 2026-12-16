import { z } from "zod";

export const RectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type Rect = z.infer<typeof RectSchema>;

export const PointSchema = z.object({
  x: z.number(),
  y: z.number(),
});
export type Point = z.infer<typeof PointSchema>;

export const DisplayInfoSchema = z.object({
  id: z.string(),
  widthPoints: z.number(),
  heightPoints: z.number(),
  scaleFactor: z.number().default(1),
  frame: RectSchema,
  isCursorScreen: z.boolean().default(false),
});
export type DisplayInfo = z.infer<typeof DisplayInfoSchema>;

export const AXNodeSchema = z.object({
  id: z.string(),
  role: z.string(),
  title: z.string().default(""),
  value: z.string().optional(),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  focused: z.boolean().default(false),
  bounds: RectSchema,
  actions: z.array(z.string()).default([]),
  source: z.enum(["ax", "ocr", "cdp"]).default("ax"),
});
export type AXNode = z.infer<typeof AXNodeSchema>;

export const ScreenSnapshotSchema = z.object({
  frameId: z.string(),
  timestampMs: z.number(),
  display: DisplayInfoSchema,
  activeAppBundleId: z.string(),
  activeAppName: z.string(),
  activeWindowTitle: z.string().default(""),
  activeUrl: z.string().optional(),
  imageBase64: z.string().optional(),
  imageMimeType: z.enum(["image/jpeg", "image/png"]).default("image/jpeg"),
  imageWidthPx: z.number().optional(),
  imageHeightPx: z.number().optional(),
  redactedBundles: z.array(z.string()).default([]),
  axNodes: z.array(AXNodeSchema).default([]),
  changedTileRatio: z.number().min(0).max(1).optional(),
  settled: z.boolean().default(true),
});
export type ScreenSnapshot = z.infer<typeof ScreenSnapshotSchema>;

export const CursorSpeedSchema = z.enum(["deliberate", "balanced", "fast", "instant"]);
export type CursorSpeed = z.infer<typeof CursorSpeedSchema>;

export const ActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("click"),
    x: z.number(),
    y: z.number(),
    button: z.enum(["left", "right", "middle"]).default("left"),
    clicks: z.number().int().min(1).max(3).default(1),
    axNodeId: z.string().optional(),
    label: z.string().optional(),
    speed: CursorSpeedSchema.optional(),
  }),
  z.object({
    type: z.literal("move"),
    x: z.number(),
    y: z.number(),
    speed: CursorSpeedSchema.optional(),
  }),
  z.object({
    type: z.literal("drag"),
    fromX: z.number(),
    fromY: z.number(),
    toX: z.number(),
    toY: z.number(),
    speed: CursorSpeedSchema.optional(),
  }),
  z.object({
    type: z.literal("scroll"),
    x: z.number(),
    y: z.number(),
    deltaX: z.number().default(0),
    deltaY: z.number(),
  }),
  z.object({
    type: z.literal("type"),
    text: z.string(),
    submit: z.boolean().default(false),
    axNodeId: z.string().optional(),
  }),
  z.object({
    type: z.literal("hotkey"),
    keys: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("focus_app"),
    appName: z.string(),
    bundleId: z.string().optional(),
  }),
  z.object({
    type: z.literal("open_url"),
    url: z.string().url(),
  }),
  z.object({
    type: z.literal("shell"),
    command: z.string(),
    cwd: z.string().optional(),
  }),
  z.object({
    type: z.literal("applescript"),
    script: z.string(),
  }),
  z.object({
    type: z.literal("wait"),
    ms: z.number().int().min(10).max(10000),
  }),
  z.object({
    type: z.literal("annotate"),
    annotation: z.lazy(() => OverlayAnnotationSchema),
  }),
  z.object({
    type: z.literal("speak"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("done"),
    summary: z.string(),
  }),
]);
export type AgentAction = z.infer<typeof ActionSchema>;

export const OverlayAnnotationSchema = z.object({
  id: z.string(),
  kind: z.enum(["cursor_point", "circle", "box", "arrow", "label", "checklist"]),
  x: z.number(),
  y: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  toX: z.number().optional(),
  toY: z.number().optional(),
  text: z.string().optional(),
  items: z
    .array(z.object({ id: z.string(), text: z.string(), checked: z.boolean() }))
    .optional(),
  color: z.string().default("#3B82F6"),
  backgroundColor: z.string().optional(),
  ttlMs: z.number().optional(),
  dismissible: z.boolean().default(true),
});
export type OverlayAnnotation = z.infer<typeof OverlayAnnotationSchema>;

export const ExecutionTierSchema = z.enum([
  "tier0_deterministic",
  "tier1_system1_decision",
  "tier1_local_mlx",
  "tier2_fast_cloud",
  "tier2_local_cua",
  "tier3_frontier",
  "tier3_claude_cli",
  "macro_compiled",
]);
export type ExecutionTier = z.infer<typeof ExecutionTierSchema>;

export const RiskLevelSchema = z.enum(["safe", "moderate", "high", "blocked"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const SafetyDecisionSchema = z.object({
  risk: RiskLevelSchema,
  requiresConfirmation: z.boolean(),
  reason: z.string(),
  category: z.enum([
    "none",
    "external_comm",
    "destructive_delete",
    "financial_payment",
    "credential_access",
    "shell_danger",
    "prompt_injection",
    "domain_blocked",
  ]),
  targetFingerprint: z.string(),
});
export type SafetyDecision = z.infer<typeof SafetyDecisionSchema>;

export const ConfirmationRequestSchema = z.object({
  confirmationId: z.string(),
  turnId: z.number().int(),
  action: ActionSchema,
  safety: SafetyDecisionSchema,
  targetPoint: PointSchema.optional(),
  activeAppBundleId: z.string(),
  activeWindowTitle: z.string(),
  createdAtMs: z.number(),
});
export type ConfirmationRequest = z.infer<typeof ConfirmationRequestSchema>;

export const DecisionQuestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("noul"),
    instructions: z.string(),
  }),
  z.object({
    type: z.literal("choice"),
    instructions: z.string(),
    choices: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("score"),
    instructions: z.string(),
    min: z.number().default(0),
    max: z.number().default(10),
  }),
  z.object({
    type: z.literal("box"),
    instructions: z.string(),
  }),
]);
export type DecisionQuestion = z.infer<typeof DecisionQuestionSchema>;

export const DecisionAnswerSchema = z.object({
  type: z.enum(["noul", "choice", "score", "box"]),
  noul: z.number().optional(),
  choice: z.string().optional(),
  probabilities: z.record(z.number()).optional(),
  score: z.number().optional(),
  box: z
    .object({
      top: z.number(),
      bottom: z.number(),
      left: z.number(),
      right: z.number(),
    })
    .optional(),
  confidence: z.number().min(0).max(1),
});
export type DecisionAnswer = z.infer<typeof DecisionAnswerSchema>;

export const ReflexResultSchema = z.object({
  provider: z.string(),
  latencyMs: z.number(),
  addressedToAgent: z.number().min(0).max(1),
  userInterrupted: z.number().min(0).max(1),
  uiSettled: z.number().min(0).max(1),
  stepSucceeded: z.number().min(0).max(1),
  needsConfirmation: z.number().min(0).max(1),
  recommendedTier: z.enum([
    "ax_direct_click",
    "keyboard_shortcut",
    "shell_or_applescript",
    "visual_ground_box",
    "system2_planner",
    "spoken_answer_only",
  ]),
  recommendedTierConfidence: z.number().min(0).max(1).optional(),
  selectedAxNodeId: z.string().optional(),
  selectedAxConfidence: z.number().min(0).max(1).optional(),
  box: z
    .object({
      top: z.number(),
      bottom: z.number(),
      left: z.number(),
      right: z.number(),
      confidence: z.number(),
    })
    .optional(),
});
export type ReflexResult = z.infer<typeof ReflexResultSchema>;

export const TelemetryStepSchema = z.object({
  turnId: z.number().int(),
  stepIndex: z.number().int(),
  tier: ExecutionTierSchema,
  provider: z.string(),
  model: z.string(),
  latencyMs: z.number(),
  costUsdEstimate: z.number().default(0),
  action: ActionSchema,
  status: z.enum(["executed", "confirmed", "denied", "aborted", "failed", "skipped"]),
  timestampMs: z.number(),
  error: z.string().optional(),
});
export type TelemetryStep = z.infer<typeof TelemetryStepSchema>;

export const CompiledMacroSchema = z.object({
  id: z.string(),
  name: z.string(),
  triggerPhrases: z.array(z.string()).min(1),
  appBundleId: z.string().optional(),
  steps: z.array(ActionSchema).min(1),
  hitCount: z.number().int().default(0),
  avgLatencyMs: z.number().default(0),
  createdAtMs: z.number(),
});
export type CompiledMacro = z.infer<typeof CompiledMacroSchema>;

export const MemoryPressureLevelSchema = z.enum(["normal", "warning", "critical"]);
export type MemoryPressureLevel = z.infer<typeof MemoryPressureLevelSchema>;

export const ClientToDaemonMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("register"),
    role: z.enum(["actuator", "console"]),
    clientName: z.string().optional(),
  }),
  z.object({
    type: z.literal("submit_instruction"),
    text: z.string(),
    source: z.enum(["voice", "text", "partial_voice"]).default("text"),
    snapshot: ScreenSnapshotSchema.optional(),
    maxSteps: z.number().int().min(1).max(30).default(12),
  }),
  z.object({
    type: z.literal("frame_update"),
    snapshot: ScreenSnapshotSchema,
  }),
  z.object({
    type: z.literal("audio_chunk"),
    pcm16Base64: z.string(),
    sampleRateHz: z.number().default(16000),
    transcriptPartial: z.string().optional(),
    isFinal: z.boolean().default(false),
    rmsLevel: z.number().default(0),
  }),
  z.object({
    type: z.literal("human_takeover"),
    reason: z.enum(["physical_mouse", "physical_keyboard", "double_esc", "stop_button"]),
    timestampMs: z.number(),
  }),
  z.object({
    type: z.literal("confirmation_response"),
    confirmationId: z.string(),
    approved: z.boolean(),
    currentActiveAppBundleId: z.string().optional(),
    currentActiveWindowTitle: z.string().optional(),
  }),
  z.object({
    type: z.literal("action_result"),
    turnId: z.number().int(),
    actionIndex: z.number().int(),
    ok: z.boolean(),
    error: z.string().optional(),
    snapshotAfter: ScreenSnapshotSchema.optional(),
  }),
  z.object({
    type: z.literal("memory_pressure"),
    level: MemoryPressureLevelSchema,
    freeRamMb: z.number().optional(),
  }),
  z.object({
    type: z.literal("clear_annotation"),
    annotationId: z.string().optional(),
  }),
]);
export type ClientToDaemonMessage = z.infer<typeof ClientToDaemonMessageSchema>;

export const DaemonToClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("frame_update"),
    snapshot: ScreenSnapshotSchema,
  }),
  z.object({
    type: z.literal("turn_started"),
    turnId: z.number().int(),
    instruction: z.string(),
  }),
  z.object({
    type: z.literal("execute_actions"),
    turnId: z.number().int(),
    tier: ExecutionTierSchema,
    actions: z.array(ActionSchema),
  }),
  z.object({
    type: z.literal("request_confirmation"),
    confirmation: ConfirmationRequestSchema,
  }),
  z.object({
    type: z.literal("overlay_update"),
    annotations: z.array(OverlayAnnotationSchema),
  }),
  z.object({
    type: z.literal("telemetry"),
    step: TelemetryStepSchema,
  }),
  z.object({
    type: z.literal("status"),
    state: z.enum(["idle", "listening", "thinking", "acting", "awaiting_confirmation", "paused_takeover", "error"]),
    turnId: z.number().int().optional(),
    message: z.string().optional(),
    localModelsEnabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("turn_completed"),
    turnId: z.number().int(),
    status: z.enum(["completed", "aborted", "failed"]),
    summary: z.string(),
    totalLatencyMs: z.number(),
    stepsExecuted: z.number().int(),
  }),
]);
export type DaemonToClientMessage = z.infer<typeof DaemonToClientMessageSchema>;
