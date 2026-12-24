import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../src/paths.ts";
import { credentialSource } from "../src/models/providers/anthropic.ts";
import { openRuntime } from "./helpers.ts";

test("switching to Claude is refused without a key, and replay switching rewrites models.json", { skip: credentialSource() ? "a real key is present" : false }, async () => {
  const company = fs.mkdtempSync(path.join(os.tmpdir(), "company-"));
  fs.cpSync(path.join(REPO_ROOT, "company"), company, { recursive: true });
  const { rt } = await openRuntime({ BEAWERS_COMPANY: company });
  try {
    await assert.rejects(rt.handle("models.use", { provider: "claude" }), /No Anthropic API key found[\s\S]*security add-generic-password/);
    const r = (await rt.handle("models.use", { provider: "replay" })) as any;
    assert.deepEqual(r.classes.reasoning, ["replay"]);
    assert.equal(r.credential, null);
  } finally { await rt.close(); }
});
