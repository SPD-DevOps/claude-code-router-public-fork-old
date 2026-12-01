import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProviderCredentialsQuarantinedError } from "@ccr/core/gateway/internal/shared";
import { fetchWithSystemProxy } from "@ccr/core/proxy/system-proxy-fetch";
import { resolveRuntimeConfigDir } from "@ccr/core/runtime/app-paths";

const retryDelayMs = 30_000;
const deliveries = new Map<string, number>();

export function notifyProviderCredentialQuarantine(event: ProviderCredentialsQuarantinedError): void {
  const webhook = process.env.CCR_DEVOPS_ALERTS_WEBHOOK_URL?.trim();
  const { providerName, retryAt } = event;
  if (!webhook || retryAt <= Date.now() || deliveries.get(providerName) === retryAt) return;
  deliveries.set(providerName, retryAt);

  void deliver(event, webhook).catch(() => {
    // Fetch errors can include the webhook URL, which contains a secret.
    console.warn("CCR could not deliver the provider usage alert to Discord.");
    if (Date.now() + retryDelayMs >= retryAt) {
      if (deliveries.get(providerName) === retryAt) deliveries.delete(providerName);
      return;
    }
    const retry = setTimeout(() => {
      if (deliveries.get(providerName) !== retryAt) return;
      deliveries.delete(providerName);
      notifyProviderCredentialQuarantine(event);
    }, retryDelayMs);
    retry.unref();
  });
}

async function deliver(event: ProviderCredentialsQuarantinedError, webhook: string): Promise<void> {
  const directory = path.join(resolveRuntimeConfigDir(), "credential-quarantine-notifications");
  const providerKey = createHash("sha256").update(event.providerName).digest("hex");
  const marker = path.join(directory, providerKey);
  const episode = String(event.retryAt);
  const lastDelivery = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (lastDelivery === episode) return;

  const url = new URL(webhook);
  url.searchParams.set("wait", "true");
  const retryAt = Math.ceil(event.retryAt / 1000);
  const response = await fetchWithSystemProxy(url, {
    body: JSON.stringify({
      allowed_mentions: { parse: [] },
      content: `${event.message.slice(0, 1700)} Next CCR retry <t:${retryAt}:t> (<t:${retryAt}:R>).`
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000)
  });
  void response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error(`Discord webhook returned HTTP ${response.status}`);

  try {
    await mkdir(directory, { mode: 0o700, recursive: true });
    const temporary = `${marker}.${process.pid}.tmp`;
    await writeFile(temporary, episode, { mode: 0o600 });
    await rename(temporary, marker);
  } catch {
    console.warn("CCR delivered the provider usage alert but could not persist its delivery.");
  }
}
