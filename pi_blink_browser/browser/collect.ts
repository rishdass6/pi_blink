/**
 * Purpose: Collect explicit items or follow a named HTML pagination link.
 * Role: Standalone blink_fetch only; the browser owns every approval and GET.
 * Flow: Validate the whole request, then read in order under one shared output budget:
 * stop before dispatching a hop that cannot fit a minimal item, fit each fetched item
 * to the room left with the batch fetch fitter (never pop fetched data), and report
 * exact resume cursors — nextIndex for explicit urls, a retained next link for a
 * complete last page, or nextOffset plus the page URL for a page cut mid-way (its
 * retained next link names the following page only after that remainder). An item
 * marked partialRecord is the exception: its lone record/row was shortened from inside,
 * it has no advancing nextOffset, and its url is refetched at the same offset narrower.
 */
import { resolveOutputLimit } from "../config.js";
import { compactFetchView, fitFetchView } from "../execution/batch.js";
import type { CompactFetchView } from "../execution/batch.js";
import type { FetchRequest, FetchResult } from "../types.js";
import { parseFetchRequest, resolveFetchUrl } from "./fetch.js";

type Plan = { requests: FetchRequest[]; nextLabel?: string; maxPages: number };
// A successful collection item is the shared compact fetch view under the `status` key
// (batch steps use `fetchStatus`): no outcome/origin, no restating single-hop chain, and
// false truncated/partial/partialRecord/mergedCells omitted (present only when true).
// Error items keep every sanitized field the single fetch produced.
export type CollectionItem =
	| CompactFetchView<"status">
	| Extract<FetchResult, { error: string }>;
export type Collection = {
	outcome: "collected";
	results: CollectionItem[];
	partial: boolean;
	stopped: string;
	nextIndex?: number;
};

// Validate every explicit destination before even the first prompt.
export function planCollection(input: Record<string, unknown>, origin: string): Plan | { error: string } {
	const { urls, nextLabel, maxPages = 10, ...shared } = input;
	let targets: unknown[];
	if (urls !== undefined) {
		if (!Array.isArray(urls) || !urls.length || urls.length > 8 || "url" in shared || "maxPages" in input || "nextLabel" in input) {
			return { error: "Use 1–8 urls instead of url, without pagination." };
		}
		targets = urls;
	} else {
		if (typeof nextLabel !== "string" || !nextLabel.trim() || nextLabel.length > 160 || typeof maxPages !== "number"
			|| !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20 || (shared.format && shared.format !== "html" && shared.format !== "auto")) {
			return { error: "HTML pagination needs url, nextLabel and optionally maxPages (1–20)." };
		}
		shared.format = "html";
		targets = [shared.url];
	}
	const requests: FetchRequest[] = [];
	const seen = new Set<string>();
	for (const url of targets) {
		const parsed = parseFetchRequest({ ...shared, url });
		if ("error" in parsed) return parsed;
		const resolved = resolveFetchUrl(parsed.url, origin);
		if (!resolved || seen.has(resolved.href)) return { error: "Use distinct same-origin URLs without credentials or fragments." };
		seen.add(resolved.href);
		requests.push(parsed);
	}
	return { requests, nextLabel: typeof nextLabel === "string" ? nextLabel.trim() : undefined, maxPages: Number(maxPages) };
}

const MIN_ITEM_CHARS = 128;
// Serialized bytes tools.ts appends after this returns ("untrustedPage":true).
const UNTRUSTED_PAGE_CHARS = ",\"untrustedPage\":true".length;

function sizeOf(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

// A page is never silently dropped or cut in half. Resume from the last retained
// next link (a complete page, or a cut page once its nextOffset remainder is fetched),
// from nextIndex (the first explicit url not started; a kept truncated item's
// remainder is its nextOffset when pageable, otherwise — including partialRecord —
// that url refetched at the same offset narrower),
// or from a cut page's nextOffset at its effectiveUrl. Fetched items are kept and
// shrunk to the shared budget, never fetched then popped.
export async function collect(plan: Plan, origin: string, signal: AbortSignal, read: (request: FetchRequest, label?: string) => Promise<FetchResult>): Promise<Collection> {
	const { requests, nextLabel, maxPages } = plan;
	const results: CollectionItem[] = [];
	const seen = new Set<string>();
	const budget = resolveOutputLimit();
	const finish = (stopped: string): Collection => ({
		outcome: "collected", results, stopped,
		// Pagination items are partial while a next link remains; only an urls item's
		// own partial (its server next/nextOffset/truncation) marks a finished list partial.
		partial: stopped !== "end" || (!nextLabel && results.some(item => "partial" in item && item.partial === true)),
		...(!nextLabel && results.length < requests.length ? { nextIndex: results.length } : {}),
	});
	// Serialized envelope size if stopped now, including the caller's untrustedPage mark.
	const currentSize = (stopped: string, nextIndex?: number) =>
		sizeOf({
			outcome: "collected", results, partial: true, stopped,
			...(!nextLabel && nextIndex !== undefined ? { nextIndex } : {}),
		}) + UNTRUSTED_PAGE_CHARS;
	for (let index = 0; index < requests.length; index++) {
		const request = requests[index];
		if (signal.aborted) return finish("cancelled");
		const url = resolveFetchUrl(request.url, origin);
		if (!url) return finish("unsafe-link");
		if (seen.has(url.href)) return finish("loop");
		// Stop before dispatching (and, in strict mode, prompting for) a hop that
		// cannot fit even a minimal stripped item alongside what is already kept.
		if (results.length && currentSize("output-limit", results.length) + MIN_ITEM_CHARS > budget) {
			return finish("output-limit");
		}
		seen.add(url.href);
		const item = await read(request, nextLabel);
		if ("error" in item) {
			results.push(item);
			return finish("error");
		}
		// Fit the fetched item to the room left, reusing the batch fetch fitter:
		// JSON arrays and table rows keep a complete-record prefix with nextOffset
		// corrected to the request offset plus the records kept, unless the last kept
		// record/row had to be shortened from inside (partialRecord, no advancing offset).
		// Batch view: outcome/origin dropped; a restating single-hop chain normalized away
		// by the shared compact rule so fitting measures the shape that will be stored.
		const { outcome: _outcome, origin: _origin, ...rest } = item;
		const view = "chain" in compactFetchView(rest, "status") ? rest : { ...rest, chain: [] };
		const allowance = Math.max(1, budget - currentSize("incomplete-page", results.length + 1) - (results.length ? 1 : 0));
		const fitted = sizeOf(view) > allowance ? fitFetchView(view, allowance, request.offset ?? 0) : view;
		// Explicit, not a size guess: the fitter returns this same view untouched and a new
		// object only after cutting payload — flags it adds can outweigh a small cut.
		const trimmed = fitted !== view;
		const stored = compactFetchView(fitted, "status");
		results.push(stored);
		if (trimmed) {
			// Kept as a flagged prefix or partialRecord (never popped), with the fitter's
			// corrected nextOffset (absent for partialRecord) and any retained next link
			// (finish this page/item first; a partialRecord url is refetched narrower).
			return finish("output-limit");
		}
		if (!nextLabel) continue;
		if (item.truncated || item.nextOffset !== undefined || (item.partial && !item.next)) {
			return finish("incomplete-page");
		}
		if (!item.next) return finish("end");
		if (results.length >= maxPages) return finish("page-limit");
		requests.push({ ...request, url: item.next });
	}
	return finish("end");
}
