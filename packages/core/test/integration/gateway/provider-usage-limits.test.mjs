import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("two accounts fail over, expose their limits, and send one alert per quarantine", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-provider-usage-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  process.env.CCR_INTERNAL_APP_DATA_DIR = directory;
  process.env.CCR_INTERNAL_HOME_DIR = directory;
  process.env.CCR_INTERNAL_USER_DATA_DIR = directory;

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { createDefaultAppConfig } = await import("@ccr/core/config/default-config.ts");
  const { configRepository } = await import("@ccr/core/config/config-repository.ts");
  const { ClaudeCodeRouterPlugin } = await import("@ccr/core/gateway/claude-code-router-plugin.ts");
  const { GatewayRequestPipeline } = await import("@ccr/core/gateway/request/pipeline.ts");
  const { getProviderAccountSnapshots } = await import("@ccr/core/providers/account-service.ts");
  const { providerCredentialInternalName } = await import("@ccr/core/providers/runtime-topology.ts");
  const { resolveRuntimeConfigDir } = await import("@ccr/core/runtime/app-paths.ts");
  const { usageStore } = await import("@ccr/core/usage/store.ts");
  const recordedStatuses = [];
  t.mock.method(usageStore, "recordCapture", async (input) => { recordedStatuses.push(input.statusCode); });

  const protocol = "anthropic_messages";
  const model = "claude-test";
  const first = { apiKey: "first", id: "first", name: "First account", priority: 0 };
  const second = { apiKey: "second", id: "second", name: "Second account", priority: 1 };
  const provider = {
    name: "Claude test",
    capabilities: [{ baseUrl: "https://api.anthropic.com", type: protocol }],
    credentials: [first, second, { apiKey: "disabled", id: "disabled", enabled: false }],
    models: [model]
  };
  const config = createDefaultAppConfig();
  config.Providers = [provider];
  config.Router = { ...config.Router, fallback: { mode: "retry", models: [], retryCount: 1 } };
  config.observability.requestLogs = false;
  config.observability.agentAnalysis = false;
  t.mock.method(configRepository, "readAppConfig", async () => ({ ...config, APIKEY: "", APIKEYS: [] }));
  t.mock.method(configRepository, "listApiKeys", async () => [{ id: "test", key: "test-key", name: "Test" }]);
  t.mock.method(configRepository, "replaceConfigSnapshot", async (_config, apiKeys) => apiKeys);

  const accountNames = new Map([
    [providerCredentialInternalName(provider, protocol, first), first.id],
    [providerCredentialInternalName(provider, protocol, second), second.id]
  ]);
  const upstreamStatus = { first: 503, second: 200 };
  let upstreamRetryAfter = "0.001";
  const attempts = [];
  const alerts = [];
  const upstream = await listen(t, async (request, response) => {
    if (request.url === "/discord?wait=true") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      alerts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    const selected = request.headers["x-target-providers"]?.split(",")[0];
    if (!selected) {
      response.writeHead(404).end();
      return;
    }
    const id = accountNames.get(selected);
    attempts.push(id);
    const status = upstreamStatus[id] ?? 500;
    response.writeHead(status, {
      "content-type": "application/json",
      "retry-after": upstreamRetryAfter,
      ...(selected ? { "x-gateway-target-provider-name": selected } : {})
    }).end(JSON.stringify(status === 200 ? { id } : { error: { type: status === 429 ? "usage_limit_reached" : "upstream_error" } }));
  });
  process.env.CCR_DEVOPS_ALERTS_WEBHOOK_URL = upstream + "/discord";

  const plugin = new ClaudeCodeRouterPlugin(config);
  const pipeline = new GatewayRequestPipeline({
    getBrowserWebSearchMcpIntegration: () => undefined,
    getConfig: () => config,
    getCoreAuthToken: () => "test-core-token",
    getPlugin: () => plugin,
    getStatus: () => ({ state: "running", coreEndpoint: upstream })
  });
  const gateway = await listen(t, (request, response) => {
    void pipeline.proxyRequest(request, response, request.url).catch((error) => {
      response.writeHead(502).end(error.message);
    });
  });
  const request = () => fetch(gateway + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: provider.name + "/" + model, messages: [{ role: "user", content: "hi" }] }),
    signal: AbortSignal.timeout(15_000)
  });
  const availability = async () => Object.fromEntries(
    (await getProviderAccountSnapshots(provider.name)).map(({ credentialId, availability }) => [credentialId, availability])
  );

  assert.deepEqual(await availability(), { first: { status: "ok" }, second: { status: "ok" } });
  const failure = await request();
  assert.equal(failure.status, 200);
  assert.equal((await failure.json()).id, second.id);
  assert.deepEqual((await availability()).first, { status: "error", reason: "HTTP 503" });
  assert.equal(alerts.length, 0);
  attempts.length = 0;
  now += 60_001;
  upstreamStatus.first = 429;

  const fallback = await request();
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json()).id, second.id);
  assert.deepEqual(attempts, ["first", "second"]);
  assert.equal(alerts.length, 0);
  const oneLimited = await availability();
  assert.equal(oneLimited.first.status, "rate_limited");
  assert.equal(oneLimited.second.status, "ok");

  // Exercise the final upstream 429 branch as well as the preflight rejection.
  config.Router.fallback = { mode: "off", models: [], retryCount: 0 };
  now += 30_000;
  upstreamStatus.second = 429;
  const lastAccount = await request();
  assert.equal(lastAccount.status, 429);
  assert.equal(lastAccount.headers.get("retry-after"), "3570");
  const bothLimited = await availability();
  const limited = await lastAccount.json();
  assert.equal(limited.type, "error");
  assert.equal(limited.error.type, "rate_limit_error");
  assert.equal(limited.error.code, "usage_limit_reached");
  assert.equal(limited.error.retry_at, oneLimited.first.retryAt);
  assert.match(limited.error.message, /First account until \d\d:\d\d/);
  assert.match(limited.error.message, /Second account until \d\d:\d\d/);
  assert.deepEqual(limited.error.accounts, [
    { id: first.id, name: first.name, retry_at: bothLimited.first.retryAt },
    { id: second.id, name: second.name, retry_at: bothLimited.second.retryAt }
  ]);
  assert.equal(bothLimited.second.status, "rate_limited");

  for (const response of await Promise.all([request(), request(), request()])) {
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), limited);
  }
  assert.deepEqual(recordedStatuses.slice(-4), [429, 429, 429, 429]);
  assert.deepEqual(attempts, ["first", "second", "second"]);
  const markers = path.join(resolveRuntimeConfigDir(), "credential-quarantine-notifications");
  await waitFor(async () => {
    const names = await readdir(markers).catch(() => []);
    const marker = names.find((name) => !name.endsWith(".tmp"));
    return marker && (await readFile(path.join(markers, marker), "utf8")) === String(Date.parse(limited.error.retry_at));
  });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].content, /First account.*Second account.*Next CCR retry/);
  assert.deepEqual(alerts[0].allowed_mentions, { parse: [] });

  now = Date.parse(limited.error.retry_at) + 1000;
  upstreamStatus.first = 200;
  const recovered = await request();
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).id, first.id);
  assert.equal((await availability()).first.status, "ok");
  assert.equal((await availability()).second.status, "rate_limited");

  config.Router.fallback = { mode: "retry", models: [], retryCount: 1 };
  upstreamRetryAfter = "60";
  upstreamStatus.first = 429;
  const limitedAgain = await request();
  assert.equal(limitedAgain.status, 429);
  const nextRetry = (await limitedAgain.json()).error.retry_at;
  assert.equal(nextRetry, bothLimited.second.retryAt);
  await waitFor(async () => {
    const names = await readdir(markers);
    const stored = await readFile(path.join(markers, names.find((name) => !name.endsWith(".tmp"))), "utf8");
    return stored === String(Date.parse(nextRetry));
  });
  assert.equal(alerts.length, 2);
});

async function listen(t, listener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return "http://127.0.0.1:" + server.address().port;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail("Quarantine notification delivery was not persisted");
}
