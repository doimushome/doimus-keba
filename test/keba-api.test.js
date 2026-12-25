"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");

const { KebaClient, mapKebaData, normalizeHost } = require("../keba-api");

const IDENTITY = {
  ID: "1",
  Product: "KC-P30-EC220112-000",
  Serial: "15017355",
  Firmware: "1.2.3",
};

const REPORT2 = {
  ID: "2",
  State: 3,
  Plug: 1,
  "Enable sys": 1,
  "Enable user": 1,
  "Max curr": 32000,
  "Curr HW": 32000,
  "Curr user": 16000,
  "Curr FS": 63000,
  "Tmo FS": 0,
  Setenergy: 0,
  Authreq: 0,
};

const REPORT3 = {
  ID: "3",
  U1: 230.1,
  U2: 230.0,
  U3: 230.2,
  I1: 15999,
  I2: 16000,
  I3: 16000,
  P: 11040000,
  PF: 1000,
  "E pres": 12345,
  "E total": 54242600,
};

test("mapKebaData maps a charging session", () => {
  const state = mapKebaData({ ...REPORT2, ...REPORT3 }, IDENTITY);
  assert.equal(state.online, true);
  assert.equal(state.connector_status, "charging");
  assert.equal(state.charging, true);
  assert.equal(state.on, true);
  assert.equal(state.outlet_in_use, true);
  assert.equal(state.error, false);
  assert.equal(state.power, 11040);
  assert.equal(state.current, 16);
  assert.equal(state.voltage, 230.1);
  assert.equal(state.session_energy_wh, 1234.5);
  assert.equal(state.lifetime_energy_kwh, 5424.26);
  assert.equal(state.max_current, 16);
  assert.equal(state.min_current, 6);
  assert.equal(state.max_current_limit, 32);
  assert.equal(state.firmware_version, "1.2.3");
});

test("mapKebaData maps idle, ready and error states", () => {
  const idle = mapKebaData({ ...REPORT2, State: 1, Plug: 0, "Enable sys": 0, "Enable user": 0 });
  assert.equal(idle.connector_status, "idle");
  assert.equal(idle.charging, false);
  assert.equal(idle.outlet_in_use, false);
  assert.equal(idle.on, false);

  const ready = mapKebaData({ ...REPORT2, State: 2, Plug: 1 });
  assert.equal(ready.connector_status, "waiting_for_ev");
  assert.equal(ready.outlet_in_use, true);
  assert.equal(ready.charging, false);
  assert.equal(ready.on, true);

  const error = mapKebaData({ ...REPORT2, State: 4 });
  assert.equal(error.connector_status, "error");
  assert.equal(error.error, true);
  const rejected = mapKebaData({ ...REPORT2, State: 5 });
  assert.equal(rejected.connector_status, "error");
  assert.equal(rejected.error, true);
});

test("mapKebaData clamps the current to the hardware maximum", () => {
  const state = mapKebaData({ ...REPORT2, "Curr user": 63000, "Curr HW": 16000 }, IDENTITY);
  assert.equal(state.max_current_limit, 16);
  assert.equal(state.max_current, 16);
});

test("mapKebaData handles missing enable flags and sparse data", () => {
  const charging = mapKebaData({ State: 3 }, IDENTITY);
  assert.equal(charging.on, true);
  assert.equal(charging.connector_status, "charging");
  assert.equal(charging.max_current_limit, 63);

  const sparse = mapKebaData({}, {});
  assert.equal(sparse.connector_status, "unknown");
  assert.equal(sparse.on, false);
  assert.equal(sparse.power, undefined);
});

function startMockServer() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const received = [];
    socket.on("message", (buf, rinfo) => {
      const text = buf.toString("utf8");
      received.push(text);
      let reply = "TCH-OK :done";
      if (text === "report 1") reply = JSON.stringify(IDENTITY);
      else if (text === "report 2") reply = JSON.stringify(REPORT2);
      else if (text === "report 3") reply = JSON.stringify(REPORT3);
      else if (text === "ena 0") reply = "TCH-ERR";
      socket.send(reply, rinfo.port, rinfo.address);
    });
    socket.bind(0, "127.0.0.1", () => {
      resolve({ socket, received, port: socket.address().port });
    });
  });
}

test("KebaClient talks UDP with a mock charging station", async () => {
  const server = await startMockServer();
  const client = new KebaClient("127.0.0.1", {
    port: server.port,
    localPort: 0,
  });
  try {
    const identity = await client.getIdentity();
    assert.equal(identity.Serial, "15017355");

    const status = await client.getStatus();
    assert.equal(status.State, 3);
    assert.equal(status.U1, 230.1);

    await client.setCharging(true);
    await assert.rejects(() => client.setCharging(false), /rejected the command/);
    await client.setCurrent(12);
    await client.authorize("00845500");
    await client.deauthorize("00845500");

    assert.ok(server.received.includes("report 1"));
    assert.ok(server.received.includes("report 2"));
    assert.ok(server.received.includes("report 3"));
    assert.ok(server.received.includes("ena 1"));
    assert.ok(server.received.includes("currtime 12000 1"));
    assert.ok(server.received.includes("start 00845500 01010400000000000000"));
    assert.ok(server.received.includes("stop 00845500"));

    await assert.rejects(() => client.setCurrent(3), /between 6 and 63/);
    await assert.rejects(() => client.authorize("zz"), /Invalid RFID tag/);
  } finally {
    client.close();
    server.socket.close();
  }
});

test("KebaClient requires a host and normalizes a full URL", () => {
  assert.throws(() => new KebaClient(""), /IP address first/);
  assert.equal(normalizeHost("http://192.168.1.60/"), "192.168.1.60");
});
