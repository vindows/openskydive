import { CursorSpeedSchema, type CursorSpeed } from "@openskydive/protocol";
import { z } from "zod";

export const DEFAULT_PRIVACY_BLACKOUT_BUNDLES = [
  "com.agilebits.onepassword7",
  "com.1password.1password",
  "com.apple.keychainaccess",
  "org.whispersystems.signal-desktop",
] as const;

export const DEFAULT_PRIVACY_BLACKOUT_KEYWORDS = [
  "1password",
  "keychain",
  "incognito",
  "private browsing",
  "bank",
] as const;

export const ConfirmationPolicySchema = z.object({
  requireForExternalComm: z.boolean().default(true),
  requireForDestructive: z.boolean().default(true),
  requireForFinancial: z.boolean().default(true),
  requireForCredentials: z.boolean().default(true),
  requireForShellDanger: z.boolean().default(true),
  requireForPromptInjection: z.boolean().default(true),
  blockedDomains: z.array(z.string()).default([]),
  confirmationTimeoutMs: z.number().int().min(1000).max(600000).default(60000),
});
export type ConfirmationPolicy = z.infer<typeof ConfirmationPolicySchema>;

export const DecisionProviderPreferenceSchema = z.enum([
  "auto",
  "opencode",
  "typesafe",
  "openai",
  "gemini",
  "local-mlx",
  "local-heuristic",
]);
export type DecisionProviderPreference = z.infer<typeof DecisionProviderPreferenceSchema>;

export const PlannerProviderPreferenceSchema = z.enum([
  "auto",
  "opencode",
  "deepseek",
  "fireworks",
  "anthropic",
  "openai-siwc",
  "gemini",
  "local-mlx",
  "local-planner",
]);
export type PlannerProviderPreference = z.infer<typeof PlannerProviderPreferenceSchema>;

export interface ProviderSecrets {
  OPENCODE_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  FIREWORKS_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_SIWC_ACCESS_TOKEN?: string;
  OPENAI_SIWC_REFRESH_TOKEN?: string;
  OPENAI_SIWC_CLIENT_ID?: string;
  LOCAL_MLX_URL?: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  cursorSpeed: CursorSpeed;
  privacyBlackoutBundles: string[];
  privacyBlackoutKeywords: string[];
  confirmationPolicy: ConfirmationPolicy;
  requireConfirmationForModerateRisk: boolean;
  preferredDecisionProvider: DecisionProviderPreference;
  preferredPlannerProvider: PlannerProviderPreference;
  localModelsEnabled: boolean;
  tier0Enabled: boolean;
  debugTelemetryEnabled: boolean;
  maxBatchSize: number;
  secrets: ProviderSecrets;
}

export interface PublicDaemonConfig {
  host: string;
  port: number;
  cursorSpeed: CursorSpeed;
  privacyBlackoutBundles: string[];
  privacyBlackoutKeywords: string[];
  confirmationPolicy: ConfirmationPolicy;
  requireConfirmationForModerateRisk: boolean;
  preferredDecisionProvider: DecisionProviderPreference;
  preferredPlannerProvider: PlannerProviderPreference;
  localModelsEnabled: boolean;
  tier0Enabled: boolean;
  debugTelemetryEnabled: boolean;
  maxBatchSize: number;
  providers: {
    opencode: { configured: boolean };
    typesafe: { configured: boolean };
    deepseek: { configured: boolean };
    fireworks: { configured: boolean };
    anthropic: { configured: boolean };
    gemini: { configured: boolean };
    openai: { configured: boolean };
    openaiSiwc: { configured: boolean };
    localMlx: { configured: boolean; url: string | null };
  };
}

const OptionalUrlOrEmptySchema = z.union([z.string().url(), z.literal("")]).nullable().optional();

export const ConfigUpdateSchema = z
  .object({
    cursorSpeed: CursorSpeedSchema.optional(),
    privacyBlackoutBundles: z.array(z.string().min(1)).optional(),
    privacyBlackoutKeywords: z.array(z.string().min(1)).optional(),
    confirmationPolicy: ConfirmationPolicySchema.partial().optional(),
    requireConfirmationForModerateRisk: z.boolean().optional(),
    preferredDecisionProvider: DecisionProviderPreferenceSchema.optional(),
    preferredPlannerProvider: PlannerProviderPreferenceSchema.optional(),
    localModelsEnabled: z.boolean().optional(),
    tier0Enabled: z.boolean().optional(),
    debugTelemetryEnabled: z.boolean().optional(),
    maxBatchSize: z.number().int().min(1).max(10).optional(),
    keys: z
      .object({
        OPENCODE_API_KEY: z.string().nullable().optional(),
        TYPESAFE_API_KEY: z.string().nullable().optional(),
        DEEPSEEK_API_KEY: z.string().nullable().optional(),
        FIREWORKS_API_KEY: z.string().nullable().optional(),
        ANTHROPIC_API_KEY: z.string().nullable().optional(),
        GEMINI_API_KEY: z.string().nullable().optional(),
        OPENAI_API_KEY: z.string().nullable().optional(),
        OPENAI_SIWC_ACCESS_TOKEN: z.string().nullable().optional(),
        OPENAI_SIWC_REFRESH_TOKEN: z.string().nullable().optional(),
        OPENAI_SIWC_CLIENT_ID: z.string().nullable().optional(),
        LOCAL_MLX_URL: OptionalUrlOrEmptySchema,
      })
      .optional(),
    OPENCODE_API_KEY: z.string().nullable().optional(),
    TYPESAFE_API_KEY: z.string().nullable().optional(),
    DEEPSEEK_API_KEY: z.string().nullable().optional(),
    FIREWORKS_API_KEY: z.string().nullable().optional(),
    ANTHROPIC_API_KEY: z.string().nullable().optional(),
    GEMINI_API_KEY: z.string().nullable().optional(),
    OPENAI_API_KEY: z.string().nullable().optional(),
    OPENAI_SIWC_ACCESS_TOKEN: z.string().nullable().optional(),
    OPENAI_SIWC_REFRESH_TOKEN: z.string().nullable().optional(),
    OPENAI_SIWC_CLIENT_ID: z.string().nullable().optional(),
    LOCAL_MLX_URL: OptionalUrlOrEmptySchema,
  })
  .strict();

export type ConfigUpdate = z.infer<typeof ConfigUpdateSchema>;

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSecretValue(key: string, value: string | undefined): string | undefined {
  const base = nonEmpty(value);
  if (!base) return undefined;
  if (key === "LOCAL_MLX_URL") return base;
  // Strip accidental surrounding quotes or "Bearer " prefix when pasting from curl/docs
  const unquoted = base.replace(/^["'`]+|["'`]+$/g, "").trim();
  const stripped = unquoted.replace(/^Bearer\s+/i, "").trim();
  return stripped.length > 0 ? stripped : undefined;
}

export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Omit<DaemonConfig, "secrets">> & { secrets?: Partial<ProviderSecrets> } = {},
): DaemonConfig {
  const parsedPort = env.PORT !== undefined ? Number.parseInt(env.PORT, 10) : 4789;
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 4789;
  const host = nonEmpty(env.HOST) ?? "127.0.0.1";

  const envSpeed = CursorSpeedSchema.safeParse(env.OPENSKYDIVE_CURSOR_SPEED);
  const cursorSpeed: CursorSpeed = overrides.cursorSpeed ?? (envSpeed.success ? envSpeed.data : "fast");

  const secrets: ProviderSecrets = {
    OPENCODE_API_KEY: normalizeSecretValue(
      "OPENCODE_API_KEY",
      overrides.secrets?.OPENCODE_API_KEY ?? env.OPENCODE_API_KEY,
    ),
    TYPESAFE_API_KEY: normalizeSecretValue(
      "TYPESAFE_API_KEY",
      overrides.secrets?.TYPESAFE_API_KEY ?? env.TYPESAFE_API_KEY,
    ),
    DEEPSEEK_API_KEY: normalizeSecretValue(
      "DEEPSEEK_API_KEY",
      overrides.secrets?.DEEPSEEK_API_KEY ?? env.DEEPSEEK_API_KEY,
    ),
    FIREWORKS_API_KEY: normalizeSecretValue(
      "FIREWORKS_API_KEY",
      overrides.secrets?.FIREWORKS_API_KEY ?? env.FIREWORKS_API_KEY,
    ),
    ANTHROPIC_API_KEY: normalizeSecretValue(
      "ANTHROPIC_API_KEY",
      overrides.secrets?.ANTHROPIC_API_KEY ?? env.ANTHROPIC_API_KEY,
    ),
    GEMINI_API_KEY: normalizeSecretValue(
      "GEMINI_API_KEY",
      overrides.secrets?.GEMINI_API_KEY ?? env.GEMINI_API_KEY,
    ),
    OPENAI_API_KEY: normalizeSecretValue(
      "OPENAI_API_KEY",
      overrides.secrets?.OPENAI_API_KEY ?? env.OPENAI_API_KEY,
    ),
    OPENAI_SIWC_ACCESS_TOKEN: normalizeSecretValue(
      "OPENAI_SIWC_ACCESS_TOKEN",
      overrides.secrets?.OPENAI_SIWC_ACCESS_TOKEN ?? env.OPENAI_SIWC_ACCESS_TOKEN,
    ),
    OPENAI_SIWC_REFRESH_TOKEN: normalizeSecretValue(
      "OPENAI_SIWC_REFRESH_TOKEN",
      overrides.secrets?.OPENAI_SIWC_REFRESH_TOKEN ?? env.OPENAI_SIWC_REFRESH_TOKEN,
    ),
    OPENAI_SIWC_CLIENT_ID: normalizeSecretValue(
      "OPENAI_SIWC_CLIENT_ID",
      overrides.secrets?.OPENAI_SIWC_CLIENT_ID ?? env.OPENAI_SIWC_CLIENT_ID,
    ),
    LOCAL_MLX_URL: nonEmpty(overrides.secrets?.LOCAL_MLX_URL ?? env.LOCAL_MLX_URL),
  };

  const debugTelemetryFromEnv =
    env.OPENSKYDIVE_DEBUG_TELEMETRY !== undefined
      ? !/^(?:0|false|off|no)$/i.test(env.OPENSKYDIVE_DEBUG_TELEMETRY.trim())
      : true;

  return {
    host: overrides.host ?? host,
    port: overrides.port ?? port,
    cursorSpeed,
    privacyBlackoutBundles: overrides.privacyBlackoutBundles
      ? [...overrides.privacyBlackoutBundles]
      : [...DEFAULT_PRIVACY_BLACKOUT_BUNDLES],
    privacyBlackoutKeywords: overrides.privacyBlackoutKeywords
      ? [...overrides.privacyBlackoutKeywords]
      : [...DEFAULT_PRIVACY_BLACKOUT_KEYWORDS],
    confirmationPolicy: ConfirmationPolicySchema.parse(overrides.confirmationPolicy ?? {}),
    requireConfirmationForModerateRisk: overrides.requireConfirmationForModerateRisk ?? false,
    preferredDecisionProvider: overrides.preferredDecisionProvider ?? "auto",
    preferredPlannerProvider: overrides.preferredPlannerProvider ?? "auto",
    localModelsEnabled: overrides.localModelsEnabled ?? true,
    tier0Enabled: overrides.tier0Enabled ?? true,
    debugTelemetryEnabled: overrides.debugTelemetryEnabled ?? debugTelemetryFromEnv,
    maxBatchSize: overrides.maxBatchSize ?? 5,
    secrets,
  };
}

export function sanitizeConfigForApi(config: DaemonConfig): PublicDaemonConfig {
  return {
    host: config.host,
    port: config.port,
    cursorSpeed: config.cursorSpeed,
    privacyBlackoutBundles: [...config.privacyBlackoutBundles],
    privacyBlackoutKeywords: [...config.privacyBlackoutKeywords],
    confirmationPolicy: {
      ...config.confirmationPolicy,
      blockedDomains: [...config.confirmationPolicy.blockedDomains],
    },
    requireConfirmationForModerateRisk: config.requireConfirmationForModerateRisk,
    preferredDecisionProvider: config.preferredDecisionProvider,
    preferredPlannerProvider: config.preferredPlannerProvider,
    localModelsEnabled: config.localModelsEnabled,
    tier0Enabled: config.tier0Enabled,
    debugTelemetryEnabled: config.debugTelemetryEnabled,
    maxBatchSize: config.maxBatchSize,
    providers: {
      opencode: { configured: Boolean(config.secrets.OPENCODE_API_KEY) },
      typesafe: { configured: Boolean(config.secrets.TYPESAFE_API_KEY) },
      deepseek: { configured: Boolean(config.secrets.DEEPSEEK_API_KEY) },
      fireworks: { configured: Boolean(config.secrets.FIREWORKS_API_KEY) },
      anthropic: { configured: Boolean(config.secrets.ANTHROPIC_API_KEY) },
      gemini: { configured: Boolean(config.secrets.GEMINI_API_KEY) },
      openai: { configured: Boolean(config.secrets.OPENAI_API_KEY) },
      openaiSiwc: {
        configured: Boolean(
          config.secrets.OPENAI_SIWC_ACCESS_TOKEN || config.secrets.OPENAI_SIWC_REFRESH_TOKEN,
        ),
      },
      localMlx: {
        configured: Boolean(config.secrets.LOCAL_MLX_URL),
        url: config.secrets.LOCAL_MLX_URL ?? null,
      },
    },
  };
}

const SECRET_KEYS = [
  "OPENCODE_API_KEY",
  "TYPESAFE_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_SIWC_ACCESS_TOKEN",
  "OPENAI_SIWC_REFRESH_TOKEN",
  "OPENAI_SIWC_CLIENT_ID",
  "LOCAL_MLX_URL",
] as const;

export class ConfigManager {
  private config: DaemonConfig;

  constructor(initial?: DaemonConfig) {
    this.config = initial ?? loadConfigFromEnv();
  }

  getConfig(): DaemonConfig {
    return this.config;
  }

  getSecrets(): Readonly<ProviderSecrets> {
    return this.config.secrets;
  }

  getPublicConfig(): PublicDaemonConfig {
    return sanitizeConfigForApi(this.config);
  }

  update(rawPatch: unknown): PublicDaemonConfig {
    const patch = ConfigUpdateSchema.parse(rawPatch);

    if (patch.cursorSpeed !== undefined) {
      this.config.cursorSpeed = patch.cursorSpeed;
    }
    if (patch.privacyBlackoutBundles !== undefined) {
      this.config.privacyBlackoutBundles = [...patch.privacyBlackoutBundles];
    }
    if (patch.privacyBlackoutKeywords !== undefined) {
      this.config.privacyBlackoutKeywords = [...patch.privacyBlackoutKeywords];
    }
    if (patch.confirmationPolicy !== undefined) {
      this.config.confirmationPolicy = ConfirmationPolicySchema.parse({
        ...this.config.confirmationPolicy,
        ...patch.confirmationPolicy,
      });
    }
    if (patch.requireConfirmationForModerateRisk !== undefined) {
      this.config.requireConfirmationForModerateRisk = patch.requireConfirmationForModerateRisk;
    }
    if (patch.preferredDecisionProvider !== undefined) {
      this.config.preferredDecisionProvider = patch.preferredDecisionProvider;
    }
    if (patch.preferredPlannerProvider !== undefined) {
      this.config.preferredPlannerProvider = patch.preferredPlannerProvider;
    }
    if (patch.localModelsEnabled !== undefined) {
      this.config.localModelsEnabled = patch.localModelsEnabled;
    }
    if (patch.tier0Enabled !== undefined) {
      this.config.tier0Enabled = patch.tier0Enabled;
    }
    if (patch.debugTelemetryEnabled !== undefined) {
      this.config.debugTelemetryEnabled = patch.debugTelemetryEnabled;
    }
    if (patch.maxBatchSize !== undefined) {
      this.config.maxBatchSize = patch.maxBatchSize;
    }

    for (const key of SECRET_KEYS) {
      const candidate = patch.keys?.[key] !== undefined ? patch.keys[key] : patch[key];
      if (candidate === null) {
        delete this.config.secrets[key];
      } else if (typeof candidate === "string") {
        const normalized = normalizeSecretValue(key, candidate);
        if (!normalized) {
          delete this.config.secrets[key];
        } else {
          this.config.secrets[key] = normalized;
        }
      }
    }

    return this.getPublicConfig();
  }
}
