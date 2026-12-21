/**
 * Purpose: Compare, on identical local data, sequential blink_open+blink_extract
 * against one batched extraction, plus individual versus grouped form entry,
 * plus a v0.1.3 dashboard check (nested shadow/slots, masked secret, minItems
 * wait, partial batch of independent reads).
 * Role: Load the real registered tools through Pi's DefaultResourceLoader, run a
 * warm-up and an approved-click self-check, verify exact expected answers for
 * both paths, then report counts and timings. No model is involved.
 * Flow: 1 disposable HOME, 2 local HTTP server, 3 loader + tools, 4 warm-up and
 * click check (uncounted), 5 timed runs verified before any timing is printed,
 * 6 summary JSON only. Cleanup always runs in finally; failure exits nonzero.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// 1. Disposable home: set HOME/USERPROFILE and prove os.homedir() sees it before
// any Pi or extension import (the profile lives under homedir()).
const tempHome = await mkdtemp(join(tmpdir(), "pi-blink-bench-home-"));
process.env.HOME = tempHome;
process.env.USERPROFILE = tempHome;
assert.equal(resolve(homedir()).toLowerCase(), resolve(tempHome).toLowerCase(), "homedir() is not the disposable home.");

const CAP_MS = 120_000;
const startedAt = performance.now();
const controller = new AbortController();
const capTimer = setTimeout(() => controller.abort(), CAP_MS);
let loader;
let server;

// 2. Synthetic local pages only: three grade tables plus one click page.
const PAGES = [
	{ path: "/algebra", caption: "Algebra grades", headings: ["Assessment", "Score"], rows: [["Quiz 1", "91"], ["Midterm", "88"], ["Final", "94"]] },
	{ path: "/biology", caption: "Biology grades", headings: ["Assessment", "Score"], rows: [["Lab 1", "97"], ["Midterm", "83"], ["Final", "89"]] },
	{ path: "/history", caption: "History grades", headings: ["Assessment", "Score"], rows: [["Essay", "86"], ["Midterm", "92"], ["Final", "90"]] },
];
const pageHtml = (page) =>
	`<!doctype html><title>${page.caption}</title><h1>${page.caption}</h1>` +
	`<table><caption>${page.caption}</caption><thead><tr>${page.headings.map((h) => `<th>${h}</th>`).join("")}</tr></thead>` +
	`<tbody>${page.rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const clickHtml =
	`<!doctype html><title>Click check</title><button id="go">Approve click</button><p id="out"></p>` +
	`<script>document.getElementById("go").onclick = () => { document.getElementById("out").textContent = "Clicked OK"; };</script>`;
const DASH_SECRET = "DashboardSecret19";
const dashboardHtml = `<!doctype html><title>Dashboard19</title><span id="code19">Ordinary label</span>
<portal-view><a slot="course" href="/course19">Slotted course</a><p>Unassigned19</p></portal-view>
<section aria-label="Results19"><h2>Results19</h2><a href="/hidden19" hidden>Hidden19</a><button type="button" aria-busy="true">Loading19</button><ul id="items19"></ul></section>
<script>
const portal = document.querySelector('portal-view').attachShadow({mode: 'open'});
portal.innerHTML = '<section aria-labelledby="h19"><h2 id="h19">Courses19</h2><slot name="course">Fallback19</slot><nested-view></nested-view><hidden-view hidden></hidden-view></section>';
portal.querySelector('hidden-view').attachShadow({mode: 'open'}).innerHTML = '<a href="/hidden19">Hidden19</a>';
const nested = portal.querySelector('nested-view').attachShadow({mode: 'open'});
nested.innerHTML = '<span id="code19">Passcode</span><input aria-labelledby="code19" value="${DASH_SECRET}"><button>Reveal19</button><p></p>';
setTimeout(() => {
	nested.querySelector('p').insertAdjacentHTML('afterend', '<a href="/nested19">Nested course</a><table><tr><th>Course</th><th>Grade</th></tr><tr><td>Science19</td><td>92</td></tr></table>');
	document.getElementById('items19').innerHTML = '<li><a href="/one19">One19</a></li><li><button type="button">Two19</button></li>';
}, 450);
</script>`;

async function run() {
	server = createServer((req, res) => {
		const page = PAGES.find((p) => req.url === p.path);
		let html = req.url === "/click" ? clickHtml : null;
		if (req.url === "/dashboard") html = dashboardHtml;
		if (page) html = pageHtml(page);
		if (req.url === "/form") {
			html = `${"<p>Appointment details and office information.</p>".repeat(40)}
			<label>First <input id="first"></label><label>Last <input id="last"></label>
			<label>Office <select id="office"><option>Choose</option><option>Salem</option></select></label>
			<p id="status">Incomplete</p><script>
			document.addEventListener('input', () => {
				const value = id => document.getElementById(id).value;
				const ready = value('first') === 'Alice' && value('last') === 'Jones' && value('office') === 'Salem';
				document.getElementById('status').textContent = ready ? 'Form complete' : 'Incomplete';
			});</script>`;
		}
		res.writeHead(html ? 200 : 404, { "content-type": "text/html" });
		res.end(html ?? "not found");
	});
	await new Promise((ready, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", ready);
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const urls = PAGES.map((p) => base + p.path);

	// 3. Real Pi loader: this extension only (noExtensions), from cwd. Tools are the
	// registered definitions; ctx approves actions so the click self-check can run.
	const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: join(tempHome, ".pi", "agent"),
		additionalExtensionPaths: [process.cwd()],
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	if (loaded.errors.length) throw new Error(`Extension load failed (${loaded.errors.length} error(s)).`);
	const tools = new Map();
	for (const ext of loaded.extensions) for (const [name, reg] of ext.tools) tools.set(name, reg.definition);
	for (const name of ["blink_open", "blink_observe", "blink_extract", "blink_act", "blink_batch", "blink_tabs"]) {
		assert.ok(tools.has(name), `Registered tool missing: ${name}`);
	}

	let approvals = 0;
	const ctx = { hasUI: true, ui: { confirm: async () => { approvals++; return true; } } };
	let callSeq = 0;

	// One tool call; metrics (state) only count timed runs, never warm-up/checks.
	async function call(name, params, state) {
		if (performance.now() - startedAt > CAP_MS) throw new Error("Benchmark runtime cap exceeded.");
		const result = await tools.get(name).execute(`bench-${++callSeq}`, params, controller.signal, undefined, ctx);
		if (state) {
			state.toolCalls++;
			assert.ok(Number.isFinite(result.details?.elapsedMs), "Missing tool duration.");
			state.browserToolElapsedMs += result.details.elapsedMs;
			state.resultChars += JSON.stringify(result?.content ?? []).length;
			if (typeof result?.details?.retries === "number") state.retries += result.details.retries;
			else state.retriesKnown = false;
		}
		if (result?.isError) throw new Error(`${name} returned an error.`);
		const text = result?.content?.find((c) => typeof c?.text === "string")?.text;
		assert.ok(text, `${name} returned no text content.`);
		return JSON.parse(text);
	}
	const newState = () => ({ toolCalls: 0, browserToolElapsedMs: 0, resultChars: 0, retries: 0, retriesKnown: true });

	// Compare both paths to the fixture, never to each other.
	function verify(data, page) {
		const table = data?.tables?.[0];
		const ok = data?.mode === "tables" && !data.truncated && data.source === base + page.path &&
			data.tables.length === 1 && table.caption === page.caption &&
			JSON.stringify(table.headings) === JSON.stringify(page.headings) &&
			JSON.stringify(table.rows) === JSON.stringify(page.rows);
		assert.ok(ok, "Extracted grade table mismatch.");
	}
	async function baselineRun(state) {
		for (const page of PAGES) {
			await call("blink_open", { url: base + page.path }, state);
			const result = await call("blink_extract", { mode: "tables" }, state);
			verify(result.data, page);
		}
	}
	async function batchedRun(state) {
		const result = await call("blink_batch", {
			steps: urls.map((url) => ({ op: "extract", url, mode: "tables" })),
		}, state);
		assert.ok(result.outcome === "completed" && result.steps.length === PAGES.length, "Batch incomplete.");
		// Default compact batch steps flatten the extract payload onto the step.
		result.steps.forEach((step, i) => verify(step.data ?? step, PAGES[i]));
	}

	// 4. Warm-up on the same data (launches Chromium, uncounted), then the
	// approved-click self-check through the public ref from blink_observe.
	await baselineRun(null);
	await batchedRun(null);
	await call("blink_open", { url: `${base}/click` }, null);
	const before = await call("blink_observe", {}, null);
	const ref = before.snapshot.match(/\[([^\]]+)\][^\n]*Approve click/)?.[1];
	assert.ok(ref, "Click self-check: no public ref for the button.");
	const acted = await call("blink_act", { action: "click", ref, expectText: "Clicked OK" }, null);
	assert.ok(approvals >= 1, "Click self-check: approval was not requested.");
	assert.equal(acted.outcome, "verified", "Click self-check: change not verified.");
	const after = await call("blink_observe", {}, null);
	assert.ok(after.snapshot.includes("Clicked OK"), "Click self-check: new text not observed.");

	// 5. Timed comparison. Both runs verify exact answers first; timings print
	// only after both pass. No speed assertion is made either way.
	const baseline = newState();
	let t0 = performance.now();
	await baselineRun(baseline);
	const baselineWallMs = performance.now() - t0;
	const batched = newState();
	t0 = performance.now();
	await batchedRun(batched);
	const batchedWallMs = performance.now() - t0;

	const summarize = (state, wallMs) => ({
		toolCalls: state.toolCalls,
		wallMs: Math.round(wallMs),
		// Sum of per-call details.elapsedMs; sequential calls never overlap.
		browserToolElapsedMs: Math.round(state.browserToolElapsedMs),
		retries: state.retriesKnown ? state.retries : "unknown",
		resultChars: state.resultChars,
	});
	// Compare the same three controls from a fresh form. Setup and independent answer checks are uncounted.
	async function formRun(grouped) {
		await call("blink_open", { url: `${base}/form` });
		const state = newState();
		const start = performance.now();
		const prior = approvals;
		const view = await call("blink_observe", { controlsOnly: grouped }, state);
		const fields = ["Alice", "Jones", "Salem"].map((value, i) => {
			const label = ["textbox First", "textbox Last", "combobox Office"][i];
			const line = view.snapshot.split("\n").find(row => row.includes(label));
			const ref = line?.match(/^\[(e\d+)\]/)?.[1];
			assert.ok(ref, `Missing ${label}`);
			return { ref, value, action: i === 2 ? "select" : "fill" };
		});
		if (grouped) {
			const result = await call("blink_act", { fields }, state);
			assert.equal(result.outcome, "grouped");
			assert.equal(result.results.length, fields.length);
		} else {
			for (const field of fields) assert.equal((await call("blink_act", field, state)).outcome, "performed");
		}
		const metrics = summarize(state, performance.now() - start);
		assert.equal(approvals - prior, grouped ? 1 : fields.length);
		assert.match((await call("blink_observe", {})).snapshot, /Form complete/);
		return { ...metrics, approvals: approvals - prior };
	}
	// v0.1.3 dashboard: nested shadow/slots, a masked field value, a dynamic
	// minItems wait, and a partial batch whose independent reads still answer.
	async function dashboardRun(state) {
		const start = performance.now();
		await call("blink_open", { url: `${base}/dashboard` }, state);
		// Baseline after the setup open: leaving the previous page may prompt once to discard its edits (as in formRun).
		const priorApprovals = approvals;
		const waited = await call("blink_act", { action: "wait", region: "Results19", minItems: 2 }, state);
		assert.equal(waited.outcome, "verified", waited.error);
		const seen = await call("blink_observe", {}, state);
		assert.match(seen.snapshot, /textbox Passcode/);
		assert.match(seen.snapshot, /link One19/);
		assert.match(seen.snapshot, /button Two19/);
		const text = await call("blink_extract", { mode: "text" }, state);
		assert.equal(text.outcome, "extracted", text.error);
		assert.equal(text.data.text.match(/Slotted course/g)?.length, 1);
		assert.match(text.data.text, /Nested course/);
		const links = await call("blink_extract", { mode: "links", section: "Courses19" }, state);
		assert.deepEqual(links.data?.links.map((link) => link.label), ["Slotted course", "Nested course"], links.error);
		const tables = await call("blink_extract", { mode: "tables", region: "Courses19" }, state);
		assert.deepEqual(tables.data?.tables[0]?.rows, [["Science19", "92"]], tables.error);
		const tabId = (await call("blink_tabs", { action: "list" }, state)).tabs.find((tab) => tab.active)?.tabId;
		assert.ok(tabId, "Dashboard tab not listed.");
		const batch = await call("blink_batch", {
			steps: [
				{ op: "extract", tabId, mode: "text", region: "Missing19" },
				{ op: "read", tabId },
				{ op: "extract", url: `${base}/biology`, mode: "tables" },
				{ op: "read", url: `${base}/dashboard` },
			],
		}, state);
		assert.equal(batch.outcome, "partial", batch.error);
		assert.deepEqual(batch.steps.map((step) => step.status), ["failed", "ok", "ok", "ok"]);
		assert.equal(batch.steps[0].attempts, 1);
		assert.match(batch.steps[1].snapshot, /Nested course/);
		verify(batch.steps[2].data ?? batch.steps[2], PAGES[1]);
		assert.match(batch.steps[3].snapshot, /Courses19/);
		for (const result of [seen, text, links, tables, batch]) {
			const serialized = JSON.stringify(result);
			assert.ok(!serialized.includes(DASH_SECRET), "Dashboard secret leaked into a tool result.");
			assert.ok(!/Fallback19|Unassigned19|Hidden19/.test(serialized), "Fallback, unassigned or hidden dashboard content leaked.");
		}
		assert.equal(approvals - priorApprovals, 0, "Dashboard reads/wait requested approval.");
		return state ? { ...summarize(state, performance.now() - start), approvals: approvals - priorApprovals } : { checks: "passed" };
	}
	await formRun(false);
	await formRun(true);
	const individualForm = await formRun(false);
	const groupedForm = await formRun(true);
	await dashboardRun(null);
	const dashboard = await dashboardRun(newState());
	console.log(JSON.stringify({
		benchmark: "sequential blink_open+blink_extract vs batched blink_extract (3 local grade tables)",
		warmup: "uncounted, all paths, exact answers verified",
		clickSelfCheck: { approved: true, verified: true },
		individualForm, groupedForm, dashboard,
		baselineSequential: summarize(baseline, baselineWallMs),
		batchedExtract: summarize(batched, batchedWallMs),
		model: { roundTrips: "unknown", inferenceMs: "unknown", inputTokens: "unknown", outputTokens: "unknown" },
		notes: "resultChars is serialized tool-content characters, not tokens. No model ran in this harness, so token counts are unknown, not estimated from characters. Retries unknown where a tool reports none. No speed assertion.",
	}, null, 2));
}

try {
	await run();
} catch (error) {
	console.error(JSON.stringify({ error: error instanceof Error ? error.message : "Benchmark failed." }));
	process.exitCode = 1;
} finally {
	// 6. Cleanup: stop the managed browser, close the local server, delete home.
	clearTimeout(capTimer);
	try {
		for (const ext of loader?.getExtensions().extensions ?? []) {
			for (const handler of ext.handlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, {});
		}
	} catch { /* best-effort shutdown; the original result stands */ }
	try { server.closeAllConnections?.(); server.close(); } catch { /* already closed */ }
	await rm(tempHome, { recursive: true, force: true, maxRetries: 4 });
}
