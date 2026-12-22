/**
 * Purpose: Run one blink_batch: independent reads, extracts and same-origin fetches together, acts as ordered barriers.
 * Role: batchRequest.ts validates the input. browser.ts supplies the tab reads, extracts and actions.
 * Flow: Preflight, combine caller cancellation with the deadline, run groups in order.
 * Inside a group every queued step runs: one step's failure never skips its group-mates
 * (only cancellation or the deadline stops scheduling), a failed step is never replayed,
 * and the batch stops before later steps at the first failed group, approval gate or abort.
 * Parallelism, the default deadline and the snapshot cap come from ../config.ts, captured
 * once per run: configured concurrency (1-3), batchTimeoutMs unless timeoutMs is explicit,
 * and outputLimit capped at 8000.
 * Scheduling always builds the full result; a compact reply (the blink_batch default,
 * bypassed only by explicit compact:false in ../tools/tools.ts) is re-packaged by
 * compactBatchResult below within one shared budget (the larger of outputLimit
 * and the largest successful extraction cap), using caller-supplied fetch
 * offsets and internal item cursors to recompute nextOffset.
 * Extracts join the bounded read groups, run once with no retry, and return their data.
 * Fetches do the same on an existing managed tab: one bounded GET per hop outside any nested
 * browser queue, never replayed, returned compactly under the step's fetch field. Default
 * cookie-transport fetches on one tab may overlap up to the concurrency cap; reads, extracts
 * and browser-transport fetches stay serialized per tab. In strict
 * mode a fetch step stops approval-required before dispatch (blink_fetch standalone prompts
 * per hop); balanced/full dispatch without prompts.
 */
import { resolveBatchTimeoutMs, resolveConcurrency, resolveOutputLimit } from "../config.js";
import type { BatchActStep, BatchExtractStep, BatchFetchStep, BatchReadStep, BatchStep } from "./batchRequest.js";
import { parseBatchRequest } from "./batchRequest.js";
import type { UrlValidator } from "./batchRequest.js";
import { ITEM_OFFSET } from "../types.js";
import type { ExtractData, ExtractRequest, FetchHop, FetchTable, FrameInfo } from "../types.js";

export { DEFAULT_BATCH_TIMEOUT_MS, MAX_BATCH_STEPS, MAX_BATCH_TIMEOUT_MS, parseBatchRequest } from "./batchRequest.js";
export type { BatchActStep, BatchExtractStep, BatchFetchStep, BatchReadStep, BatchRequest, BatchStep, ParseBatchResult, UrlValidator } from "./batchRequest.js";

// Browser callbacks inside one outer browser job: a URL read navigates a new tab once and
// observes it, a tab read observes only that tab, an extract does the same one read of
// extraction data, act runs one non-gated action. All honor the signal.
export type BatchReadCall = { kind: "url"; url: string } | { kind: "tab"; tabId: string };
export type BatchReadOutcome =
	| { outcome: "observed"; tabId: string; origin?: string; snapshot: string; refs: number; truncated: boolean; attempts?: number; retries?: number; frames?: FrameInfo[]; redacted?: number }
	| { error: string; tabId?: string; origin?: string; attempts?: number; retries?: number };
export type BatchExtractCall =
	| { kind: "url"; url: string; request: ExtractRequest }
	| { kind: "tab"; tabId: string; request: ExtractRequest };
export type BatchExtractOutcome =
	| { outcome: "extracted"; tabId: string; origin?: string; data: ExtractData; frames?: FrameInfo[] }
	| { error: string; tabId?: string; origin?: string };
// Compact standalone-fetch view carried on a fetch step (origin/status stay step-level where useful).
// partialRecord is true only when a lone returned record/row was shortened from inside:
// such a view never carries an advancing nextOffset past that incomplete record.
export type BatchFetchView = {
	status: number; format: "json" | "html" | "text"; effectiveUrl: string; chain: FetchHop[];
	data?: unknown; text?: string; tables?: FetchTable[]; next?: string; nextOffset?: number;
	truncated: boolean; partial: boolean; partialRecord?: boolean; redacted?: number;
};
// The one compact fetch shape shared by batch steps (`fetchStatus`) and fetch collections
// (`status`): default booleans and a restating single-hop chain omitted, tables without a
// false mergedCells flag. Built by compactFetchView below.
export type CompactFetchView<K extends "status" | "fetchStatus" = "fetchStatus"> =
	Omit<BatchFetchView, "status" | "chain" | "tables" | "truncated" | "partial" | "partialRecord"> & {
		[P in K]: number;
	} & {
		chain?: FetchHop[];
		truncated?: true;
		partial?: true;
		partialRecord?: true;
		tables?: Array<Omit<FetchTable, "mergedCells"> & { mergedCells?: true }>;
	};
export type BatchFetchOutcome =
	| { outcome: "fetched"; tabId: string; origin?: string; fetch: BatchFetchView }
	| { error: string; tabId?: string; origin?: string; effectiveUrl?: string; status?: number; chain?: FetchHop[] };
export type BatchActOutcome =
	| { outcome: "performed" | "verified"; tabId?: string; origin?: string; selection?: string; rows?: number }
	| { error: string; tabId?: string; origin?: string };
export type BatchCallbacks = {
	read: (call: BatchReadCall, signal: AbortSignal) => Promise<BatchReadOutcome>;
	extract?: (call: BatchExtractCall, signal: AbortSignal) => Promise<BatchExtractOutcome>;
	fetch?: (call: { tabId: string; request: BatchFetchStep["request"] }, signal: AbortSignal) => Promise<BatchFetchOutcome>;
	// Captured once per batch by the browser layer: strict mode stops fetch steps approval-required.
	fetchNeedsApproval?: boolean;
	act: (call: { tabId: string; request: BatchActStep["request"] }, signal: AbortSignal) => Promise<BatchActOutcome>;
	validateUrl: UrlValidator;
};
export type BatchStepResult = {
	index: number; op: "read" | "extract" | "fetch" | "act"; status: "ok" | "failed" | "skipped" | "approval-required"; tabId?: string; origin?: string;
	snapshot?: string; refs?: number; truncated?: boolean; data?: ExtractData; outcome?: "performed" | "verified"; selection?: string; cause?: string;
	frames?: FrameInfo[]; redacted?: number; rows?: number; fetch?: BatchFetchView; effectiveUrl?: string; fetchStatus?: number; chain?: FetchHop[];
	retrySafe: boolean; nextAction?: string; attempts: number; retries: number;
};
// completed = every step ok; cancelled = deadline or caller stopped scheduling.
export type BatchResult =
	| { outcome: "completed" | "partial" | "failed" | "cancelled"; steps: BatchStepResult[] }
	| { error: string; index?: number; steps: [] };

// Hard ceilings: configured values can only narrow these.
const MAX_WORKERS = 3;
const SNAPSHOT_LIMIT = 8_000;
const APPROVAL_ACTIONS = new Set(["click", "fill", "select", "press"]);
const URL_NEXT = "List managed tabs with blink_tabs and observe any tab already opened for this step; do not resubmit this URL blindly.";
const AUTH_NEXT = "Run /blink auth to sign in manually first, then observe the tab before any retry.";

function safeCause(text: string | undefined, fallback: string): string {
	const clean = text?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 300);
	return clean || fallback;
}
function safeOrigin(value: string | undefined): string | undefined {
	if (!value) return;
	const url = URL.parse(value);
	return url && !url.username && !url.password && (url.protocol === "http:" || url.protocol === "https:") ? url.origin : undefined;
}
function readCounts(out: BatchReadOutcome | undefined): { attempts: number; retries: number } {
	const attempts = Math.min(2, Math.max(1, out?.attempts ?? 1));
	return { attempts, retries: Math.min(attempts - 1, Math.max(0, out?.retries ?? attempts - 1)) };
}
function readFailure(step: BatchReadStep, cause: string, aborted: boolean): { retrySafe: boolean; nextAction: string } {
	if (aborted) return { retrySafe: false, nextAction: "url" in step ? URL_NEXT : "Observe the tab again only if still needed; do not resubmit blindly after cancellation." };
	if (cause.includes("/blink auth")) return { retrySafe: false, nextAction: "url" in step ? `${AUTH_NEXT} ${URL_NEXT}` : AUTH_NEXT };
	if ("url" in step) return { retrySafe: false, nextAction: URL_NEXT };
	return { retrySafe: true, nextAction: "Resubmit this tab read in a new blink_batch only if it is still needed." };
}
// Extraction is never retried or replayed: advice points at the tab this step may have opened.
function extractNext(step: BatchExtractStep, cause: string): string {
	if (cause.includes("/blink auth")) return "url" in step ? `${AUTH_NEXT} ${URL_NEXT}` : AUTH_NEXT;
	if ("url" in step) return URL_NEXT;
	return "Observe the tab before deciding whether to extract again; do not resubmit this extraction blindly.";
}
// Fetch URLs reach results already sanitized by the fetch layer; recheck shape here so a
// malformed callback outcome can never smuggle credentials or a fragment into a step.
function safeFetchUrl(value: string | undefined): string | undefined {
	if (!value) return;
	const url = URL.parse(value);
	return url && !url.username && !url.password && !url.hash && (url.protocol === "http:" || url.protocol === "https:") ? value : undefined;
}
function safeChain(chain: FetchHop[] | undefined): FetchHop[] | undefined {
	if (!chain) return;
	const clean = chain.flatMap(hop => {
		const url = safeFetchUrl(hop.url);
		if (!url || !Number.isInteger(hop.status)) return [];
		const location = safeFetchUrl(hop.location);
		return [{ url, status: hop.status, ...(location ? { location } : {}) }];
	});
	return clean.length ? clean : undefined;
}
function serializedLength(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}
function cloneJson<T>(value: T): T {
	if (!value || typeof value !== "object") return value;
	try {
		return JSON.parse(JSON.stringify(value)) as T;
	} catch {
		return value;
	}
}
// Shrink a cloned JSON value in place: halve the longest string, else drop the last key
// of the largest object. Used for a lone oversized record, which keeps its place (shrunk
// inside) instead of dropping to a zero-progress cursor for the same record.
function shrinkJsonValue(root: unknown): boolean {
	let longest: { parent: Record<string, unknown> | unknown[]; key: string | number; length: number } | undefined;
	let largest: Record<string, unknown> | undefined;
	const stack: unknown[] = [root];
	while (stack.length) {
		const node = stack.pop();
		if (Array.isArray(node)) {
			node.forEach((item, index) => {
				if (typeof item === "string" && (!longest || item.length > longest.length)) longest = { parent: node, key: index, length: item.length };
				stack.push(item);
			});
		} else if (node && typeof node === "object") {
			const record = node as Record<string, unknown>;
			if (!largest || Object.keys(record).length > Object.keys(largest).length) largest = record;
			for (const [key, entry] of Object.entries(record)) {
				if (typeof entry === "string" && (!longest || entry.length > longest.length)) longest = { parent: record, key, length: entry.length };
				stack.push(entry);
			}
		}
	}
	if (longest && longest.length > 1) {
		const target = longest as { parent: Record<string, unknown> | unknown[]; key: string | number; length: number };
		const current = target.parent[target.key as never] as string;
		(target.parent as Record<string, unknown>)[target.key as string] = current.slice(0, Math.max(1, Math.floor(current.length / 2)));
		return true;
	}
	if (largest) {
		const keys = Object.keys(largest);
		if (keys.length) {
			delete largest[keys[keys.length - 1]];
			return true;
		}
	}
	return false;
}
function totalTableRows(tables: { rows: unknown[] }[] | undefined): number {
	// A table shrunk past its rows may lose the key entirely; count it as zero, never throw.
	return tables?.reduce((sum, table) => sum + (table.rows?.length ?? 0), 0) ?? 0;
}
// Keep the first `keep` rows of the concatenated table stream, in source order, so a
// trimmed prefix plus its nextOffset covers every row exactly once with no gaps.
function prefixTables<T extends { rows: unknown[] }>(tables: T[], keep: number): T[] {
	const out: T[] = [];
	let room = keep;
	for (const table of tables) {
		if (room <= 0) break;
		const rows = table.rows.slice(0, room);
		if (rows.length) out.push({ ...table, rows } as T);
		room -= rows.length;
	}
	return out;
}
// Bound a fetched view to this batch's captured output limit (costs a short serialize; the
// standalone builder already fitted it, this only guards a mid-batch limit change). Array
// and table fitting keeps a contiguous prefix and recomputes nextOffset from the request
// offset plus the records actually kept; a lone oversized record/row shrinks inside itself
// instead, is marked partialRecord, and loses any advancing nextOffset (refetch the same
// offset narrower), and any step that makes no progress stops the loop. Exported for
// ../browser/collect.ts, which fits each collection item to the room left in its shared
// budget with this same fitter instead of discarding fetched items.
// Progress measured without the truncation flags/cursor: the first cut adds those bytes,
// so counting them would make a real payload shrink look like a stall.
function fitPayloadLength(view: BatchFetchView): number {
	const { truncated: _truncated, partial: _partial, partialRecord: _partialRecord, nextOffset: _nextOffset, ...rest } = view;
	return serializedLength(rest);
}
export function fitFetchView(view: BatchFetchView, limit: number, offset = 0): BatchFetchView {
	let next = view;
	if (view.partialRecord && view.nextOffset !== undefined) {
		next = { ...view };
		delete next.nextOffset;
	}
	let size = serializedLength(next);
	let payload = fitPayloadLength(next);
	for (let guard = 0; guard < 200 && size > limit; guard++) {
		let cand: BatchFetchView | undefined;
		const tablesTotal = totalTableRows(next.tables);
		if (next.text && next.text.length > 1) {
			cand = { ...next, text: next.text.slice(0, Math.max(1, Math.floor(next.text.length / 2))), truncated: true, partial: true };
		} else if (next.tables && tablesTotal > 1) {
			const keep = Math.max(1, Math.floor(tablesTotal / 2));
			cand = { ...next, tables: prefixTables(next.tables, keep), truncated: true, partial: true, nextOffset: offset + keep };
		} else if (Array.isArray(next.data) && next.data.length > 1) {
			const keep = Math.max(1, Math.floor(next.data.length / 2));
			cand = { ...next, data: next.data.slice(0, keep), truncated: true, partial: true, nextOffset: offset + keep };
		} else if (Array.isArray(next.data) && next.data.length === 1) {
			const record = cloneJson(next.data[0]);
			if (typeof record === "string" && record.length > 1) cand = { ...next, data: [record.slice(0, Math.max(1, Math.floor(record.length / 2)))], truncated: true, partial: true, partialRecord: true };
			else if (shrinkJsonValue(record)) cand = { ...next, data: [record], truncated: true, partial: true, partialRecord: true };
			else { cand = { ...next, data: [], truncated: true, partial: true }; delete cand.nextOffset; }
		} else if (next.tables && tablesTotal === 1) {
			const table = next.tables.find(entry => entry.rows?.length);
			const row = table?.rows[0] ?? "";
			if (table && row.length > 1) {
				cand = { ...next, tables: next.tables.map(entry => entry === table ? { ...entry, rows: [row.slice(0, Math.max(1, Math.floor(row.length / 2)))] } : entry), truncated: true, partial: true, partialRecord: true };
			} else if (table) {
				cand = { ...next, tables: next.tables.map(entry => entry === table ? { ...entry, rows: [] } : entry), truncated: true, partial: true };
				delete cand.nextOffset;
			}
		} else if (next.data !== undefined) {
			if (typeof next.data === "string" && next.data.length > 1) {
				cand = { ...next, data: next.data.slice(0, Math.max(1, Math.floor(next.data.length / 2))), truncated: true, partial: true };
			} else {
				const data = cloneJson(next.data);
				cand = shrinkJsonValue(data) ? { ...next, data, truncated: true, partial: true } : { ...next, data: undefined, truncated: true, partial: true };
			}
		} else if (next.text) {
			cand = { ...next, text: "", truncated: true, partial: true };
		} else if (next.tables && next.tables.length > 1) {
			cand = { ...next, tables: next.tables.slice(0, -1), truncated: true, partial: true };
			delete cand.nextOffset;
		} else if (next.tables?.length === 1) {
			const table = cloneJson(next.tables[0]);
			// The generic shrink may drop the rows/headings keys; restore the table shape.
			if (shrinkJsonValue(table)) cand = { ...next, tables: [{ ...table, headings: Array.isArray(table.headings) ? table.headings : [], rows: Array.isArray(table.rows) ? table.rows : [] }], truncated: true, partial: true };
		}
		if (!cand) break;
		// An internally shortened record is incomplete: never retain an offset past it.
		if (cand.partialRecord) delete cand.nextOffset;
		const candPayload = fitPayloadLength(cand);
		if (candPayload >= payload) break;
		next = cand;
		size = serializedLength(cand);
		payload = candPayload;
	}
	return next;
}
// Fetch is dispatched at most once per hop and never replayed by the batch.
function fetchNext(cause: string, aborted: boolean): string {
	if (aborted) return "This fetch was not replayed. Observe the tab before deciding whether to fetch again; do not resubmit blindly after cancellation.";
	if (cause.includes("/blink auth")) return AUTH_NEXT;
	if (cause.includes("did not approve")) return "Switch to this tab with blink_tabs, then call blink_fetch separately with the same url and parameters if still needed.";
	return "Observe the tab before deciding whether to fetch again. This fetch step was not retried or replayed.";
}
function actFailure(step: BatchActStep, cause: string, aborted: boolean): { retrySafe: boolean; nextAction: string } {
	if (aborted) return { retrySafe: false, nextAction: "Observe the tab before deciding whether to retry; do not resubmit this action blindly after cancellation." };
	if (cause.includes("/blink auth")) return { retrySafe: false, nextAction: AUTH_NEXT };
	if (step.request.action === "wait") return { retrySafe: true, nextAction: "Observe the tab, then resubmit the wait only if it is still needed." };
	return { retrySafe: false, nextAction: "Observe the tab before deciding whether to retry. This action was not retried." };
}
// Advice for a step that never ran, matched to what replaying it would do.
function skippedAdvice(step: BatchStep): string {
	if (step.op === "act") return step.request.action === "wait" ? "Observe the tab, then resubmit the wait only if it is still needed." : "Resubmit the remaining steps only if their tab and refs are still valid; observe again if a step reports stale. Do not resubmit blindly.";
	if (step.op === "fetch") return "Observe the tab before deciding whether to fetch; do not resubmit this fetch blindly.";
	if (step.op === "extract") return "url" in step ? URL_NEXT : "Observe the tab before deciding whether to extract; do not resubmit this extraction blindly.";
	return "url" in step ? URL_NEXT : "Resubmit this tab read in a new blink_batch only if it is still needed.";
}
function skippedResult(index: number, step: BatchStep, cause: string, nextAction: string = skippedAdvice(step)): BatchStepResult {
	const result: BatchStepResult = { index, op: step.op, status: "skipped", cause, retrySafe: false, nextAction, attempts: 0, retries: 0 };
	if ("tabId" in step) result.tabId = step.tabId;
	return result;
}

// Run one read; a thrown message may carry page data, so it never reaches the result.
async function executeRead(index: number, step: BatchReadStep, read: BatchCallbacks["read"], signal: AbortSignal, abortCause: () => string, outputLimit: number): Promise<BatchStepResult> {
	const fail = (out: BatchReadOutcome | undefined): BatchStepResult => {
		let cause = safeCause(out && "error" in out ? out.error : undefined, "Read failed. Observe again.");
		if (signal.aborted) cause = abortCause();
		const advice = readFailure(step, cause, signal.aborted);
		const result: BatchStepResult = { index, op: "read", status: "failed", cause, retrySafe: advice.retrySafe, nextAction: advice.nextAction, ...readCounts(out) };
		const tabId = out?.tabId ?? ("tabId" in step ? step.tabId : undefined);
		if (tabId) result.tabId = tabId;
		const origin = safeOrigin(out?.origin);
		if (origin) result.origin = origin;
		return result;
	};
	let out: BatchReadOutcome | undefined;
	try {
		out = await read("url" in step ? { kind: "url", url: step.url } : { kind: "tab", tabId: step.tabId }, signal);
	} catch {
		return fail(undefined);
	}
	if (out && "outcome" in out) {
		const snapshot = out.snapshot.slice(0, Math.min(SNAPSHOT_LIMIT, outputLimit));
		const result: BatchStepResult = {
			index, op: "read", status: "ok", tabId: out.tabId, snapshot, refs: out.refs,
			truncated: out.truncated || snapshot.length < out.snapshot.length, retrySafe: !("url" in step), ...readCounts(out),
		};
		if (out.frames) result.frames = out.frames;
		if (out.redacted) result.redacted = out.redacted;
		const origin = safeOrigin(out.origin);
		if (origin) result.origin = origin;
		return result;
	}
	return fail(out);
}

// Run one extract once; a thrown message may carry page data, so it never reaches the result.
async function executeExtract(index: number, step: BatchExtractStep, extract: BatchCallbacks["extract"], signal: AbortSignal, abortCause: () => string): Promise<BatchStepResult> {
	const fail = (out: BatchExtractOutcome | undefined): BatchStepResult => {
		let cause = safeCause(out && "error" in out ? out.error : undefined, "Extraction failed. Observe again.");
		if (signal.aborted) cause = abortCause();
		const result: BatchStepResult = { index, op: "extract", status: "failed", cause, retrySafe: false, nextAction: extractNext(step, cause), attempts: 1, retries: 0 };
		const tabId = out?.tabId ?? ("tabId" in step ? step.tabId : undefined);
		if (tabId) result.tabId = tabId;
		const origin = safeOrigin(out?.origin);
		if (origin) result.origin = origin;
		return result;
	};
	if (!extract || signal.aborted) return fail(undefined);
	let out: BatchExtractOutcome | undefined;
	try {
		out = await extract("url" in step ? { kind: "url", url: step.url, request: { ...step.request } } : { kind: "tab", tabId: step.tabId, request: { ...step.request } }, signal);
	} catch {
		return fail(undefined);
	}
	if (out && "outcome" in out) {
		const result: BatchStepResult = { index, op: "extract", status: "ok", tabId: out.tabId, data: out.data, retrySafe: false, attempts: 1, retries: 0 };
		if (out.frames) result.frames = out.frames;
		const origin = safeOrigin(out.origin);
		if (origin) result.origin = origin;
		return result;
	}
	return fail(out);
}

// Run one fetch once on its existing tab; a thrown message may carry page data, so it never reaches the result.
// Strict mode stops here, before dispatch: blink_fetch standalone owns the per-hop prompts.
async function executeFetch(index: number, step: BatchFetchStep, fetch: BatchCallbacks["fetch"], needsApproval: boolean, signal: AbortSignal, abortCause: () => string, outputLimit: number): Promise<BatchStepResult> {
	if (needsApproval && !signal.aborted) {
		return {
			index, op: "fetch", status: "approval-required", tabId: step.tabId, retrySafe: false, attempts: 0, retries: 0,
			cause: "Fetch steps require approval in strict permission mode, so this fetch was not dispatched in this batch.",
			nextAction: "Switch to this tab with blink_tabs, then call blink_fetch separately with the same url and parameters if still needed; blink_fetch prompts before the first hop and each known redirect hop in strict mode.",
		};
	}
	const fail = (out: BatchFetchOutcome | undefined): BatchStepResult => {
		let cause = safeCause(out && "error" in out ? out.error : undefined, "Fetch failed. Observe again.");
		if (signal.aborted) cause = abortCause();
		const result: BatchStepResult = { index, op: "fetch", status: "failed", cause, retrySafe: false, nextAction: fetchNext(cause, signal.aborted), attempts: 1, retries: 0 };
		const tabId = out?.tabId ?? step.tabId;
		if (tabId) result.tabId = tabId;
		const origin = safeOrigin(out?.origin);
		if (origin) result.origin = origin;
		if (out && "error" in out) {
			const effectiveUrl = safeFetchUrl(out.effectiveUrl);
			if (effectiveUrl) result.effectiveUrl = effectiveUrl;
			if (typeof out.status === "number") result.fetchStatus = out.status;
			const chain = safeChain(out.chain);
			if (chain) result.chain = chain;
		}
		return result;
	};
	if (!fetch || signal.aborted) return fail(undefined);
	let out: BatchFetchOutcome | undefined;
	try {
		const request = { ...step.request, ...(step.request.columns ? { columns: [...step.request.columns] } : {}) };
		out = await fetch({ tabId: step.tabId, request }, signal);
	} catch {
		return fail(undefined);
	}
	if (out && "outcome" in out) {
		const view = fitFetchView({ ...out.fetch, chain: safeChain(out.fetch.chain) ?? [], effectiveUrl: safeFetchUrl(out.fetch.effectiveUrl) ?? "" }, outputLimit, step.request.offset ?? 0);
		const result: BatchStepResult = { index, op: "fetch", status: "ok", tabId: out.tabId, fetch: view, retrySafe: false, attempts: 1, retries: 0 };
		const origin = safeOrigin(out.origin);
		if (origin) result.origin = origin;
		return result;
	}
	return fail(out);
}

// Schedule one group under the concurrency cap. Steps on the same tab normally serialize:
// a slower first snapshot must never overwrite a later one's refs, and extracts/browser-
// transport fetches keep the page and the shared browser context to themselves. The one
// exception is default cookie-transport fetches on the same tab: they touch no page state
// and only read the context's cookies per hop, so several may be in flight at once on that
// tab (still capped globally, still never beside a read/extract/browser fetch on that tab).
async function executeReadGroup(
	group: { index: number; step: BatchReadStep | BatchExtractStep | BatchFetchStep }[],
	read: BatchCallbacks["read"],
	extract: BatchCallbacks["extract"],
	fetch: BatchCallbacks["fetch"],
	fetchNeedsApproval: boolean,
	signal: AbortSignal,
	abortCause: () => string,
	concurrency: number,
	outputLimit: number,
): Promise<BatchStepResult[]> {
	const limit = Math.min(MAX_WORKERS, concurrency);
	const results: BatchStepResult[] = [];
	const keyOf = (slot: number): string => {
		const { index, step } = group[slot];
		return "tabId" in step ? step.tabId : `url-${index}`;
	};
	// Only default cookie-transport fetches may share a tab in flight; everything else is exclusive.
	const shareable = (slot: number): boolean => {
		const { step } = group[slot];
		return step.op === "fetch" && step.request.transport !== "browser";
	};
	const running = new Map<number, Promise<void>>();
	const canStart = (slot: number): boolean => {
		const key = keyOf(slot);
		for (const other of running.keys()) {
			if (keyOf(other) !== key) continue;
			if (!(shareable(slot) && shareable(other))) return false;
		}
		return true;
	};
	async function runSlot(slot: number): Promise<void> {
		const { index, step } = group[slot];
		try {
			results[slot] = step.op === "fetch"
				? await executeFetch(index, step, fetch, fetchNeedsApproval, signal, abortCause, outputLimit)
				: step.op === "extract"
					? await executeExtract(index, step, extract, signal, abortCause)
					: await executeRead(index, step, read, signal, abortCause, outputLimit);
		} catch {
			// executeRead/Extract/Fetch already turn callback failures into results; this only
			// guards a malformed outcome so one step can never skip the rest of the group.
			const cause = signal.aborted ? abortCause() : step.op === "fetch" ? "Fetch failed. Observe again." : step.op === "extract" ? "Extraction failed. Observe again." : "Read failed. Observe again.";
			const advice = step.op === "fetch" ? { retrySafe: false, nextAction: fetchNext(cause, signal.aborted) } : step.op === "extract" ? { retrySafe: false, nextAction: extractNext(step, cause) } : readFailure(step, cause, signal.aborted);
			const failedStep: BatchStepResult = { index, op: step.op, status: "failed", cause, retrySafe: advice.retrySafe, nextAction: advice.nextAction, attempts: 1, retries: 0 };
			if ("tabId" in step) failedStep.tabId = step.tabId;
			results[slot] = failedStep;
		}
	}
	const pending = new Set(group.keys());
	while (pending.size || running.size) {
		if (!signal.aborted) {
			for (const slot of [...pending]) {
				if (running.size >= limit) break;
				if (!canStart(slot)) continue;
				pending.delete(slot);
				running.set(slot, runSlot(slot).finally(() => running.delete(slot)));
			}
		}
		if (!pending.size && !running.size) break;
		if (!running.size) break;
		// Wait for any in-flight step to settle, then rescan from the first pending slot.
		await Promise.race(running.values());
	}
	return group.map(({ index, step }, slot) => results[slot] ?? skippedResult(index, step, abortCause()));
}

async function executeAct(index: number, step: BatchActStep, act: BatchCallbacks["act"], signal: AbortSignal, abortCause: () => string): Promise<BatchStepResult> {
	if (signal.aborted) return skippedResult(index, step, abortCause());
	const fail = (out: BatchActOutcome | undefined): BatchStepResult => {
		let cause = safeCause(out && "error" in out ? out.error : undefined, "Action failed. Observe the tab before deciding whether to retry.");
		if (signal.aborted) cause = abortCause();
		const advice = actFailure(step, cause, signal.aborted);
		const result: BatchStepResult = { index, op: "act", status: "failed", tabId: step.tabId, cause, retrySafe: advice.retrySafe, nextAction: advice.nextAction, attempts: 1, retries: 0 };
		const origin = safeOrigin(out?.origin);
		if (origin) result.origin = origin;
		return result;
	};
	let out: BatchActOutcome | undefined;
	try {
		out = await act({ tabId: step.tabId, request: { ...step.request } }, signal);
	} catch {
		return fail(undefined);
	}
	if (out && "outcome" in out) {
		const result: BatchStepResult = { index, op: "act", status: "ok", tabId: step.tabId, outcome: out.outcome, retrySafe: step.request.action === "wait", attempts: 1, retries: 0 };
		if (out.selection) result.selection = out.selection;
		if (out.rows !== undefined) result.rows = out.rows;
		const origin = safeOrigin(out.origin);
		if (origin) result.origin = origin;
		return result;
	}
	return fail(out);
}

// Validate the whole batch before side effects, then run it inside one deadline.
export async function runBatch(input: unknown, callbacks: BatchCallbacks, signal?: AbortSignal): Promise<BatchResult> {
	// Preflight: nothing runs unless the whole batch validates.
	if (!callbacks?.read || !callbacks.act) return { error: "Batch browser callbacks are unavailable.", steps: [] };
	const parsed = parseBatchRequest(input, callbacks.validateUrl, resolveBatchTimeoutMs());
	if ("error" in parsed) return { ...parsed, steps: [] };
	const { steps, timeoutMs } = parsed.request;
	// Capture this run's configured limits once, so a mid-run /blink config change cannot
	// resize a batch that is already in flight.
	const concurrency = resolveConcurrency();
	const outputLimit = resolveOutputLimit();
	if (steps.some(step => step.op === "extract") && !callbacks.extract) return { error: "Batch browser callbacks are unavailable.", steps: [] };
	if (steps.some(step => step.op === "fetch") && !callbacks.fetch) return { error: "Batch browser callbacks are unavailable.", steps: [] };
	const fetchNeedsApproval = callbacks.fetchNeedsApproval === true;

	// Deadline: caller cancellation plus the total batch timeout, whichever comes first.
	const deadline = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => { if (!signal?.aborted) timedOut = true; deadline.abort(); }, timeoutMs);
	const combined: AbortSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	const abortCause = () => timedOut ? "Batch deadline exceeded before this step completed." : "Batch cancelled before this step completed.";

	const results: (BatchStepResult | undefined)[] = steps.map(() => undefined);
	let stopCause: string | undefined;
	let stopNext: string | undefined;
	try {
		// Ordered steps: consecutive reads and extracts pool together; each act is a barrier.
		let index = 0;
		while (index < steps.length) {
			if (combined.aborted) break;
			const step = steps[index];
			if (step.op === "read" || step.op === "extract" || step.op === "fetch") {
				const group: { index: number; step: BatchReadStep | BatchExtractStep | BatchFetchStep }[] = [];
				while (index < steps.length && (steps[index].op === "read" || steps[index].op === "extract" || steps[index].op === "fetch")) {
					group.push({ index, step: steps[index] as BatchReadStep | BatchExtractStep | BatchFetchStep });
					index++;
				}
				const done = await executeReadGroup(group, callbacks.read, callbacks.extract, callbacks.fetch, fetchNeedsApproval, combined, abortCause, concurrency, outputLimit);
				for (const result of done) results[result.index] = result;
				if (combined.aborted) break;
				const failed = done.find(result => result.status === "failed" || result.status === "approval-required");
				if (failed) {
					if (failed.status === "approval-required") {
						stopCause = `Skipped because step ${failed.index} needs approval via blink_fetch.`;
						stopNext = "Switch to the approval-required tab with blink_tabs and call blink_fetch separately there if still needed, then submit a new batch with only the remaining steps if still needed.";
					} else stopCause = `Skipped because step ${failed.index} failed.`;
					break;
				}
				continue;
			}
			if (APPROVAL_ACTIONS.has(step.request.action)) {
				// Stop before dispatch: blink_act owns approval, even with a UI present.
				results[index] = {
					index, op: "act", status: "approval-required", tabId: step.tabId, retrySafe: false, attempts: 0, retries: 0,
					cause: "This action requires approval, so it was not dispatched in this batch.",
					nextAction: "Switch to this tab with blink_tabs, then call blink_act separately with the same ref if it is still valid; observe again only if that ref is reported stale.",
				};
				stopCause = `Skipped because step ${index} needs approval via blink_act.`;
				stopNext = "Switch to the approval-required tab with blink_tabs and call blink_act separately with its ref if still valid (observe again only if stale), then submit a new batch with only the remaining steps if still needed.";
				break;
			}
			results[index] = await executeAct(index, step, callbacks.act, combined, abortCause);
			const failedAct = results[index]?.status === "failed";
			index++;
			if (combined.aborted) break;
			if (failedAct) {
				stopCause = `Skipped because step ${index - 1} failed.`;
				break;
			}
		}
		for (let pending = 0; pending < steps.length; pending++) {
			results[pending] ??= skippedResult(pending, steps[pending], stopCause ?? abortCause(), stopNext);
		}
	} finally {
		clearTimeout(timer);
	}
	const done = results as BatchStepResult[];
	let outcome: "completed" | "partial" | "failed" | "cancelled";
	if (done.every(result => result.status === "ok")) outcome = "completed";
	else if (combined.aborted) outcome = "cancelled";
	else if (done.some(result => result.status === "ok")) outcome = "partial";
	else outcome = "failed";
	return { outcome, steps: done };
}

// Compact packaging (the blink_batch default; explicit compact:false keeps the full reply
// in ../tools/tools.ts): same evidence, fewer model-visible bytes.
// Successful steps keep their payload, tab identity, refs/state and every non-default
// flag, but drop the step index (array order is the index), constant retry counters and
// default booleans, and flatten the extract/fetch payload onto the step (fetch status
// becomes fetchStatus). Omitted booleans therefore mean: truncated/partial/partialRecord/
// mergedCells false, sourceExact/exact true, retrySafe false. A single-hop fetch chain that merely
// restates effectiveUrl/status is dropped; longer chains and redirect locations stay.
// Failed, approval-required and skipped steps keep every field unchanged.
// The whole compact reply then shares one budget (raised for larger extracts, not one
// per step): serialized envelope metadata counts, small steps keep their space, and the
// largest steps give theirs back as complete-record prefixes. Fetch and extract-items
// nextOffset resumes at the first omitted record (even after filtering), so following
// it covers every row/item exactly once; a record/row/item shortened from inside is
// marked partialRecord and loses its advancing nextOffset, and non-pageable payloads
// get truncated/partial plus nextAction narrowing guidance instead of a fake or
// zero-progress cursor.
function retryBits(step: BatchStepResult, out: Record<string, unknown>): void {
	if (step.retries > 0) { out.attempts = step.attempts; out.retries = step.retries; }
	else if (step.attempts !== 1) out.attempts = step.attempts;
	if (step.retrySafe) out.retrySafe = true;
}
function compactExtractData(data: ExtractData): Record<string, unknown> {
	const out: Record<string, unknown> = { mode: data.mode, source: data.source };
	if (!data.sourceExact) out.sourceExact = false;
	if (data.truncated) out.truncated = true;
	if (data.availability) out.availability = data.availability;
	if (data.omitted) out.omitted = data.omitted;
	if (data.redacted) out.redacted = data.redacted;
	if (data.mode === "text") out.text = data.text;
	else if (data.mode === "tables") {
		out.tables = data.tables.map(table => ({
			...(table.caption !== undefined ? { caption: table.caption } : {}),
			headings: table.headings, rows: table.rows,
			...(table.mergedCells ? { mergedCells: true } : {}),
		}));
	} else if (data.mode === "items") {
		out.items = data.items.map(item => ({ ...item }));
		if (data.nextOffset !== undefined) out.nextOffset = data.nextOffset;
		if (data.partialRecord) out.partialRecord = true;
	} else {
		out.links = data.links.map(link => ({ label: link.label, url: link.url, ...(link.exact ? {} : { exact: false }) }));
	}
	return out;
}
// The shared compact fetch formatter: batch steps call it as fetchStatus (their own status
// is the step outcome), collections as status. Exported for ../browser/collect.ts.
export function compactFetchView<K extends "status" | "fetchStatus" = "fetchStatus">(view: BatchFetchView, statusKey: K = "fetchStatus" as K): CompactFetchView<K> {
	const out: Record<string, unknown> = { [statusKey]: view.status, format: view.format, effectiveUrl: view.effectiveUrl };
	const chain = view.chain;
	const restates = chain.length === 0 || (chain.length === 1 && chain[0].url === view.effectiveUrl && chain[0].status === view.status && !chain[0].location);
	if (!restates) out.chain = chain;
	if (view.data !== undefined) out.data = view.data;
	if (view.text !== undefined) out.text = view.text;
	if (view.tables) {
		out.tables = view.tables.map(table => ({
			...(table.caption !== undefined ? { caption: table.caption } : {}),
			headings: table.headings, rows: table.rows,
			...(table.mergedCells ? { mergedCells: true } : {}),
		}));
	}
	if (view.next !== undefined) out.next = view.next;
	if (view.nextOffset !== undefined) out.nextOffset = view.nextOffset;
	if (view.truncated) out.truncated = true;
	if (view.partial) out.partial = true;
	if (view.partialRecord) out.partialRecord = true;
	if (view.redacted) out.redacted = view.redacted;
	return out as unknown as CompactFetchView<K>;
}
function compactStep(step: BatchStepResult): Record<string, unknown> {
	if (step.status !== "ok") return { ...step };
	const out: Record<string, unknown> = { op: step.op, status: step.status };
	if (step.tabId) out.tabId = step.tabId;
	if (step.op === "read") {
		if (step.origin) out.origin = step.origin;
		if (step.snapshot !== undefined) out.snapshot = step.snapshot;
		if (step.refs !== undefined) out.refs = step.refs;
		if (step.truncated) out.truncated = true;
		if (step.frames) out.frames = step.frames;
		if (step.redacted) out.redacted = step.redacted;
	} else if (step.op === "extract" && step.data) {
		Object.assign(out, compactExtractData(step.data));
		if (!step.data.source && step.origin) out.origin = step.origin;
		if (step.frames) out.frames = step.frames;
		if (step.redacted) out.redacted = step.redacted;
	} else if (step.op === "fetch" && step.fetch) {
		if (!step.fetch.effectiveUrl && step.origin) out.origin = step.origin;
		Object.assign(out, compactFetchView(step.fetch));
	} else if (step.op === "act") {
		if (step.origin) out.origin = step.origin;
		if (step.outcome) out.outcome = step.outcome;
		if (step.selection) out.selection = step.selection;
		if (step.rows !== undefined) out.rows = step.rows;
	} else {
		return { ...step };
	}
	retryBits(step, out);
	return out;
}
const COMPACT_READ_GUIDANCE = "Truncated to budget; re-observe alone if needed.";
const COMPACT_NARROW_GUIDANCE = "Truncated to budget; re-run narrower or alone if needed.";
const COMPACT_RECORD_GUIDANCE = "Record truncated to budget; narrow it or split the batch.";
const COMPACT_METADATA_GUIDANCE = "Still over budget after trimming; split the batch or narrow steps.";
type CompactShrink = "prefix" | "partial-record" | "nonpageable" | "none";
// Halve a text payload, preferring a line boundary so kept lines stay complete.
function cutCompactText(text: string): string {
	if (text.length <= 1) return text;
	const cut = Math.max(1, Math.floor(text.length / 2));
	const line = text.lastIndexOf("\n", cut);
	return text.slice(0, line > 0 ? line : cut);
}
// Trimming progress measured without nextAction (guidance is added once per trimmed step).
function compactPayloadLength(step: Record<string, unknown>): number {
	const { nextAction: _guidance, ...rest } = step;
	return serializedLength(rest);
}
function compactFetchOffset(step: Record<string, unknown>, supplied: number | undefined): number {
	if (supplied !== undefined) return supplied;
	const returned = Array.isArray(step.data) ? step.data.length : Array.isArray(step.tables) ? totalTableRows(step.tables as { rows: unknown[] }[]) : 0;
	return typeof step.nextOffset === "number" ? Math.max(0, step.nextOffset - returned) : 0;
}
// One shrink of a compacted successful step (fresh records only; shared nested values are
// cloned before any in-place shrink). Pageable fetch payloads keep a contiguous prefix
// and move nextOffset to offset + kept; a lone oversized record shrinks inside itself;
// everything else is cut in place and flagged, never silently dropped without a mark.
function shrinkCompactStep(step: Record<string, unknown>, offset: number | undefined, guidances?: Set<string>): CompactShrink {
	// The same guidance text is only carried once per batch: repeating it on every
	// trimmed step spends the shared budget on identical advice instead of payload.
	const guide = (text: string) => { if (!step.nextAction && !(guidances?.has(text))) { step.nextAction = text; guidances?.add(text); } };
	if (step.op === "read") {
		if (typeof step.snapshot !== "string" || !step.snapshot.length) return "none";
		step.snapshot = step.snapshot.length > 1 ? cutCompactText(step.snapshot) : "";
		step.truncated = true;
		guide(COMPACT_READ_GUIDANCE);
		return "nonpageable";
	}
	if (step.op === "extract") {
		const flag = (text: string) => { step.truncated = true; step.availability = "partial"; guide(text); };
		if (step.mode === "text" && typeof step.text === "string" && step.text.length) {
			step.text = step.text.length > 1 ? cutCompactText(step.text) : "";
			flag(COMPACT_NARROW_GUIDANCE);
			return "nonpageable";
		}
		if (step.mode === "items" && Array.isArray(step.items) && step.items.length) {
			if (step.items.length > 1) {
				const keep = Math.max(1, Math.floor(step.items.length / 2));
				const resume = step.items[keep][ITEM_OFFSET];
				step.items = step.items.slice(0, keep);
				step.nextOffset = resume;
				flag(COMPACT_NARROW_GUIDANCE);
				return "prefix";
			}
			const item = cloneJson(step.items[0]) as Record<string, unknown>;
			if (item && typeof item === "object" && shrinkJsonValue(item)) {
				step.items = [item];
				flag(COMPACT_RECORD_GUIDANCE);
				step.partialRecord = true;
				delete step.nextOffset;
				return "partial-record";
			}
			step.items = [];
			delete step.nextOffset;
			flag(COMPACT_NARROW_GUIDANCE);
			return "nonpageable";
		}
		if (step.mode === "links" && Array.isArray(step.links) && step.links.length) {
			if (step.links.length > 1) {
				step.links = step.links.slice(0, Math.max(1, Math.floor(step.links.length / 2)));
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			const link = { ...(step.links[0] as Record<string, unknown>) };
			if (typeof link.label === "string" && link.label.length > 1) {
				link.label = cutCompactText(link.label);
				step.links = [link];
				flag(COMPACT_RECORD_GUIDANCE);
				return "partial-record";
			}
			step.links = [];
			flag(COMPACT_NARROW_GUIDANCE);
			return "nonpageable";
		}
		if (step.mode === "tables" && Array.isArray(step.tables) && step.tables.length) {
			const tables = step.tables as { rows: unknown[] }[];
			const total = totalTableRows(tables);
			if (total > 1) {
				step.tables = prefixTables(tables, Math.max(1, Math.floor(total / 2)));
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			if (total === 1) {
				const at = tables.findIndex(table => table.rows.length);
				const row = [...(tables[at].rows[0] as string[])];
				let cell = -1;
				row.forEach((value, index) => { if (value.length > 1 && (cell < 0 || value.length > row[cell].length)) cell = index; });
				if (cell >= 0) row[cell] = row[cell].slice(0, Math.max(1, Math.floor(row[cell].length / 2)));
				step.tables = tables.map((table, index) => index === at ? { ...table, rows: cell >= 0 ? [row] : [] } : table);
				flag(cell >= 0 ? COMPACT_RECORD_GUIDANCE : COMPACT_NARROW_GUIDANCE);
				return cell >= 0 ? "partial-record" : "nonpageable";
			}
			if (tables.length > 1) {
				step.tables = tables.slice(0, -1);
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			const table = cloneJson(tables[0]);
			if (shrinkJsonValue(table)) {
				step.tables = [table];
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
		}
		return "none";
	}
	if (step.op === "fetch") {
		const flag = (text?: string) => { step.truncated = true; step.partial = true; if (text) guide(text); };
		if (Array.isArray(step.data)) {
			if (step.data.length > 1) {
				const keep = Math.max(1, Math.floor(step.data.length / 2));
				step.data = step.data.slice(0, keep);
				if (offset !== undefined) step.nextOffset = offset + keep;
				flag();
				return "prefix";
			}
			if (step.data.length === 1) {
				const record = cloneJson(step.data[0]);
				if (typeof record === "string" && record.length > 1) {
					step.data = [record.slice(0, Math.max(1, Math.floor(record.length / 2)))];
					flag(COMPACT_RECORD_GUIDANCE);
					step.partialRecord = true;
					delete step.nextOffset;
					return "partial-record";
				}
				if (shrinkJsonValue(record)) {
					step.data = [record];
					flag(COMPACT_RECORD_GUIDANCE);
					step.partialRecord = true;
					delete step.nextOffset;
					return "partial-record";
				}
				step.data = [];
				delete step.nextOffset;
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
		} else if (step.data !== undefined) {
			if (typeof step.data === "string" && step.data.length > 1) {
				step.data = cutCompactText(step.data);
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			const data = cloneJson(step.data);
			if (shrinkJsonValue(data)) {
				step.data = data;
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			delete step.data;
			flag(COMPACT_NARROW_GUIDANCE);
			return "nonpageable";
		}
		if (typeof step.text === "string" && step.text.length) {
			step.text = step.text.length > 1 ? cutCompactText(step.text) : "";
			flag(COMPACT_NARROW_GUIDANCE);
			return "nonpageable";
		}
		if (Array.isArray(step.tables) && step.tables.length) {
			const tables = step.tables as { rows: string[] }[];
			const total = totalTableRows(tables);
			if (total > 1) {
				const keep = Math.max(1, Math.floor(total / 2));
				step.tables = prefixTables(tables, keep);
				if (offset !== undefined) step.nextOffset = offset + keep;
				flag();
				return "prefix";
			}
			if (total === 1) {
				const at = tables.findIndex(table => table.rows.length);
				const row = tables[at].rows[0];
				if (row.length > 1) {
					step.tables = tables.map((table, index) => index === at ? { ...table, rows: [row.slice(0, Math.max(1, Math.floor(row.length / 2)))] } : table);
					flag(COMPACT_RECORD_GUIDANCE);
					step.partialRecord = true;
					delete step.nextOffset;
					return "partial-record";
				}
				step.tables = tables.map((table, index) => index === at ? { ...table, rows: [] } : table);
				delete step.nextOffset;
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			if (tables.length > 1) {
				step.tables = tables.slice(0, -1);
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
			const table = cloneJson(tables[0]);
			if (shrinkJsonValue(table)) {
				step.tables = [table];
				flag(COMPACT_NARROW_GUIDANCE);
				return "nonpageable";
			}
		}
	}
	return "none";
}
export function compactBatchResult(result: Extract<BatchResult, { outcome: "completed" | "partial" | "failed" | "cancelled" }>, limit?: number, fetchOffsets?: readonly (number | undefined)[]): { outcome: typeof result.outcome; compact: true; steps: Record<string, unknown>[] } {
	// One shared budget for the whole reply. The tool caller appends untrustedPage after
	// this returns, so reserve its serialized bytes here; a result already under the
	// budget is returned exactly as compactStep built it (small compact stays unchanged).
	const budget = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 ? limit : resolveOutputLimit();
	const steps = result.steps.map(compactStep);
	const envelope = () => ({ outcome: result.outcome, compact: true as const, steps });
	const reserve = ",\"untrustedPage\":true".length;
	const overBudget = () => serializedLength(envelope()) + reserve > budget;
	if (overBudget()) {
		const offsets = steps.map((step, index) => step.op === "fetch" ? compactFetchOffset(step, fetchOffsets?.[index]) : undefined);
		const guidances = new Set<string>();
		for (let guard = 0; guard < 1_000 && overBudget(); guard++) {
			const order = steps.map((step, index) => ({ index, size: serializedLength(step) })).sort((a, b) => b.size - a.size);
			let progressed = false;
			for (const { index } of order) {
				if (steps[index].status !== "ok") continue;
				// Progress is payload shrinkage excluding the one-time guidance text: counting
				// that text made the first trim look like a stall and stopped the loop early.
				const before = compactPayloadLength(steps[index]);
				if (shrinkCompactStep(steps[index], offsets[index], guidances) !== "none" && compactPayloadLength(steps[index]) < before) {
					progressed = true;
					break;
				}
			}
			if (!progressed) break;
		}
		if (overBudget()) {
			// Unavoidable metadata overflow: preserved evidence stays, guidance says so.
			let best = -1;
			let bestSize = -1;
			steps.forEach((step, index) => {
				if (step.status !== "ok") return;
				const size = serializedLength(step);
				if (size > bestSize) { bestSize = size; best = index; }
			});
			if (best >= 0) {
				if (!steps[best].nextAction) steps[best].nextAction = COMPACT_METADATA_GUIDANCE;
				if (steps[best].op === "fetch") steps[best].partial = true;
			}
		}
	}
	return envelope();
}
