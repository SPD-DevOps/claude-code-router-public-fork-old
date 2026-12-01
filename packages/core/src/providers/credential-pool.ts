import path from "node:path";
import { resolveRuntimeConfigDir } from "@ccr/core/runtime/app-paths";
import { CredentialQuarantineStore } from "@ccr/core/providers/credential-quarantine";
import { notifyProviderCredentialQuarantine } from "@ccr/core/providers/credential-quarantine-notifier";
import type { AppConfig, GatewayProviderConfig, ProviderCredentialConfig } from "@ccr/core/contracts/app";
import { estimateLimitUsage, limitRules, readWindowCounter } from "@ccr/core/gateway/limits/window-limiter";
import {
  ProviderCredentialsQuarantinedError,
  type ApiKeyLimitRule,
  type ApiKeyLimitUsage,
  type QuarantinedProviderAccount,
  type UpstreamAttempt
} from "@ccr/core/gateway/internal/shared";
import {
  activeProviderCredentials,
  findProviderByPublicOrInternalName,
  findProviderCredentialByRuntimeId,
  findProviderCredentialBySlug,
  parseProviderCredentialInternalName,
  providerCredentialRuntimeId
} from "@ccr/core/providers/runtime-topology";

const providerCredentialCooldownMs = 60_000;
const quarantine = new CredentialQuarantineStore(path.join(resolveRuntimeConfigDir(), "credential-quarantine.json"));
type ProviderCredentialCooldown = { reason: string; until: number };
const providerCredentialCooldowns = new Map<string, ProviderCredentialCooldown>();

export function providerCredentialLimitState(
  provider: GatewayProviderConfig,
  credential: ProviderCredentialConfig,
  usage: ApiKeyLimitUsage
): { blocked: boolean; utilization: number } {
  const rules = limitRules(credential.limits, usage);
  if (rules.length === 0) return { blocked: false, utilization: 0 };

  const now = Date.now();
  let blocked = false;
  let utilization = 0;
  for (const rule of rules) {
    const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
    const counter = readWindowCounter(providerCredentialCounterKey(provider, credential, rule, windowStart), windowStart, rule.windowMs, now);
    blocked ||= counter.value + rule.requested > rule.limit;
    utilization = Math.max(utilization, (counter.value + rule.requested) / rule.limit);
  }
  return { blocked, utilization };
}

export function recordProviderCredentialOutcome(
  config: AppConfig,
  method: string,
  attempt: UpstreamAttempt,
  statusCode: number,
  responseHeaders: Headers
): ProviderCredentialsQuarantinedError | undefined {
  if (!attempt.logicalProvider || !attempt.credentialProtocol || !attempt.credentialChain?.length) return;
  const provider = findProviderByPublicOrInternalName(config, attempt.logicalProvider);
  if (!provider) return;

  const responseCredentialId = responseHeaders.get("x-ccr-provider-credential-id")?.trim();
  const responseCredential = responseCredentialId
    ? findProviderCredentialByRuntimeId(provider, responseCredentialId)
    : undefined;
  const credential = responseCredential ?? providerCredentialFromInternalName(provider, attempt.credentialChain[0]);
  if (!credential) return;

  if (statusCode === 429) {
    quarantine.quarantine(providerCredentialStateKey(provider, credential));
    return reportProviderCredentialQuarantine(provider, activeProviderCredentials(provider).map((active) => ({
      credential: active,
      cooldown: readProviderCredentialCooldown(provider, active)
    })));
  }

  if (statusCode >= 200 && statusCode < 500 && statusCode !== 401 && statusCode !== 403 && statusCode !== 429) {
    incrementProviderCredentialCounters(provider, credential, estimateLimitUsage(method, attempt.body ?? Buffer.alloc(0)));
    clearProviderCredentialCooldown(provider, credential);
    return;
  }
  if (statusCode === 401 || statusCode === 403 || statusCode >= 500) {
    setProviderCredentialCooldown(provider, credential, providerCredentialCooldownMs, `HTTP ${statusCode}`);
  }
}

export function readProviderCredentialCooldown(
  provider: GatewayProviderConfig,
  credential: ProviderCredentialConfig
): ProviderCredentialCooldown | undefined {
  const key = providerCredentialStateKey(provider, credential);
  const persistent = quarantine.read(key);
  if (persistent) return persistent;
  const cooldown = providerCredentialCooldowns.get(key);
  if (!cooldown) return undefined;
  if (cooldown.until > Date.now()) return cooldown;
  providerCredentialCooldowns.delete(key);
  return undefined;
}

export function reportProviderCredentialQuarantine(
  provider: GatewayProviderConfig,
  credentials: ReadonlyArray<{ credential: ProviderCredentialConfig; cooldown: ProviderCredentialCooldown | undefined }>
): ProviderCredentialsQuarantinedError | undefined {
  const accounts: QuarantinedProviderAccount[] = [];
  for (const { credential, cooldown } of credentials) {
    if (cooldown?.reason !== "HTTP 429") return;
    const id = providerCredentialRuntimeId(provider, credential);
    accounts.push({
      id,
      label: credential.name?.trim() || credential.label?.trim() || id,
      retryAt: cooldown.until
    });
  }
  if (!accounts.length) return;
  const error = new ProviderCredentialsQuarantinedError(provider.name, accounts);
  notifyProviderCredentialQuarantine(error);
  return error;
}

function providerCredentialFromInternalName(provider: GatewayProviderConfig, internalName: string | undefined): ProviderCredentialConfig | undefined {
  const parsed = parseProviderCredentialInternalName(internalName);
  return parsed ? findProviderCredentialBySlug(provider, parsed.credentialSlug) : undefined;
}

function incrementProviderCredentialCounters(provider: GatewayProviderConfig, credential: ProviderCredentialConfig, usage: ApiKeyLimitUsage): void {
  const rules = limitRules(credential.limits, usage);
  const now = Date.now();
  for (const rule of rules) {
    const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
    readWindowCounter(providerCredentialCounterKey(provider, credential, rule, windowStart), windowStart, rule.windowMs, now).value += rule.requested;
  }
}

function providerCredentialCounterKey(
  provider: GatewayProviderConfig,
  credential: ProviderCredentialConfig,
  rule: ApiKeyLimitRule,
  windowStart: number
): string {
  return ["provider-credential", provider.name, providerCredentialRuntimeId(provider, credential), rule.name, rule.metric, rule.windowMs, windowStart].join("|");
}

function setProviderCredentialCooldown(provider: GatewayProviderConfig, credential: ProviderCredentialConfig, cooldownMs: number, reason: string): void {
  providerCredentialCooldowns.set(providerCredentialStateKey(provider, credential), { reason, until: Date.now() + cooldownMs });
}

function clearProviderCredentialCooldown(provider: GatewayProviderConfig, credential: ProviderCredentialConfig): void {
  providerCredentialCooldowns.delete(providerCredentialStateKey(provider, credential));
}

function providerCredentialStateKey(provider: GatewayProviderConfig, credential: ProviderCredentialConfig): string {
  return `${provider.name}::${providerCredentialRuntimeId(provider, credential)}`;
}
