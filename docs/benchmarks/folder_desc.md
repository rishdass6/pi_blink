# benchmarks/ — local performance comparison

[run.mjs](../../benchmarks/run.mjs) loads the [registered extension](../../pi_blink_browser/index.ts) in an isolated home. Run `npm.cmd run benchmark` from the project root. It checks types, warms Chromium, checks an approved click via an observed ref, then compares three sequential open/extract pairs with one batch. Each path must reproduce the same captions, headings, scores and sources from three synthetic pages.

The form comparison starts each path on a fresh three-field page. It compares a full observation plus individual actions with controls-only observation plus grouped entry. Both paths warm up first. Page setup and the separate completion check are excluded. Approvals are counted but automatic.

Extraction wall time includes answer checks. Tool time sums only sequential invocations, not overlapping batch steps. Result size counts serialized content characters, not tokens. An absent counter is unknown. The fixture has no model, external network or artificial latency; new-tab costs can outweigh parallelism.

The v0.1.3 dashboard run opens one local page combining a slotted link, a nested shadow link and table, a field whose value must not appear in any result, and delayed list items behind hidden/loading placeholders. It waits with a region-scoped `minItems: 2`, checks the exact slotted/nested answers, then runs a batch whose missing-region extract fails while independent reads still answer (`outcome: "partial"`). Its reported section gives measured wall/tool elapsed, tool calls, serialized result characters and approvals (zero for these reads/wait); token counts stay unknown because no model ran in this harness.

For a real comparison, use the same [blueprint task](../PROJECT_GOALS_AND_DESC.md) with Blink and another browser tool. Start signed in, record login separately, use the same model and prompt, and alternate the run order. Verify source coverage and answers before comparing median wall time, tool time, retries, turns, tokens and model response time. Keep unknown measurements separate and do not save page content or student records.
