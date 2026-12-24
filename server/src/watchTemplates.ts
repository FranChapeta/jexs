import { readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

/**
 * Watch the templates (`.json`) under `dir`. `onChange` gets the ones that changed, all
 * at once when they change together.
 *
 * What the app writes under the dir while it runs (a SQLite database and its journal,
 * `secret.key`, uploads) is not a change. Nor is reading a template: Windows reports the
 * access time a read updates, when it writes it out, which can be long after the read,
 * so a template has changed only when its modification time moved. A report that names
 * no file, as Windows gives when many files change at once, has every template checked.
 */
export function watchTemplates(dir: string, onChange: (files: string[]) => void): FSWatcher {
  const readMtime = (file: string) => { try { return statSync(file).mtimeMs; } catch { return undefined; } };
  // A folder that goes away while it is being read leaves the templates already known
  const findTemplates = () => {
    try {
      return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".json")).map(name => path.join(dir, name));
    } catch { return []; }
  };
  const mtimes = new Map(findTemplates().map(file => [file, readMtime(file)]));
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  return watch(dir, { recursive: true }, (_event, name) => {
    if (name && !name.endsWith(".json")) return;
    const moved = (name ? [path.join(dir, name)] : [...new Set([...mtimes.keys(), ...findTemplates()])])
      .filter(file => readMtime(file) !== mtimes.get(file));
    if (moved.length === 0) return;
    for (const file of moved) {
      mtimes.set(file, readMtime(file));
      changed.add(file);
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      const files = [...changed];
      changed.clear();
      onChange(files);
    }, 150);
  });
}
