// HTTP proxy (CONNECT + plain HTTP) with active failover.
//
// Primary path : an upstream HTTP proxy (gost -> Twingate -> Orange Pi SOCKS -> Vivo).
// Fallback path: direct from this pod (cluster/Hetzner IP).
//
// gost's passive failover only reacts to a failure to reach the primary node. When the
// Pi answers but its WAN is dead, the SOCKS CONNECT hangs or fails and gost never falls
// back. So we probe the primary end-to-end (CONNECT to a probe host through it) and
// also fall back per request when a primary attempt fails before any byte flows.
//
// Env (all optional):
//   LISTEN_PORT (3128)  PRIMARY_URL (http://127.0.0.1:3129)  STATUS_PORT (3130)
//   PROBE_TARGET (checkip.amazonaws.com:443)  PROBE_INTERVAL_MS (5000)
//   CONNECT_TIMEOUT_MS (8000)  RECOVER_AFTER (2 consecutive good probes)
import http from "node:http";
import net from "node:net";

export function createFailoverProxy(options = {}) {
  const primary = new URL(options.primaryUrl ?? "http://127.0.0.1:3129");
  const primaryHost = primary.hostname;
  const primaryPort = Number(primary.port || 80);
  const probeTarget = options.probeTarget ?? "checkip.amazonaws.com:443";
  const probeIntervalMs = options.probeIntervalMs ?? 5000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 8000;
  const recoverAfter = options.recoverAfter ?? 2;
  const log = options.log ?? ((line) => console.log(JSON.stringify({ time: new Date().toISOString(), ...line })));

  const state = { mode: "primary", goodProbes: 0, lastChange: Date.now(), fallbackRequests: 0, primaryRequests: 0 };
  let probeTimer;
  let probing = false;

  function setMode(mode, reason) {
    if (state.mode === mode) return;
    state.mode = mode;
    state.goodProbes = 0;
    state.lastChange = Date.now();
    log({ level: "warn", msg: `egress mode -> ${mode}`, reason });
  }

  // CONNECT target through the primary proxy. Resolves with { socket, head } once the
  // primary answered 200; rejects on error, timeout or non-200.
  function connectViaPrimary(target) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(primaryPort, primaryHost);
      let buf = Buffer.alloc(0);
      let settled = false;
      const done = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners("data");
        if (err) {
          socket.destroy();
          reject(err);
        } else {
          resolve(value);
        }
      };
      const timer = setTimeout(() => done(new Error("primary connect timeout")), connectTimeoutMs);
      socket.on("error", (e) => done(e));
      socket.on("close", () => done(new Error("primary closed")));
      socket.on("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) return;
        const status = buf.subarray(0, buf.indexOf("\r\n")).toString();
        if (!/^HTTP\/1\.[01] 200/.test(status)) return done(new Error(`primary replied: ${status}`));
        done(null, { socket, head: buf.subarray(end + 4) });
      });
    });
  }

  function connectDirect(target) {
    return new Promise((resolve, reject) => {
      const idx = target.lastIndexOf(":");
      const host = target.slice(0, idx).replace(/^\[|\]$/g, "");
      const port = Number(target.slice(idx + 1));
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("direct connect timeout")); }, connectTimeoutMs);
      socket.once("error", (e) => { clearTimeout(timer); reject(e); });
      socket.once("connect", () => { clearTimeout(timer); socket.removeAllListeners("error"); resolve({ socket, head: Buffer.alloc(0) }); });
    });
  }

  async function openTunnel(target) {
    if (state.mode === "primary") {
      try {
        const tunnel = await connectViaPrimary(target);
        state.primaryRequests++;
        return tunnel;
      } catch (err) {
        setMode("fallback", `primary failed for ${target}: ${err.message}`);
      }
    }
    state.fallbackRequests++;
    return connectDirect(target);
  }

  async function probe() {
    if (probing) return;
    probing = true;
    try {
      const { socket } = await connectViaPrimary(probeTarget);
      socket.destroy();
      if (state.mode === "fallback") {
        state.goodProbes++;
        if (state.goodProbes >= recoverAfter) setMode("primary", "probe ok");
      } else {
        state.goodProbes = 0;
      }
    } catch (err) {
      state.goodProbes = 0;
      setMode("fallback", `probe failed: ${err.message}`);
    } finally {
      probing = false;
    }
  }

  const server = http.createServer((req, res) => {
    // Plain HTTP proxying (absolute-form request target).
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    const viaPrimary = state.mode === "primary";
    const upstream = http.request(
      viaPrimary
        ? { host: primaryHost, port: primaryPort, method: req.method, path: req.url, headers: req.headers, timeout: connectTimeoutMs }
        : { host: url.hostname, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers: req.headers, timeout: connectTimeoutMs },
      (up) => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); }
    );
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", (err) => {
      if (viaPrimary) setMode("fallback", `plain http via primary failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("connect", async (req, clientSocket, head) => {
    clientSocket.on("error", () => {});
    let tunnel;
    try {
      tunnel = await openTunnel(req.url);
    } catch (err) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const { socket: upstream, head: upstreamHead } = tunnel;
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.write("HTTP/1.1 200 Connection established\r\nProxy-Agent: home-egress-failover\r\n\r\n");
    if (upstreamHead.length) clientSocket.write(upstreamHead);
    if (head.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  return {
    server,
    state,
    probe,
    start(port, host) {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          probeTimer = setInterval(probe, probeIntervalMs);
          probeTimer.unref();
          resolve(server.address().port);
        });
      });
    },
    stop() {
      clearInterval(probeTimer);
      return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    }
  };
}

// Tiny status server: GET /status -> 200 {"mode":"primary"|"fallback",...}; GET /healthz -> 200.
// Prometheus-friendly text at /metrics (home_egress_fallback 1|0).
export function createStatusServer(proxy) {
  return http.createServer((req, res) => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`home_egress_fallback ${proxy.state.mode === "fallback" ? 1 : 0}\n`);
    } else if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(proxy.state));
    } else {
      res.writeHead(200).end("ok");
    }
  });
}
