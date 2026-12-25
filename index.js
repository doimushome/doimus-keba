"use strict";

const { KebaClient, mapKebaData } = require("./keba-api");

// doimus-keba — local integration for Keba KeContact P20/P30 charging stations
// over the local UDP Smart Home Interface (port 7090). It sends `report 1/2/3`
// and command telegrams; no account or cloud service is involved.

const MIN_POLL_MS = 5000;
const MAX_POLL_CONFIG_MS = 300000;
const DEFAULT_POLL_MS = 5000;
const MAX_BACKOFF_MS = 120000;

const CAPABILITIES = [
  "on", "online", "outlet_in_use", "connector_status", "charging", "error",
  "power", "current", "voltage", "session_energy_wh", "lifetime_energy_kwh",
  "max_current", "min_current", "max_current_limit", "firmware_version",
  "authorize", "deauthorize",
];

const UI_DESCRIPTOR = {
  sections: [
    {
      title: "EV Charger",
      rows: [
        { type: "toggle", key: "on", label: "Charging" },
        {
          type: "stepper",
          key: "max_current",
          label: "Max current",
          min_key: "min_current",
          max_key: "max_current_limit",
          step: 1,
          unit: "A",
        },
        { type: "value", key: "connector_status", label: "Status" },
        { type: "value", key: "power", label: "Power", unit: "W" },
        { type: "value", key: "session_energy_wh", label: "Session energy", unit: "Wh" },
        { type: "value", key: "current", label: "Current", unit: "A" },
        { type: "value", key: "voltage", label: "Voltage", unit: "V" },
        { type: "value", key: "lifetime_energy_kwh", label: "Lifetime energy", unit: "kWh" },
        { type: "value", key: "firmware_version", label: "Firmware" },
      ],
    },
  ],
};

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let log = (level, message) => {};

const defaultClientFactory = (cfg) => new KebaClient(cfg.ip);
let makeClient = defaultClientFactory;

function safeId(value) {
  return String(value == null ? "" : value).trim().replace(/[^A-Za-z0-9_-]/g, "-") || "charger";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const ip = String(cfg.ip || "").trim();
  const configuredSeconds = Number(cfg.pollInterval);
  const pollMs =
    Number.isFinite(configuredSeconds) && configuredSeconds > 0
      ? Math.max(MIN_POLL_MS, Math.min(MAX_POLL_CONFIG_MS, configuredSeconds * 1000))
      : DEFAULT_POLL_MS;
  return {
    ip,
    name: String(cfg.name || "").trim() || "Keba Charging Station",
    rfid: String(cfg.rfid || "").trim() || "00845500",
    pollMs,
  };
}

function ensureDevice(current, state) {
  const serial =
    current.identity && current.identity.Serial != null
      ? String(current.identity.Serial).trim()
      : "";
  const deviceId = `keba-${safeId(serial || current.ip)}`;
  current.meta = {
    minCurrent: state.min_current || 6,
    maxCurrentLimit: state.max_current_limit || 63,
  };

  if (!current.deviceId || current.deviceId !== deviceId) {
    current.api.registerDevice({
      id: deviceId,
      name: current.cfg.name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state,
      metadata: { icon: "car_charger", ui: UI_DESCRIPTOR },
    });
    current.deviceId = deviceId;
    log("info", `Registered charger ${serial || current.ip}`);
  }
}

async function pollOnce(current) {
  if (!current || current.stopped || current.inflight || !current.client) return null;
  current.inflight = true;
  try {
    if (!current.identity) current.identity = await current.client.getIdentity();
    if (current.stopped) return null;
    const status = await current.client.getStatus();
    if (current.stopped) return null;
    const state = mapKebaData(status, current.identity);
    ensureDevice(current, state);
    current.offlineLogged = false;
    current.backoff = current.baseMs;
    current.api.updateDeviceState(current.deviceId, state);
    return state;
  } catch (err) {
    if (!current.stopped) {
      const message = err && err.message ? err.message : String(err);
      if (!current.offlineLogged) {
        log("warn", `Read failed: ${message}`);
        current.offlineLogged = true;
      } else {
        log("debug", `Read failed: ${message}`);
      }
      if (current.deviceId) {
        try {
          current.api.updateDeviceState(current.deviceId, {
            online: false,
            connector_status: "offline",
          });
        } catch (_) {}
      }
      current.backoff = Math.min(current.backoff * 2, MAX_BACKOFF_MS);
    }
    return null;
  } finally {
    current.inflight = false;
  }
}

function scheduleNext(current, delayMs) {
  if (!current || current.stopped) return;
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  current.timer = setTimeout(async () => {
    current.timer = null;
    if (current.stopped) return;
    await pollOnce(current);
    if (!current.stopped) scheduleNext(current, current.backoff);
  }, delayMs);
  current.timer.unref(); // a pending poll must not keep the process alive
}

function pollSoon(current) {
  if (!current || current.stopped) return;
  scheduleNext(current, 1500);
}

async function testConfig() {
  const cfg = readConfig(savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() : {});
  if (!cfg.ip) return { ok: false, message: "Set the charging station IP address first." };
  const shared =
    active && active.client && active.ip === cfg.ip && !active.stopped ? active.client : null;
  const client = shared || makeClient({ ip: cfg.ip });
  try {
    const identity = await client.getIdentity();
    const status = await client.getStatus();
    const state = mapKebaData(status, identity);
    const power = state.power != null ? `, ${Math.round(state.power)} W` : "";
    return { ok: true, message: `Connected — ${state.connector_status}${power}.` };
  } catch (err) {
    return { ok: false, message: `Could not reach ${cfg.ip}: ${err.message || err}` };
  } finally {
    if (!shared && typeof client.close === "function") client.close();
  }
}

async function handleAction(action) {
  if (action === "testConfig") return testConfig();
  throw new Error(`unknown action: ${action}`);
}

async function handleCommand(deviceId, key, value) {
  const current = active;
  if (!current || current.stopped || !current.client) return;
  if (deviceId !== current.deviceId) return;

  try {
    if (key === "on") {
      await current.client.setCharging(Boolean(value));
    } else if (key === "max_current") {
      if (value === null || value === undefined || value === "") {
        throw new Error("Invalid current value");
      }
      const requested = Math.round(Number(value));
      if (!Number.isFinite(requested)) throw new Error("Invalid current value");
      const min = (current.meta && current.meta.minCurrent) || 6;
      const max = (current.meta && current.meta.maxCurrentLimit) || 63;
      const capped = Math.max(min, Math.min(max, requested));
      await current.client.setCurrent(capped);
      try {
        current.api.updateDeviceState(deviceId, { max_current: capped });
      } catch (_) {}
    } else if (key === "authorize") {
      await current.client.authorize(current.cfg.rfid);
    } else if (key === "deauthorize") {
      await current.client.deauthorize(current.cfg.rfid);
    } else {
      return;
    }
    pollSoon(current);
  } catch (err) {
    log("warn", `${key} failed: ${err.message || err}`);
    throw err;
  }
}

async function start(config, api) {
  stop();
  savedApi = api;
  log = (level, message) => api.log(level, `[Keba] ${message}`);
  disposeAction = api.onAction(handleAction);
  disposeCommand = api.onCommand(handleCommand);

  const current = {
    api,
    cfg: readConfig(config),
    ip: "",
    client: null,
    deviceId: null,
    identity: null,
    meta: {},
    timer: null,
    baseMs: DEFAULT_POLL_MS,
    backoff: DEFAULT_POLL_MS,
    inflight: false,
    stopped: false,
    offlineLogged: false,
  };
  active = current;

  if (!current.cfg.ip) {
    log("error", "Set the charging station IP address in the plugin settings.");
    return;
  }

  current.ip = current.cfg.ip;
  current.client = makeClient({ ip: current.ip });
  current.baseMs = current.cfg.pollMs;
  current.backoff = current.baseMs;

  await pollOnce(current);
  if (current.stopped) return;
  scheduleNext(current, current.backoff);
}

async function setConfig(config) {
  const api = savedApi;
  if (!api) return;
  stop();
  await start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true; // a late poll can no longer re-arm a timer or publish
    if (active.timer) clearTimeout(active.timer);
    if (active.client && typeof active.client.close === "function") {
      try {
        active.client.close();
      } catch (_) {}
    }
    active = null;
  }
  if (disposeCommand) {
    try {
      disposeCommand();
    } catch (_) {}
    disposeCommand = null;
  }
  if (disposeAction) {
    try {
      disposeAction();
    } catch (_) {}
    disposeAction = null;
  }
  savedApi = null;
  log = () => {};
}

// Test seam: swap the transport factory. Never called by the hub.
function __setClientFactory(factory) {
  makeClient = factory || defaultClientFactory;
}

function __pollOnce() {
  return pollOnce(active);
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClientFactory,
  __pollOnce,
};
