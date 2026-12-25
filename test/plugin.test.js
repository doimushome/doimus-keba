"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../index");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const IDENTITY = {
  ID: "1",
  Product: "KC-P30-EC220112-000",
  Serial: "15017355",
  Firmware: "1.2.3",
};

const STATUS = {
  ID: "2",
  State: 3,
  Plug: 1,
  "Enable sys": 1,
  "Enable user": 1,
  "Max curr": 32000,
  "Curr HW": 32000,
  "Curr user": 16000,
  "Curr FS": 63000,
  "E pres": 12345,
  "E total": 54242600,
  I1: 15999,
  U1: 230.1,
  P: 11040000,
};

function makeFakeApi() {
  return {
    registered: [],
    updates: [],
    logs: [],
    config: {},
    log(level, msg) {
      this.logs.push({ level, msg });
    },
    registerDevice(device) {
      this.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      this.updates.push({ deviceId, state });
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        if (this.commandHandler === handler) this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        if (this.actionHandler === handler) this.actionHandler = null;
      };
    },
  };
}

function makeFakeClient(identity = IDENTITY) {
  return {
    calls: [],
    identity: clone(identity),
    status: clone(STATUS),
    fail: null,
    closed: false,
    async getIdentity() {
      this.calls.push(["identity"]);
      if (this.fail) throw new Error(this.fail);
      return clone(this.identity);
    },
    async getStatus() {
      this.calls.push(["status"]);
      if (this.fail) throw new Error(this.fail);
      return clone(this.status);
    },
    async setCharging(value) {
      this.calls.push(["setCharging", value]);
    },
    async setCurrent(amps) {
      this.calls.push(["setCurrent", amps]);
    },
    async authorize(rfid) {
      this.calls.push(["authorize", rfid]);
    },
    async deauthorize(rfid) {
      this.calls.push(["deauthorize", rfid]);
    },
    close() {
      this.closed = true;
    },
  };
}

async function setup(config, fake = makeFakeClient()) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setClientFactory(() => fake);
  await plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setClientFactory(null);
});

test("registers a car_charger device with controls and state", async () => {
  const { api } = await setup({ ip: "192.168.1.60", name: "Garage Keba" });

  assert.equal(api.registered.length, 1);
  const device = api.registered[0];
  assert.equal(device.id, "keba-15017355");
  assert.equal(device.name, "Garage Keba");
  assert.equal(device.type, "car_charger");
  for (const key of ["on", "max_current", "connector_status", "power", "session_energy_wh", "authorize"]) {
    assert.ok(device.capabilities.includes(key), `capability ${key}`);
  }
  assert.equal(device.state.connector_status, "charging");
  assert.equal(device.state.power, 11040);

  const rows = device.metadata.ui.sections[0].rows;
  assert.equal(rows.find((row) => row.key === "on").type, "toggle");
  const stepper = rows.find((row) => row.key === "max_current");
  assert.equal(stepper.type, "stepper");
  assert.equal(stepper.min_key, "min_current");
  assert.equal(stepper.max_key, "max_current_limit");
  assert.equal(stepper.unit, "A");
  assert.equal(rows.find((row) => row.key === "authorize"), undefined);

  const last = api.updates.at(-1);
  assert.equal(last.deviceId, "keba-15017355");
  assert.equal(last.state.lifetime_energy_kwh, 5424.26);
});

test("maps app commands onto the UDP command set", async () => {
  const { api, fake } = await setup({ ip: "192.168.1.60", rfid: "aabbccdd" });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "on", true);
  await api.commandHandler(deviceId, "on", false);
  await api.commandHandler(deviceId, "max_current", 50);
  await api.commandHandler(deviceId, "max_current", 2);
  await api.commandHandler(deviceId, "max_current", 10);
  await api.commandHandler(deviceId, "authorize", true);
  await api.commandHandler(deviceId, "deauthorize", true);
  await api.commandHandler(deviceId, "unknown_key", 1);
  await api.commandHandler("other-device", "on", true);

  assert.deepEqual(fake.calls.filter((c) => c[0] !== "identity" && c[0] !== "status"), [
    ["setCharging", true],
    ["setCharging", false],
    ["setCurrent", 32],
    ["setCurrent", 6],
    ["setCurrent", 10],
    ["authorize", "aabbccdd"],
    ["deauthorize", "aabbccdd"],
  ]);
  assert.ok(api.updates.some((entry) => entry.state.max_current === 32));
});

test("command failure is logged and rethrown", async () => {
  const fake = makeFakeClient();
  const { api } = await setup({ ip: "192.168.1.60" }, fake);
  fake.setCharging = async () => {
    throw new Error("The charging station rejected the command");
  };

  await assert.rejects(
    () => api.commandHandler(api.registered[0].id, "on", true),
    /rejected the command/,
  );
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /failed/.test(entry.msg)));
});

test("publishes offline state and throttles the warning while unreachable", async () => {
  const fake = makeFakeClient();
  const { api } = await setup({ ip: "192.168.1.60" }, fake);

  fake.fail = "ECONNREFUSED";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.online, false);
  assert.equal(api.updates.at(-1).state.connector_status, "offline");
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);

  await plugin.__pollOnce();
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);
  assert.equal(api.logs.filter((entry) => entry.level === "debug").length, 1);
  assert.equal(fake.calls.filter((c) => c[0] === "identity").length, 1, "identity fetched only once");
});

test("setConfig tears down the old instance and starts with the new config", async () => {
  const first = makeFakeClient();
  const second = makeFakeClient({ ...IDENTITY, Serial: "99988877" });
  const api = makeFakeApi();
  const config = { ip: "10.0.0.1", pollInterval: 300 };
  api.config = config;
  plugin.__setClientFactory((cfg) => (cfg.ip === "10.0.0.2" ? second : first));

  await plugin.start(config, api);
  await plugin.setConfig({ ip: "10.0.0.2", pollInterval: 300 });

  assert.equal(api.registered.length, 2);
  assert.equal(api.registered[0].id, "keba-15017355");
  assert.equal(api.registered[1].id, "keba-99988877");
  assert.equal(first.closed, true);
});

test("testConfig reports the charger state or a readable failure", async () => {
  const api = makeFakeApi();
  api.config = { ip: "192.168.1.60" };
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(api.config, api);

  const ok = await api.actionHandler("testConfig");
  assert.equal(ok.ok, true);
  assert.match(ok.message, /charging/);
  assert.match(ok.message, /11040 W/);

  plugin.stop();
  const apiNoIp = makeFakeApi();
  apiNoIp.config = {};
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(apiNoIp.config, apiNoIp);
  const missing = await apiNoIp.actionHandler("testConfig");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /IP address/);

  plugin.stop();
  const apiFail = makeFakeApi();
  apiFail.config = { ip: "192.168.1.60" };
  const fake = makeFakeClient();
  fake.fail = "timeout";
  let tempClient = null;
  plugin.__setClientFactory(() => {
    tempClient = fake;
    return fake;
  });
  await plugin.start(apiFail.config, apiFail);
  const failed = await apiFail.actionHandler("testConfig");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /timeout/);
  assert.equal(tempClient.closed, false, "running client is reused");

  await assert.rejects(() => apiFail.actionHandler("nope"), /unknown action/);
});

test("start without an IP logs an error and registers nothing", async () => {
  let created = 0;
  plugin.__setClientFactory(() => {
    created += 1;
    return makeFakeClient();
  });
  const api = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api);
  assert.equal(created, 0);
  assert.equal(api.registered.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error"));
  const result = await api.actionHandler("testConfig");
  assert.equal(result.ok, false);
});

test("stop is idempotent, disposes handlers and closes the socket", async () => {
  plugin.stop();
  const { api, fake } = await setup({ ip: "192.168.1.60" });
  assert.ok(api.commandHandler);
  assert.ok(api.actionHandler);
  plugin.stop();
  assert.equal(api.commandHandler, null);
  assert.equal(api.actionHandler, null);
  assert.equal(fake.closed, true);
  plugin.stop();
});
