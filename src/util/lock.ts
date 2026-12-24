import fs from "node:fs";
import path from "node:path";

/** Exclusive lock file holding the daemon's pid. A stale lock (dead pid) is taken over. */
export function acquireLock(file: string): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.rmSync(file); } catch {} };
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(fs.readFileSync(file, "utf8"));
      if (pid && isAlive(pid)) throw new Error(`beawersd is already running (pid ${pid}).`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error("Could not take the beawersd lock.");
}

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; }
}
