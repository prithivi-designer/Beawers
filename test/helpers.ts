import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO_ROOT, resolvePaths } from "../src/paths.ts";
import { Runtime } from "../src/runtime.ts";

export function tempEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "beawers-test-"));
  // Tests run on a copy of company/ routed to the given provider (replay unless a test asks otherwise).
  const company = path.join(home, "company");
  fs.cpSync(path.join(REPO_ROOT, "company"), company, { recursive: true });
  if (extra.OLD_TEMPLATE) fs.copyFileSync(path.join(REPO_ROOT, "test", "fixtures", "new-site-0-4.ts"), path.join(company, "workflows", "new-site-0-4.ts"));
  const models = JSON.parse(fs.readFileSync(path.join(company, "models.json"), "utf8"));
  for (const k of Object.keys(models.classes)) models.classes[k] = [extra.PROVIDER ?? "replay"];
  fs.writeFileSync(path.join(company, "models.json"), JSON.stringify(models));
  if (extra.LIMIT_RESEARCH) {
    const sch = JSON.parse(fs.readFileSync(path.join(company, "scheduler.json"), "utf8"));
    sch.limits["llm-research"] = Number(extra.LIMIT_RESEARCH);
    fs.writeFileSync(path.join(company, "scheduler.json"), JSON.stringify(sch));
  }
  return { ...process.env, BEAWERS_HOME: home, BEAWERS_COMPANY: company, BEAWERS_PROJECTS: path.join(home, "projects"), BEAWERS_REPLAY_DELAY_MS: "250", BEAWERS_BACKOFF_SCALE: "0", BEAWERS_REPLAY_FAIL_REVIEWS: "", BEAWERS_REPLAY_BROKEN_PAGES: "", ...extra };
}

export async function openRuntime(extra: Record<string, string> = {}) {
  const env = tempEnv(extra);
  // The replay provider reads its knobs from process.env.
  process.env.BEAWERS_REPLAY_DELAY_MS = env.BEAWERS_REPLAY_DELAY_MS!;
  process.env.BEAWERS_REPLAY_FAIL_REVIEWS = env.BEAWERS_REPLAY_FAIL_REVIEWS ?? "";
  process.env.BEAWERS_REPLAY_BROKEN_PAGES = env.BEAWERS_REPLAY_BROKEN_PAGES ?? "";
  process.env.BEAWERS_BACKOFF_SCALE = env.BEAWERS_BACKOFF_SCALE!;
  const rt = await Runtime.open(resolvePaths(env));
  rt.start();
  return { rt, env };
}

export async function until<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 20000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting; last value: ${JSON.stringify(v).slice(0, 800)}`);
    await sleep(100);
  }
}

export const status = (rt: Runtime, runId: string) => rt.handle("workflow.status", { runId }) as Promise<any>;
