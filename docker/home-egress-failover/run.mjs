// Entrypoint (pm2 / container). Config via env, see failover-proxy.mjs.
import { createFailoverProxy, createStatusServer } from "./failover-proxy.mjs";

const env = process.env;
const proxy = createFailoverProxy({
  primaryUrl: env.PRIMARY_URL,
  probeTarget: env.PROBE_TARGET,
  probeIntervalMs: env.PROBE_INTERVAL_MS ? Number(env.PROBE_INTERVAL_MS) : undefined,
  connectTimeoutMs: env.CONNECT_TIMEOUT_MS ? Number(env.CONNECT_TIMEOUT_MS) : undefined,
  recoverAfter: env.RECOVER_AFTER ? Number(env.RECOVER_AFTER) : undefined
});
const host = env.LISTEN_HOST || "127.0.0.1";
const port = await proxy.start(Number(env.LISTEN_PORT || 3128), host);
createStatusServer(proxy).listen(Number(env.STATUS_PORT || 3130), host);
console.log(JSON.stringify({ msg: "egress-failover listening", host, port }));
proxy.probe();
