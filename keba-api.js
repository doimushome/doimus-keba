"use strict";

const dgram = require("node:dgram");
const { setTimeout: delay } = require("node:timers/promises");

const DEFAULT_PORT = 7090;
const IDENTITY_TIMEOUT_MS = 2000;
const STATUS_TIMEOUT_MS = 700;
const COMMAND_TIMEOUT_MS = 1500;

// State enum from the Keba UDP Smart Home Interface.
const STATE_STATUS = new Map([
  [0, "preparing"],
  [1, "idle"],
  [2, "waiting_for_ev"],
  [3, "charging"],
  [4, "error"],
  [5, "error"],
]);

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toInt(value) {
  const n = toNumber(value);
  return n === null ? null : Math.round(n);
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function mapKebaData(status, identity) {
  const source = status && typeof status === "object" ? status : {};
  const info = identity && typeof identity === "object" ? identity : {};
  const stateCode = toInt(source.State);
  const plugCode = toInt(source.Plug);
  const mapped = STATE_STATUS.get(stateCode);
  const charging = stateCode === 3;
  const error = stateCode === 4 || stateCode === 5;
  const connected = plugCode !== null ? plugCode > 0 : stateCode === 2 || stateCode === 3;
  const enableUser = toInt(source["Enable user"]);
  const enableSys = toInt(source["Enable sys"]);
  const enabled =
    enableUser !== null && enableSys !== null ? enableUser === 1 && enableSys === 1 : charging;

  const state = {
    on: charging || enabled,
    online: true,
    connector_status: mapped || "unknown",
    charging,
    error,
    outlet_in_use: connected,
    min_current: 6,
  };

  const hardwareMa = toNumber(source["Curr HW"]);
  const limit =
    hardwareMa !== null && hardwareMa > 0
      ? Math.max(6, Math.min(63, Math.round(hardwareMa / 1000)))
      : 63;
  state.max_current_limit = limit;
  const userMa = toNumber(source["Curr user"]) ?? toNumber(source["Max curr"]);
  if (userMa !== null) {
    state.max_current = Math.min(limit, Math.max(0, round(userMa / 1000, 1)));
  }

  const i1 = toNumber(source.I1);
  if (i1 !== null) state.current = round(Math.max(0, i1 / 1000), 1);
  const u1 = toNumber(source.U1);
  if (u1 !== null) state.voltage = round(Math.max(0, u1), 1);
  const power = toNumber(source.P);
  if (power !== null) state.power = round(Math.max(0, power / 1000), 1);
  const ePres = toNumber(source["E pres"]);
  if (ePres !== null) state.session_energy_wh = round(Math.max(0, ePres / 10), 1);
  const eTotal = toNumber(source["E total"]);
  if (eTotal !== null) state.lifetime_energy_kwh = round(Math.max(0, eTotal / 10000), 2);

  if (typeof info.Firmware === "string" && info.Firmware.trim()) {
    state.firmware_version = info.Firmware.trim();
  }
  return state;
}

class KebaClient {
  constructor(host, options = {}) {
    this.host = normalizeHost(host);
    if (!this.host) throw new Error("Set the charging station IP address first.");
    this.port = Number(options.port) || DEFAULT_PORT;
    this.localPort =
      options.localPort === undefined ? this.port : Number(options.localPort);
    this._socket = null;
    this._incoming = [];
    this._waiters = new Set();
    this._queue = Promise.resolve();
  }

  // Serialize requests: the charger expects one command/report exchange at a
  // time on its UDP interface.
  _serial(run) {
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async _ensureSocket() {
    if (this._socket) return this._socket;
    const socket = dgram.createSocket("udp4");
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        socket.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        socket.removeListener("error", onError);
        resolve();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(this.localPort);
    });
    socket.on("error", () => {});
    socket.on("message", (buf) => this._onMessage(buf));
    this._socket = socket;
    return socket;
  }

  _onMessage(buf) {
    const text = buf.toString("utf8").trim();
    let data = null;
    try {
      data = JSON.parse(text);
      if (data && typeof data === "object" && !Array.isArray(data)) this._incoming.push(data);
      else data = null;
    } catch (_) {
      data = null;
    }
    for (const waiter of [...this._waiters]) {
      if (!waiter.match(text, data)) continue;
      clearTimeout(waiter.timer);
      this._waiters.delete(waiter);
      waiter.resolve({ text, data });
    }
  }

  _waitFor(match, timeoutMs) {
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this._waiters.delete(waiter);
        reject(new Error("No reply from the charging station"));
      }, timeoutMs);
      this._waiters.add(waiter);
    });
  }

  async _send(payload) {
    const socket = await this._ensureSocket();
    await new Promise((resolve, reject) => {
      socket.send(payload, this.port, this.host, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async getIdentity() {
    return this._serial(async () => {
      await this._ensureSocket();
      const wait = this._waitFor(
        (_text, data) => Boolean(data && String(data.ID) === "1" && data.Serial),
        IDENTITY_TIMEOUT_MS,
      );
      await this._send("report 1");
      const reply = await wait;
      return reply.data;
    });
  }

  async getStatus() {
    return this._serial(async () => {
      await this._ensureSocket();
      this._incoming = [];
      await this._send("report 2");
      await delay(100);
      await this._send("report 3");
      const deadline = Date.now() + STATUS_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const has2 = this._incoming.some((item) => String(item.ID) === "2");
        const has3 = this._incoming.some((item) => String(item.ID) === "3");
        if (has2 && has3) break;
        await delay(25);
      }
      const merged = {};
      let got = false;
      for (const item of this._incoming) {
        if (["2", "3", "100"].includes(String(item.ID))) {
          Object.assign(merged, item);
          got = true;
        }
      }
      this._incoming = [];
      if (!got) throw new Error("No reply from the charging station");
      return merged;
    });
  }

  async _command(payload) {
    return this._serial(async () => {
      await this._ensureSocket();
      const wait = this._waitFor(
        (text) => text.includes("TCH-OK") || text.includes("TCH-ERR"),
        COMMAND_TIMEOUT_MS,
      );
      await this._send(payload);
      const reply = await wait;
      if (reply.text.includes("TCH-ERR")) {
        throw new Error("The charging station rejected the command");
      }
    });
  }

  async setCharging(on) {
    await this._command(on ? "ena 1" : "ena 0");
  }

  async setCurrent(amps) {
    const value = Number(amps);
    if (!Number.isFinite(value) || value < 6 || value > 63) {
      throw new Error("Current must be between 6 and 63 A");
    }
    await this._command(`currtime ${Math.round(value * 1000)} 1`);
  }

  async authorize(rfid) {
    if (!/^[0-9a-fA-F]{1,16}$/.test(String(rfid || ""))) {
      throw new Error("Invalid RFID tag");
    }
    await this._command(`start ${rfid} 01010400000000000000`);
  }

  async deauthorize(rfid) {
    if (!/^[0-9a-fA-F]{1,16}$/.test(String(rfid || ""))) {
      throw new Error("Invalid RFID tag");
    }
    await this._command(`stop ${rfid}`);
  }

  close() {
    if (this._socket) {
      try {
        this._socket.close();
      } catch (_) {}
      this._socket = null;
    }
    for (const waiter of this._waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Connection closed"));
    }
    this._waiters.clear();
  }
}

module.exports = {
  KebaClient,
  mapKebaData,
  normalizeHost,
};
