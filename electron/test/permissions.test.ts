import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { declaredPermissions, osRefuses, pending, undeclared, type Device, type OsStatus } from "../src/permissions.js";

const os = (answers: Partial<Record<Device, ReturnType<OsStatus>>>): OsStatus => device => answers[device] ?? "granted";
const both = new Set(["microphone", "camera"]);

test("what a request needs and the app doesn't declare is named", () => {
  assert.equal(undeclared("notifications", [], new Set(["notifications"])), undefined);
  assert.equal(undeclared("notifications", [], new Set()), "notifications");
  assert.equal(undeclared("geolocation", [], new Set(["notifications"])), "geolocation");
  assert.equal(undeclared("midi", [], new Set(["midi"])), undefined);
  assert.equal(undeclared("midiSysex", [], new Set(["midi"])), undefined, "system exclusive MIDI goes by midi");
});

test("what a browser grants without asking needs no declaring", () => {
  for (const permission of ["fullscreen", "clipboard-sanitized-write", "pointerLock", "persistent-storage", "speaker-selection"] as const) {
    assert.equal(undeclared(permission, [], new Set()), undefined, permission);
  }
});

test("a media request needs each of its devices declared", () => {
  assert.equal(undeclared("media", ["audio"], new Set(["microphone"])), undefined);
  assert.equal(undeclared("media", ["video"], new Set(["microphone"])), "camera");
  assert.equal(undeclared("media", ["audio", "video"], new Set(["microphone"])), "camera");
  assert.equal(undeclared("media", ["audio", "video"], both), undefined);
});

test("a media check naming no device, as listing devices makes, will do with either", () => {
  assert.equal(undeclared("media", [], new Set(["camera"])), undefined);
  assert.equal(undeclared("media", ["unknown"], new Set(["microphone"])), undefined);
  assert.equal(undeclared("media", [], new Set()), "microphone");
});

test("a device the OS refuses the app is refused, whatever the app declares", () => {
  assert.equal(osRefuses("media", ["audio"], both, os({ microphone: "granted" })), false);
  assert.equal(osRefuses("media", ["audio"], both, os({ microphone: "denied" })), true);
  assert.equal(osRefuses("media", ["audio"], both, os({ microphone: "restricted" })), true);
  assert.equal(osRefuses("media", ["audio"], both, os({ microphone: "not-determined" })), false, "not asked yet is not refused");
  assert.equal(osRefuses("media", ["audio", "video"], both, os({ camera: "denied" })), true);
  assert.equal(osRefuses("media", ["video"], both, os({ microphone: "denied" })), false);
  assert.equal(osRefuses("media", [], new Set(["camera"]), os({ microphone: "denied" })), false, "a check for either goes by the one declared");
  assert.equal(osRefuses("notifications", [], new Set(["notifications"]), os({ microphone: "denied" })), false);
  assert.equal(osRefuses("media", ["audio"], both, () => "unknown"), false, "an OS without the setting refuses nothing");
});

test("the devices the user hasn't answered for are pending", () => {
  assert.deepEqual(pending(["audio"], os({ microphone: "not-determined" })), ["microphone"]);
  assert.deepEqual(pending(["audio", "video"], os({ camera: "not-determined" })), ["camera"]);
  assert.deepEqual(pending(["audio"], os({ microphone: "granted" })), []);
  assert.deepEqual(pending([], os({ microphone: "not-determined" })), []);
});

const dir = mkdtempSync(path.join(tmpdir(), "jexs-permissions-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const project = (pkg: unknown) => {
  const at = mkdtempSync(path.join(dir, "p-"));
  if (pkg !== undefined) writeFileSync(path.join(at, "package.json"), JSON.stringify(pkg));
  return at;
};

test("the declared permissions are package.json's jexs.permissions", () => {
  assert.deepEqual([...declaredPermissions(project({ jexs: { permissions: ["microphone", "camera"] } }))], ["microphone", "camera"]);
  assert.equal(declaredPermissions(project({ name: "app" })).size, 0);
  assert.equal(declaredPermissions(project({ jexs: { nodes: "x.js" } })).size, 0);
  assert.equal(declaredPermissions(project(undefined)).size, 0);
  assert.throws(() => declaredPermissions(project({ jexs: { permissions: "microphone" } })), /must be a list of permission names/);
  assert.throws(() => declaredPermissions(project({ jexs: { permissions: ["microphone", 1] } })), /must be a list of permission names/);
});
