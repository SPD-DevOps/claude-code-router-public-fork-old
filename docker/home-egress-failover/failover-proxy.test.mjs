import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { createFailoverProxy } from "./failover-proxy.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// Target: replies "hello" on connect, then closes.
async function startTarget() {
  const server = net.createServer((s) => { s.on("error", () => {}); s.end("hello"); });
  return { server, port: await listen(server) };
}

// Fake primary (stand-in for gost -> Pi -> Vivo). mode: ok | refuse | hang.
async function startPrimary(target) {
  const ctl = { mode: "ok", hits: 0 };
  const server = net.createServer((s) => {
    s.on("error", () => {});
    let buf = "";
    s.on("data", (d) => {
      buf += d;
      if (!buf.includes("\r\n\r\n")) return;
      ctl.hits++;
      if (ctl.mode === "hang") return;
      if (ctl.mode === "refuse") return s.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      const up = net.connect(target.port, "127.0.0.1");
      up.on("error", () => s.destroy());
      up.on("connect", () => { s.write("HTTP/1.1 200 Connection established\r\n\r\n"); up.pipe(s); s.pipe(up); });
      s.removeAllListeners("data");
    });
  });
  ctl.port = await listen(server);
  ctl.server = server;
  return ctl;
}

function viaProxy(proxyPort, targetPort) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, "127.0.0.1");
    let buf = "";
    const timer = setTimeout(() => { s.destroy(); reject(new Error("client timeout")); }, 5000);
    s.on("error", reject);
    s.on("connect", () => s.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: x\r\n\r\n`));
    s.on("data", (d) => { buf += d; });
    s.on("close", () => { clearTimeout(timer); resolve(buf); });
  });
}

test("uses primary when healthy, falls back when it hangs or refuses, recovers when it is back", async () => {
  const target = await startTarget();
  const primary = await startPrimary(target);
  const proxy = createFailoverProxy({
    primaryUrl: `http://127.0.0.1:${primary.port}`,
    probeTarget: `127.0.0.1:${target.port}`,
    probeIntervalMs: 60_000, // probes are driven manually below
    connectTimeoutMs: 400,
    recoverAfter: 2,
    log: () => {}
  });
  const port = await proxy.start(0, "127.0.0.1");

  try {
    // 1) healthy: goes through primary
    let out = await viaProxy(port, target.port);
    assert.match(out, /200 Connection established/);
    assert.match(out, /hello/);
    assert.equal(proxy.state.mode, "primary");
    assert.equal(proxy.state.primaryRequests, 1);

    // 2) primary hangs (Vivo WAN dead, SOCKS accepted but never answers): the very request
    //    that detects it still succeeds, via direct.
    primary.mode = "hang";
    const t0 = Date.now();
    out = await viaProxy(port, target.port);
    assert.match(out, /hello/);
    assert.ok(Date.now() - t0 < 2000, "fallback must not wait for the client timeout");
    assert.equal(proxy.state.mode, "fallback");

    // 3) while in fallback, new requests skip the primary entirely (no added latency)
    const hits = primary.hits;
    out = await viaProxy(port, target.port);
    assert.match(out, /hello/);
    assert.equal(primary.hits, hits);
    assert.ok(proxy.state.fallbackRequests >= 2);

    // 4) primary still down: probe keeps us in fallback
    await proxy.probe();
    assert.equal(proxy.state.mode, "fallback");

    // 5) primary back: needs 2 consecutive good probes (no flapping)
    primary.mode = "ok";
    await proxy.probe();
    assert.equal(proxy.state.mode, "fallback");
    await proxy.probe();
    assert.equal(proxy.state.mode, "primary");
    out = await viaProxy(port, target.port);
    assert.match(out, /hello/);
    assert.equal(proxy.state.primaryRequests, 2);

    // 6) primary answers 503 (SOCKS up, WAN down, fast error): falls back too
    primary.mode = "refuse";
    out = await viaProxy(port, target.port);
    assert.match(out, /hello/);
    assert.equal(proxy.state.mode, "fallback");

    // 7) a proactive probe detects a dead primary even with no traffic
    primary.mode = "ok";
    await proxy.probe();
    await proxy.probe();
    assert.equal(proxy.state.mode, "primary");
    primary.mode = "hang";
    await proxy.probe();
    assert.equal(proxy.state.mode, "fallback");
  } finally {
    await proxy.stop();
    primary.server.close();
    target.server.close();
  }
});
