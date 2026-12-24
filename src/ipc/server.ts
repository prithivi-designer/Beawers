import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import type { Runtime } from "../runtime.ts";

/**
 * JSON-RPC 2.0 over a Unix domain socket (mode 0600) or a Windows named pipe; newline-delimited.
 * events.subscribe pushes {"method":"event"} notifications, replaying from the caller's last seen seq.
 */
export function serve(rt: Runtime, socketPath: string): Promise<net.Server> {
  if (process.platform !== "win32") {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(socketPath)) fs.rmSync(socketPath);
  }
  const server = net.createServer((sock) => {
    let buf = "";
    const unsubs: (() => void)[] = [];
    const send = (msg: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n"); };
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let req: any;
        try { req = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
        if (req.method === "events.subscribe") {
          const pid = req.params?.project ?? null;
          for (const e of rt.events.since(req.params?.sinceSeq ?? 0, pid ?? undefined, 1000)) send({ jsonrpc: "2.0", method: "event", params: e });
          unsubs.push(rt.events.subscribe((e) => { if (!pid || e.projectId === pid) send({ jsonrpc: "2.0", method: "event", params: e }); }));
          send({ jsonrpc: "2.0", id: req.id, result: { subscribed: true } });
          continue;
        }
        rt.handle(req.method, req.params)
          .then((result) => send({ jsonrpc: "2.0", id: req.id, result: result ?? null }))
          .catch((e) => send({ jsonrpc: "2.0", id: req.id, error: { code: e.code ?? -32000, message: String(e.message ?? e) } }));
      }
    });
    sock.on("close", () => unsubs.forEach((u) => u()));
    sock.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      if (process.platform !== "win32") fs.chmodSync(socketPath, 0o600);
      resolve(server);
    });
  });
}
