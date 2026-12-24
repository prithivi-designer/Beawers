import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO_ROOT, type Paths } from "../paths.ts";
import { PROTOCOL_VERSION } from "../version.ts";

export class RuntimeClient {
  private sock!: net.Socket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onEvent: (e: any) => void = () => {};
  onClose: () => void = () => {};

  static async connect(paths: Paths, opts: { autostart?: boolean } = {}): Promise<RuntimeClient> {
    const c = new RuntimeClient();
    try {
      await c.open(paths.socket);
    } catch (e) {
      if (!opts.autostart) throw new Error(`beawersd is not running (${paths.socket}). Start it with: npm run daemon`);
      startDaemon(paths);
      let last: unknown = e;
      for (let i = 0; i < 50; i++) {
        await sleep(200);
        try { await c.open(paths.socket); last = null; break; } catch (err) { last = err; }
      }
      if (last) throw new Error(`beawersd did not start; see ${path.join(paths.logs, "beawersd.out.log")}`);
    }
    await c.call("system.hello", { protocol: PROTOCOL_VERSION });
    return c;
  }

  private open(socketPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = net.createConnection(socketPath);
      s.once("connect", () => { this.sock = s; this.wire(); resolve(); });
      s.once("error", reject);
    });
  }

  private wire() {
    let buf = "";
    this.sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === "event") { this.onEvent(msg.params); continue; }
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      }
    });
    this.sock.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("connection to beawersd closed"));
      this.pending.clear();
      this.onClose();
    });
  }

  call<T = any>(method: string, params: unknown = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sock.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  close() { this.sock?.end(); }
}

/** Start beawersd detached so it outlives the adapter and the Claude session. */
export function startDaemon(paths: Paths) {
  fs.mkdirSync(paths.logs, { recursive: true });
  const out = fs.openSync(path.join(paths.logs, "beawersd.out.log"), "a");
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "bin", "beawersd.ts")], {
    detached: true, stdio: ["ignore", out, out], env: process.env,
  });
  child.unref();
}
