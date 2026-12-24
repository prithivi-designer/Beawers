#!/usr/bin/env node
// Demo helper: the fake worker with a pause between steps, so the live office shows people at work.
process.env.BEAWERS_FAKE_STEP_MS ??= "2500";
await import("./fake-claude.ts");
