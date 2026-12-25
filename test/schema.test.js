"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("manifest declares a native plugin with the connection test action", () => {
  assert.equal(manifest.name, "doimus-keba");
  assert.equal(manifest.doimus.type, "native");
  assert.equal(manifest.doimus.test_action, "testConfig");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
});

test("config schema exposes optional IP, advanced RFID tag and poll interval", () => {
  const ip = schema.schema.properties.ip;
  assert.equal(ip.type, "string");
  assert.equal(ip.required, undefined);

  const rfid = schema.schema.properties.rfid;
  assert.equal(rfid.type, "string");
  assert.equal(rfid.default, "00845500");
  assert.equal(rfid.advanced, true);

  const poll = schema.schema.properties.pollInterval;
  assert.equal(poll.type, "integer");
  assert.equal(poll.default, 5);
  assert.equal(poll.advanced, true);
  assert.equal(poll.minimum, 5);
  assert.equal(poll.maximum, 300);
});
