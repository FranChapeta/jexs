/**
 * What a page may use in Electron, which otherwise grants a renderer everything it asks for.
 *
 * A project declares the permissions a browser would ask the user about in its package.json,
 * by the names `$permission` and the Permissions API use:
 *
 *   "jexs": { "permissions": ["microphone", "camera", "notifications"] }
 *
 * Those are granted, the microphone and the camera as the OS allows them; the rest a browser
 * asks about are denied, each with a console line saying where to declare it. What a browser
 * grants without asking (fullscreen, writing the clipboard, ...) is granted, declared or not.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isObject } from "@jexs/core";
import type { Session } from "electron";

/** A permission as Electron names it in its handlers, such as `media` for a microphone or camera. */
export type Permission = Parameters<NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>>[1];

export type Device = "microphone" | "camera";

/** What the OS says of the app's use of a device (`systemPreferences.getMediaAccessStatus`). */
export type OsStatus = (device: Device) => "not-determined" | "granted" | "denied" | "restricted" | "unknown";

/** Granted without being declared, as a browser grants them without asking. */
const DEFAULT_GRANTED = new Set<Permission>([
  "fullscreen", "pointerLock", "keyboardLock", "clipboard-sanitized-write", "screen-wake-lock",
  "persistent-storage", "background-sync", "mediaKeySystem", "speaker-selection",
]);

/** Electron's names that differ from the Permissions API's. */
const API_NAMES = new Map<Permission, string>([["midiSysex", "midi"]]);

/** The device of each of a `media` request's types. */
const DEVICES = new Map<string, Device>([["audio", "microphone"], ["video", "camera"]]);

const isDevice = (name: string): name is Device => name === "microphone" || name === "camera";

/**
 * What a request needs declared: Electron's `permission` by its Permissions API name, or a `media`
 * one's devices, from its `types`. A media check naming no device, as listing devices makes, will
 * do with either, so it needs the microphone unless only the camera is declared. Nothing for what
 * a browser grants without asking.
 */
function needs(permission: Permission, types: readonly string[], declared: ReadonlySet<string>): string[] {
  if (DEFAULT_GRANTED.has(permission)) return [];
  if (permission !== "media") return [API_NAMES.get(permission) ?? permission];
  const devices = types.flatMap(type => DEVICES.get(type) ?? []);
  if (devices.length > 0) return devices;
  return [declared.has("camera") && !declared.has("microphone") ? "camera" : "microphone"];
}

/** The first name a request for `permission` needs that the app doesn't declare, if any. */
export function undeclared(permission: Permission, types: readonly string[], declared: ReadonlySet<string>): string | undefined {
  return needs(permission, types, declared).find(name => !declared.has(name));
}

/** Whether a device the request needs is one the OS refuses the app, in its privacy settings. */
export function osRefuses(permission: Permission, types: readonly string[], declared: ReadonlySet<string>, status: OsStatus): boolean {
  return needs(permission, types, declared).some(name => {
    if (!isDevice(name)) return false;
    const answer = status(name);
    return answer === "denied" || answer === "restricted";
  });
}

/** The devices of a `media` request still pending the user's answer, which macOS asks for. */
export function pending(types: readonly string[], status: OsStatus): Device[] {
  return types.flatMap(type => DEVICES.get(type) ?? []).filter(device => status(device) === "not-determined");
}

/**
 * The permissions the project at `dir` declares, `jexs.permissions` in its package.json. None
 * without the file or the field; anything but a list of names throws, saying what it should be.
 */
export function declaredPermissions(dir: string): Set<string> {
  const file = path.join(dir, "package.json");
  if (!existsSync(file)) return new Set();
  const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
  const jexs = isObject(pkg) ? pkg.jexs : undefined;
  const list = isObject(jexs) ? jexs.permissions : undefined;
  if (list === undefined) return new Set();
  if (!Array.isArray(list) || !list.every(name => typeof name === "string")) {
    throw new Error(`package.json "jexs.permissions" must be a list of permission names, such as ["microphone", "camera"]`);
  }
  return new Set(list);
}

/**
 * Answers the default session's permission checks and requests: only the app's own pages
 * (`app:`) get anything, what the app doesn't declare is denied, and so is a device the OS
 * refuses it. A request for a device macOS hasn't asked the user about asks now. A check can only
 * say yes or no, so Electron has no "prompt": `$permission` reads a declared permission as
 * granted until the OS refuses it.
 */
export async function installPermissions(declared: ReadonlySet<string>): Promise<void> {
  const { session, systemPreferences } = await import("electron");
  const osDecides = process.platform === "darwin" || process.platform === "win32";
  const status: OsStatus = device => osDecides ? systemPreferences.getMediaAccessStatus(device) : "unknown";

  const told = new Set<string>();
  const allowed = (permission: Permission, types: readonly string[], url: string): boolean => {
    if (!url.startsWith("app:")) return false;
    const missing = undeclared(permission, types, declared);
    if (missing !== undefined) {
      if (!told.has(missing)) console.warn(`[jexs-electron] denied "${missing}": a page asked for it and the app doesn't declare it. Declare it in package.json: "jexs": { "permissions": ["${missing}"] }`);
      told.add(missing);
      return false;
    }
    return !osRefuses(permission, types, declared, status);
  };

  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin, details) =>
    allowed(permission, details.mediaType ? [details.mediaType] : [], origin));

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = "mediaTypes" in details ? details.mediaTypes ?? [] : [];
    if (!allowed(permission, types, details.requestingUrl || contents.getURL())) return callback(false);
    const unanswered = process.platform === "darwin" ? pending(types, status) : [];
    if (unanswered.length === 0) return callback(true);
    Promise.all(unanswered.map(device => systemPreferences.askForMediaAccess(device)))
      .then(answers => callback(answers.every(Boolean)), () => callback(false));
  });
}
