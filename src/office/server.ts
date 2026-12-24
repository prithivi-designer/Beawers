import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Runtime } from "../runtime.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function token(home: string): string {
  const f = path.join(home, "office-token");
  if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
  const t = randomBytes(18).toString("base64url");
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * The live office: a page on 127.0.0.1 where the owner watches the employees work. It only reads the runtime's
 * state and event log. A secret token in the link keeps other local users and web pages out.
 */
export async function serveOffice(rt: Runtime, preferredPort = Number(process.env.BEAWERS_OFFICE_PORT ?? 4747)): Promise<{ server: http.Server; url: string }> {
  const secret = token(rt.paths.home);
  const page = () => fs.readFileSync(path.join(HERE, "office.html"), "utf8").replace("__TOKEN__", secret);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const ok = same(u.searchParams.get("token") ?? "", secret);
    const json = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
    if (!ok) { res.writeHead(403, { "content-type": "text/plain" }); res.end("Open the Beawers office from its link (beawers_open_office, or `node bin/beawers.ts office`)."); return; }
    try {
      if (u.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" });
        res.end(page());
      } else if (u.pathname === "/api/state") {
        json(200, await rt.handle("office.state", { project: u.searchParams.get("project") || undefined }));
      } else if (u.pathname.startsWith("/api/task/")) {
        json(200, await rt.handle("office.taskSteps", { taskId: decodeURIComponent(u.pathname.slice(10)) }));
      } else if (u.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": connected\n\n");
        const un = rt.events.subscribe((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
        const beat = setInterval(() => res.write(": beat\n\n"), 15000);
        req.on("close", () => { un(); clearInterval(beat); });
      } else json(404, { error: "not found" });
    } catch (e) {
      json(500, { error: String((e as Error).message ?? e) });
    }
  });
  for (let port = preferredPort; port < preferredPort + 10; port++) {
    const okPort = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (okPort) return { server, url: `http://127.0.0.1:${port}/?token=${secret}` };
  }
  throw new Error(`No free port for the live office between ${preferredPort} and ${preferredPort + 9}`);
}
