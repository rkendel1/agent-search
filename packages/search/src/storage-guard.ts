import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Preflight for file storage, run before the database is opened.
 *
 * @feltdb/core (0.26.0) opens a directory whose snapshot (state.json) cannot be read, and whose
 * backup (state.json.backup) cannot be read either, by reinitializing an empty database; its next
 * write starts a new journal generation and the old journal is removed. For this product that is
 * silent loss of every key, publication and import, and a newly generated network identity.
 * Search refuses to open such a directory instead. It reads only; it never repairs or rewrites.
 *
 * The cases FeltDB itself recovers safely (a torn final journal append, a readable backup) are
 * left to FeltDB. A corrupt journal record is already refused by FeltDB.
 */
export class StorageIntegrityError extends Error {
  readonly code = "STORAGE_INTEGRITY";
}

function readable(path: string): boolean {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return !!v && typeof v === "object" && !Array.isArray(v) && "version" in v;
  } catch {
    return false;
  }
}

export function checkFileStorage(dir: string): void {
  if (!existsSync(dir)) return; // a new installation
  const state = join(dir, "state.json");
  const backup = `${state}.backup`;
  const journals = readdirSync(dir).filter((f) => /^state\.\d+\.journal$/.test(f));
  const restore = "Nothing was opened or changed. Restore the data directory from a backup (see docs/operations/backup-restore.md); do not delete the directory, which would create a new network identity.";
  if (!existsSync(state)) {
    if (journals.length) throw new StorageIntegrityError(`storage at ${dir} has journal files (${journals.join(", ")}) but no state.json; opening it would start an empty database. ${restore}`);
    return;
  }
  if (readable(state)) return;
  if (existsSync(backup) && readable(backup)) return; // FeltDB recovers from its own backup and says so
  throw new StorageIntegrityError(`storage snapshot ${state} is unreadable and there is no readable backup; opening it would start an empty database and discard the journal. ${restore}`);
}
