import type net from "node:net";
import { resolvePaths } from "./paths.ts";
import { Runtime } from "./runtime.ts";
import { serve } from "./ipc/server.ts";
import { acquireLock } from "./util/lock.ts";
import { serveOffice } from "./office/server.ts";

export async function runDaemon() {
  const paths = resolvePaths();
  const release = acquireLock(paths.lock);
  let rt: Runtime | undefined;
  let server: net.Server | undefined;
  const shutdown = async (sig: string) => {
    rt?.events.emit("runtime.stopping", { signal: sig });
    server?.close();
    await rt?.close();
    release();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  try {
    rt = await Runtime.open(paths);
    server = await serve(rt, paths.socket);
    rt.start();
    try {
      const office = await serveOffice(rt);
      rt.officeUrl = office.url;
      console.log(`  live office: ${office.url}`);
    } catch (e) { console.error(`live office not started: ${(e as Error).message}`); }
    // Nightly backup (VACUUM INTO), 14 kept. Checked hourly so a sleeping laptop still catches up.
    const backupIfDue = () => {
      const last = rt!.store.meta("last_backup_at");
      if (!last || Date.now() - Date.parse(last) > 24 * 3600 * 1000) rt!.store.backup(paths.backups);
    };
    backupIfDue();
    setInterval(backupIfDue, 3600 * 1000).unref();
    console.log(`beawersd ${process.pid} listening on ${paths.socket}`);
    console.log(`  home: ${paths.home}\n  projects: ${paths.projectsRoot}\n  company: ${paths.company}`);
  } catch (e) {
    console.error(String((e as Error).stack ?? e));
    release();
    process.exit(1);
  }
}
