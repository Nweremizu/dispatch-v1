/**
 * Minimal UI for exercising the gateway/backend:
 * - HTTP: /health, /ready, /metrics, /api/telemetry
 * - WS: auth, location, heartbeat, area subscription, trip events
 */

const el = (id) => document.getElementById(id);

const logEl = el("log");
const statusTextEl = el("statusText");

let ws = null;
let wsAuthed = false;

function nowIso() {
  return new Date().toISOString();
}

function log(line, obj) {
  const prefix = `[${nowIso()}] `;
  const text =
    obj === undefined
      ? `${prefix}${line}`
      : `${prefix}${line} ${JSON.stringify(obj)}`;
  logEl.textContent =
    (logEl.textContent ? logEl.textContent + "\n" : "") + text;
  logEl.scrollTop = logEl.scrollHeight;
}

function gatewayBase() {
  return el("gatewayBase").value.replace(/\/$/, "");
}

function gatewayWsUrl() {
  return el("gatewayWs").value;
}

function riderId() {
  return el("riderId").value.trim();
}

function coords() {
  return {
    lat: Number(el("lat").value),
    lng: Number(el("lng").value),
    speed: Number(el("speed").value),
    heading: Number(el("heading").value),
    accuracy: Number(el("accuracy").value),
  };
}

function setWsControls() {
  const connected = ws && ws.readyState === WebSocket.OPEN;
  el("btnWsAuth").disabled = !connected;
  el("btnWsClose").disabled = !connected;

  const canSend = connected && wsAuthed;
  el("btnWsLocation").disabled = !canSend;
  el("btnWsHeartbeat").disabled = !canSend;
  el("btnWsSubscribe").disabled = !canSend;
  el("btnWsTripAccept").disabled = !canSend;
  el("btnWsTripComplete").disabled = !canSend;
}

async function httpJson(method, path, body) {
  const url = `${gatewayBase()}${path}`;
  const init = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  const res = await fetch(url, init);
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  let parsed = text;
  if (contentType.includes("application/json")) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  return { status: res.status, body: parsed };
}

async function httpText(path) {
  const url = `${gatewayBase()}${path}`;
  const res = await fetch(url);
  const text = await res.text();
  return { status: res.status, text };
}

el("btnClear").addEventListener("click", () => {
  logEl.textContent = "";
});

el("btnCheck").addEventListener("click", async () => {
  statusTextEl.textContent = "checking…";
  try {
    const [health, ready, metrics] = await Promise.all([
      httpJson("GET", "/health"),
      httpJson("GET", "/ready"),
      httpText("/metrics"),
    ]);

    log("GET /health", health);
    log("GET /ready", ready);
    log("GET /metrics", {
      status: metrics.status,
      preview: metrics.text.slice(0, 120),
    });

    statusTextEl.textContent = `health=${health.status} ready=${ready.status} metrics=${metrics.status}`;
  } catch (err) {
    statusTextEl.textContent = "check failed";
    log("status check failed", { error: String(err) });
  }
});

el("btnWsConnect").addEventListener("click", () => {
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    log("ws already open/connecting");
    return;
  }

  wsAuthed = false;
  ws = new WebSocket(gatewayWsUrl());
  log("ws connecting", { url: gatewayWsUrl() });
  setWsControls();

  ws.addEventListener("open", () => {
    log("ws open");
    setWsControls();
  });

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(event.data);
      log("ws message", msg);

      if (msg.type === "auth_success") {
        wsAuthed = true;
        setWsControls();
      }
    } catch {
      log("ws message (non-json)", { data: String(event.data).slice(0, 200) });
    }
  });

  ws.addEventListener("close", (event) => {
    log("ws close", { code: event.code, reason: event.reason });
    wsAuthed = false;
    ws = null;
    setWsControls();
  });

  ws.addEventListener("error", () => {
    log("ws error");
  });
});

el("btnWsClose").addEventListener("click", () => {
  if (!ws) return;
  ws.close(1000, "client closed");
});

el("btnWsAuth").addEventListener("click", () => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  const payload = {
    riderId: riderId(),
    type: el("wsType").value,
    metadata: { client: "ui-mimic" },
  };
  const msg = { type: "auth", payload };
  ws.send(JSON.stringify(msg));
  log("ws send auth", msg);
});

function wsSend(type, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    log("ws not connected");
    return;
  }
  const msg = { type, payload };
  ws.send(JSON.stringify(msg));
  log(`ws send ${type}`, msg);
}

el("btnWsLocation").addEventListener("click", () => {
  const c = coords();
  wsSend("location", {
    lat: c.lat,
    lng: c.lng,
    heading: Number.isFinite(c.heading) ? c.heading : undefined,
    speed: Number.isFinite(c.speed) ? c.speed : undefined,
    accuracy: Number.isFinite(c.accuracy) ? c.accuracy : undefined,
  });
});

el("btnWsHeartbeat").addEventListener("click", () => {
  wsSend("heartbeat", { timestamp: Date.now() });
});

el("btnWsSubscribe").addEventListener("click", () => {
  const c = coords();
  wsSend("subscribe_area", { lat: c.lat, lng: c.lng, radiusKm: 5 });
});

el("btnWsTripAccept").addEventListener("click", () => {
  wsSend("trip_accept", { tripId: `trip-${Date.now()}` });
});

el("btnWsTripComplete").addEventListener("click", () => {
  wsSend("trip_complete", { tripId: `trip-${Date.now()}` });
});

el("btnHttpTelemetry").addEventListener("click", async () => {
  const c = coords();
  const body = {
    riderId: riderId(),
    latitude: c.lat,
    longitude: c.lng,
    timestamp: Date.now(),
    speed: Number.isFinite(c.speed) ? c.speed : undefined,
    heading: Number.isFinite(c.heading) ? c.heading : undefined,
    accuracy: Number.isFinite(c.accuracy) ? c.accuracy : undefined,
    status: 2,
  };

  try {
    const res = await httpJson("POST", "/api/telemetry", body);
    log("POST /api/telemetry", res);
  } catch (err) {
    log("POST /api/telemetry failed", { error: String(err) });
  }
});

el("btnHttpBatch").addEventListener("click", async () => {
  const c = coords();
  const updates = Array.from({ length: 10 }).map((_, i) => {
    const jitterLat = c.lat + (Math.random() - 0.5) * 0.002;
    const jitterLng = c.lng + (Math.random() - 0.5) * 0.002;
    return {
      riderId: `${riderId()}-${i + 1}`,
      latitude: jitterLat,
      longitude: jitterLng,
      timestamp: Date.now(),
      status: 2,
    };
  });

  try {
    const res = await httpJson("POST", "/api/telemetry/batch", { updates });
    log("POST /api/telemetry/batch", res);
  } catch (err) {
    log("POST /api/telemetry/batch failed", { error: String(err) });
  }
});

el("btnTelemetryHealth").addEventListener("click", async () => {
  try {
    const res = await httpJson("GET", "/api/telemetry/health");
    log("GET /api/telemetry/health", res);
  } catch (err) {
    log("GET /api/telemetry/health failed", { error: String(err) });
  }
});

el("btnTelemetryMetrics").addEventListener("click", async () => {
  try {
    const res = await httpJson("GET", "/api/telemetry/metrics");
    log("GET /api/telemetry/metrics", res);
  } catch (err) {
    log("GET /api/telemetry/metrics failed", { error: String(err) });
  }
});

setWsControls();
log("ui ready");
