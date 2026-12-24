import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** All runtime locations, resolved once from the environment. */
export interface Paths {
  home: string;          // ~/.beawers (runtime-owned)
  company: string;       // contracts, workflows, scheduler.json, models.json
  database: string;      // beawers.sqlite
  backups: string;
  logs: string;
  run: string;
  socket: string;
  lock: string;
  projectsRoot: string;  // where project workspaces live
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = path.resolve(env.BEAWERS_HOME ?? path.join(os.homedir(), ".beawers"));
  const run = path.join(home, "run");
  const socket = process.platform === "win32"
    ? `\\\\.\\pipe\\beawersd-${os.userInfo().username}${env.BEAWERS_HOME ? "-" + Buffer.from(home).toString("hex").slice(-12) : ""}`
    : path.join(run, "beawersd.sock");
  return {
    home,
    company: path.resolve(env.BEAWERS_COMPANY ?? path.join(REPO_ROOT, "company")),
    database: path.join(home, "database", "beawers.sqlite"),
    backups: path.join(home, "database", "backups"),
    logs: path.join(home, "logs"),
    run,
    socket,
    lock: path.join(run, "beawersd.lock"),
    // Clawders 1.3.5 (the previous version, before the rename) keeps its projects in ~/Clawders/projects; Beawers never touches them.
    projectsRoot: path.resolve(env.BEAWERS_PROJECTS ?? path.join(os.homedir(), "Beawers", "projects")),
  };
}

/** Cloud-synced folders corrupt SQLite WAL files; refuse them. */
export function isCloudSynced(p: string): boolean {
  return /(Mobile Documents|iCloud|OneDrive|Dropbox|Google Drive|Library\/CloudStorage)/i.test(p);
}
