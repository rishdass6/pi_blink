/**
 * Purpose: Extract visible text, tables or links from one frame into a bounded, sanitized result.
 * None disables read masks, not scope, navigation or size checks.
 * Role: ./observe.ts supplies the unsafe-field check and frame diagnostics. The browser adapter
 * (later layer) rechecks login/navigation and passes the result on; tools/batch wiring stays outside.
 * Flow: Validate the request strictly. Check the field guard (disguised and oversized inventories
 * no longer withhold: the reader prunes field contents and drop-checks overflow values;
 * Strict still withholds shadow-root/nested editors), read the chosen frame once with the
 * fixed reader in ./document.ts (main frame by default; a named frame or "#n" only when asked
 * explicitly, with its own sanitized source and the main frame's protected values still masked), check again,
 * then mask protected values, sanitize and scrub URLs (shared rules in ./urls.ts), dedup links, and fit
 * the serialized result to the per-read maxChars (1,000–48,000, default 16,000)
 * by dropping whole items and finally trimming the source. The reader never runs model-supplied
 * code or selectors: section/query/region/frame arrive as plain data and are matched literally,
 * case-insensitively. A populated editor in the chosen frame is pruned and masked by the reader;
 * a populated editor in any other frame withholds the page, because the reader cannot inventory
 * its value there. Embedded frames are reported in `frames` beside the data, never merged into
 * a main-frame extraction; `redacted` counts masking markers in the returned data.
 */
// Use the shared types, the plain-read abort race and the unsafe-field probe from observe.ts.
import type { Frame, Page } from "playwright";
import { abortable } from "../browser/abortable.js";
import type { ExtractData, ExtractLink, ExtractRequest, ExtractResult, ExtractTable, FrameInfo } from "../types.js";
import { extractFieldGuard, frameDiagnostics, isPdfViewerUrl } from "./observe.js";
import { countRedacted, escapeRegExp, maskPatterns, withheld } from "./redaction.js";
import { sanitizeLinkUrl, sanitizeUrl, scrubVisibleUrls } from "./urls.js";
import { getRedaction, isPlainRecord } from "../config.js";
import { displayNumber, extractMainDocument, inventoryDocumentValues } from "./document.js";
import { EXTRACT_CHARS, EXTRACT_FIELDS, ITEM_OFFSET, type ExtractField } from "../types.js";
import type { ExtractDocumentArg, RawExtract } from "./document.js";

const FILTER_MAX = 160;
const MODES = new Set(["text", "tables", "links", "items"]);

// Validate one literal filter: short, nonblank and free of characters that could break out of plain text.
// Quotes and apostrophes stay allowed (names, phrases); angle brackets, braces, backslash, backtick and controls do not.
function cleanFilter(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\s+/g, " ").trim();
	if (!normalized || normalized.length > FILTER_MAX) return undefined;
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f<>`\\{}]/.test(normalized)) return undefined;
	return normalized;
}

// Accept literal filters plus projection and continuation only for items.
// Extra keys and symbols fail closed. `frame` is "main", a frame name, or "#n" (1-based
// index from the diagnostics of the last observation); `region` is "main" or a region label.
export function parseExtractRequest(input: unknown): ExtractRequest | { error: string } {
	const invalid = { error: "Invalid extract request." };
	if (!isPlainRecord(input) || Object.getOwnPropertySymbols(input).length) return invalid;
	const record = input;
	for (const key of Object.keys(record)) {
		if (!["mode", "section", "query", "region", "frame", "fields", "offset", "maxChars"].includes(key)) return invalid;
	}
	if (typeof record.mode !== "string" || !MODES.has(record.mode)) return invalid;
	const request: ExtractRequest = { mode: record.mode as ExtractRequest["mode"] };
	const { fields, offset, maxChars } = record;
	if (maxChars !== undefined) {
		if (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars < EXTRACT_CHARS.min || maxChars > EXTRACT_CHARS.max) {
			return { error: "Invalid extract maxChars: expected an integer from 1000 to 48000." };
		}
		request.maxChars = maxChars;
	}
	if (fields !== undefined) {
		if (request.mode !== "items" || !Array.isArray(fields) || !fields.length || fields.length > EXTRACT_FIELDS.length ||
			new Set(fields).size !== fields.length || !Array.from(fields).every(field => EXTRACT_FIELDS.includes(field))) return invalid;
		request.fields = [...fields];
	}
	if (offset !== undefined) {
		if (request.mode !== "items" || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 100000) return invalid;
		request.offset = offset;
	}
	for (const key of ["section", "query", "region", "frame"] as const) {
		const value = record[key];
		if (value === undefined) continue;
		const cleaned = cleanFilter(value);
		if (cleaned === undefined) return invalid;
		request[key] = cleaned;
	}
	if (request.frame !== undefined && request.frame.startsWith("#") && !/^#[1-9]\d*$/.test(request.frame)) return invalid;
	return request;
}

// Longest prefix whose JSON-escaped length fits the budget: one code-point pass, stops at the budget.
function jsonPrefix(text: string, budget: number): string {
	let used = 0;
	let end = 0;
	while (end < text.length) {
		const ch = String.fromCodePoint(text.codePointAt(end) ?? 0);
		const cost = JSON.stringify(ch).length - 2;
		if (used + cost > budget) break;
		used += cost;
		end += ch.length;
	}
	return text.slice(0, end);
}

// A populated editor outside the chosen frame cannot be inventoried by that frame's
// reader, so text echoing it could slip the mask: fail closed.
async function hasPopulatedEditorOutside(page: Page, target: Frame, signal: AbortSignal): Promise<boolean> {
	const frames = page.frames().filter(frame => frame !== target);
	if (!frames.length) return false;
	const counts = await abortable(signal, () => Promise.all(frames.map(frame =>
		frame.locator('[contenteditable]:not([contenteditable="false" i])').filter({ hasText: /\S/ }).count())));
	return counts.some(Boolean);
}

// Resolve the explicitly requested frame: main by default, else a unique frame name or
// a "#n" index over the non-main frames in diagnostics order. Anything else fails closed
// with its own error; cross-origin frames are read only through this explicit request.
const FRAME_NOT_FOUND = "Frame not found. Observe the page to list embedded frames.";
function resolveTargetFrame(page: Page, wanted: string | undefined): { frame: Frame } | { error: string } {
	const main = page.mainFrame();
	if (!wanted || wanted.toLowerCase() === "main") return { frame: main };
	const frames = page.frames().filter(frame => frame !== main);
	if (/^#\d+$/.test(wanted)) {
		const frame = frames[Number(wanted.slice(1)) - 1];
		return frame ? { frame } : { error: FRAME_NOT_FOUND };
	}
	const matches = frames.filter(frame => {
		try { return frame.name().replace(/\s+/g, " ").trim() === wanted; } catch { return false; }
	});
	if (!matches.length) return { error: FRAME_NOT_FOUND };
	if (matches.length > 1) return { error: "Frame name is ambiguous. Use its #index from the last observation." };
	return { frame: matches[0] };
}

function isRawExtract(value: unknown): value is RawExtract {
	if (typeof value !== "object" || value === null) return false;
	const raw = value as Record<string, unknown>;
	return typeof raw.found === "boolean" && typeof raw.regionFound === "boolean" && typeof raw.withheld === "boolean" && typeof raw.truncated === "boolean" && typeof raw.scoped === "boolean"
		&& Array.isArray(raw.values) && Array.isArray(raw.items) && Array.isArray(raw.links)
		&& (raw.omissions === undefined || (Array.isArray(raw.omissions) && raw.omissions.every(reason => typeof reason === "string")));
}

// Read one page in the requested mode. Discard everything if the page navigates, closes or is cancelled mid-read.
export async function extractPage(page: Page, request: ExtractRequest, signal: AbortSignal): Promise<ExtractResult> {
	const level = getRedaction();
	const unmasked = level === "none";
	const numberFormat = level === "balanced" ? displayNumber : undefined;
	const limit = request.maxChars ?? EXTRACT_CHARS.default;
	const cancelled = { error: "Extraction cancelled." };
	const changedError = { error: "Page changed or closed. Extract again." };
	const failed = { error: "Extraction failed. Check the active tab and frame, then try a narrower region." };
	// An explicitly selected frame that cannot be read gets its own reason: it never
	// claims the frame is empty or blocked, and cross-origin alone is not a cause.
	const frameFailed = { error: "Selected frame could not be read. Check the frames listed by blink_observe, then try another listed frame or the main frame. A frame that cannot be read here is not proof that it is empty or blocked." };
	// Value-free omission notes for the result: never a field value, only what was dropped and why.
	const notes: string[] = [];
	const note = (reason: string) => { if (!notes.includes(reason)) notes.push(reason); };
	if (signal.aborted) return cancelled;
	if (page.isClosed()) return changedError;
	const resolvedTarget = resolveTargetFrame(page, request.frame);
	if ("error" in resolvedTarget) return resolvedTarget;
	const target = resolvedTarget.frame;
	const targetUrl = (): string => { try { return target.url(); } catch { return ""; } };
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame() || frame === target) changed = true;
	}
	page.on("framenavigated", onNavigation);
	try {
		const startUrl = targetUrl();
		const guard = unmasked ? { disguised: 0 } : await extractFieldGuard(page, signal);
		if (guard.withhold) return withheld(guard.withhold);
		if (guard.disguised) note(`${guard.disguised} disguised field(s) omitted from extraction; their contents are never extracted`);
		if (!unmasked && await hasPopulatedEditorOutside(page, target, signal)) return withheld("a populated editor in a frame outside the read frame cannot be inventoried");
		if (signal.aborted) return cancelled;
		if (changed || page.isClosed() || targetUrl() !== startUrl) return changedError;
		let raw: unknown;
		try {
			// Pure read only: aborting abandons the wait and the late result is discarded by abortable.
			raw = await abortable(signal, () => target.evaluate<RawExtract, ExtractDocumentArg>(
				extractMainDocument, { unmasked, displayNumber: numberFormat, mode: request.mode, maxChars: limit, section: request.section, query: request.query, region: request.region,
					fields: request.mode === "items" ? request.fields ?? [...EXTRACT_FIELDS] : undefined,
					offset: request.offset },
			));
		} catch {
			if (signal.aborted) return cancelled;
			if (changed || page.isClosed() || targetUrl() !== startUrl) return changedError;
			return target !== page.mainFrame() ? frameFailed : failed;
		}
		const guardAfter = unmasked ? { disguised: 0 } : await extractFieldGuard(page, signal);
		if (guardAfter.withhold) return withheld(guardAfter.withhold);
		if (guardAfter.disguised) note(`${guardAfter.disguised} disguised field(s) omitted from extraction; their contents are never extracted`);
		if (!unmasked && await hasPopulatedEditorOutside(page, target, signal)) return withheld("a populated editor in a frame outside the read frame cannot be inventoried");
		if (signal.aborted) return cancelled;
		if (changed || page.isClosed() || targetUrl() !== startUrl) return changedError;
		if (!isRawExtract(raw)) return failed;
		if (raw.withheld) return withheld(raw.omissions?.[0] ?? "document field masking could not be completed safely");
		for (const reason of raw.omissions ?? []) note(reason);
		// A PDF viewer document is not directly readable: extraction covers viewer text at
		// most, so mark the read partial with the rendered view as the way to read the pages.
		if (isPdfViewerUrl(startUrl)) note("PDF viewer: the document text is not directly readable here, so this read covers only viewer text; use blink_vision for the rendered page and scroll or zoom to step through pages");
		if (!raw.regionFound) return { error: "Region not found." };
		if (!raw.found) return { error: "Section not found." };

		// An explicit non-main frame is still masked against the main frame's typed values:
		// an echo there must not slip through just because the reader ran in another frame.
		let extraValues: string[] = [];
		if (!unmasked && target !== page.mainFrame()) {
			let inventory: { values: string[]; overflow: boolean } | undefined;
			try {
				inventory = await abortable(signal, () => page.mainFrame().evaluate(inventoryDocumentValues, numberFormat));
			} catch {
				if (signal.aborted) return cancelled;
				if (changed || page.isClosed() || targetUrl() !== startUrl) return changedError;
				return failed;
			}
			if (!inventory || !Array.isArray(inventory.values) || typeof inventory.overflow !== "boolean") return failed;
			if (inventory.overflow) return { error: "Page withheld: parent-frame field inventory exceeded its safety limit." };
			if (signal.aborted) return cancelled;
			if (changed || page.isClosed() || targetUrl() !== startUrl) return changedError;
			extraValues = inventory.values.filter(value => typeof value === "string");
		}

		// Mask protected values in plain, case-variant and URL-encoded forms wherever they repeat.
		// Only sensitive/edited/editor values enter either inventory (see ./document.ts), so
		// untouched defaults and ordinary hidden metadata cannot mask coincidental visible
		// values here either. The in-page reader already did this for its collects, so this pass also covers the
		// URLs sanitized/scrubbed below and the cross-frame inventory above. Raw values stay
		// in this closure and are never returned. Distinctive values mask as substrings;
		// short single-token values mask on token boundaries only (see ./document.ts).
		const pool = [...new Set([...raw.values, ...extraValues]
			.map(value => value.replace(/\s+/g, " ").trim())
			.filter(value => value.length >= 3))]
			.sort((a, b) => b.length - a.length);
		const { distinctive, tokenPattern } = maskPatterns(pool, "gi");
		const variants = [...new Set(distinctive.flatMap(value =>
			// encodeURI covers browser-serialized paths (space encoded, reserved chars left literal).
			[value, encodeURIComponent(value), encodeURI(value)]))]
			.sort((a, b) => b.length - a.length);
		const maskPattern = variants.length ? new RegExp(variants.map(escapeRegExp).join("|"), "gi") : undefined;
		const mask = (text: string): string => {
			let out = maskPattern ? text.replace(maskPattern, "[redacted]") : text;
			if (tokenPattern) out = out.replace(tokenPattern, "[redacted]");
			return out;
		};
		const cleanUrl = (input: string): { url: string; exact: boolean } | undefined => {
			const sanitized = sanitizeUrl(input);
			if (!sanitized) return undefined;
			const url = mask(sanitized.url);
			return { url, exact: sanitized.exact && url === sanitized.url };
		};
		// Extracted links additionally keep safe numeric/pagination query params
		// (see ./urls.ts); the source above stays origin+path only.
		const cleanLinkUrl = (input: string): { url: string; exact: boolean } | undefined => {
			const sanitized = sanitizeLinkUrl(input);
			if (!sanitized) return undefined;
			const url = mask(sanitized.url);
			return { url, exact: sanitized.exact && url === sanitized.url };
		};
		// Visible text/labels scrub through the same helper as observe; the typed-value
		// mask above still runs first and again inside each sanitized URL.
		const cleanText = (text: string): string => scrubVisibleUrls(text, mask);
		// Recheck embedded matches after masking parent values, without sending them into the frame.
		if (request.query && !unmasked) {
			const query = request.query.replace(/\s+/g, " ").trim().toLowerCase();
			const matches = (text: string) => cleanText(text).toLowerCase().includes(query);
			raw.links = raw.links.filter(link => matches(link.label));
			raw.items = raw.items.filter(item => {
				if (item.kind === "item") return true; // Filter after URL scrubbing below.
				if (item.kind !== "table") return matches(item.text);
				const { caption, headings, rows } = item.table;
				return matches([caption, ...headings, ...rows.flat()].join(" "));
			});
		}
		// Source is the chosen frame's own sanitized URL. A non-http frame URL (srcdoc/
		// about:blank) falls back to the main page URL and is never reported exact.
		const frameUrl = /^https?:\/\//i.test(startUrl) ? startUrl : page.url();
		const source = cleanUrl(frameUrl);
		if (!source) return failed;

		// Reserve space for the source before fitting text or complete rows and links.
		// A very long path falls back to its origin rather than a misleading URL prefix.
		const longSource = JSON.stringify(source.url).length > Math.min(1024, limit / 2);
		const sourceUrl = longSource ? mask(new URL(frameUrl).origin) : source.url;
		const omittedText = notes.length ? notes.join("; ").slice(0, 300) : undefined;
		const omittedReserve = omittedText ? `,"omitted":${JSON.stringify(omittedText)}`.length : 0;
		const contentLimit = limit - (JSON.stringify(sourceUrl).length - 2) - ',"availability":"no-match"'.length - omittedReserve;
		let truncated = raw.truncated || longSource;
		let data: ExtractData;
		if (request.mode === "items") {
			const items: Partial<Record<ExtractField, string | null>>[] = [];
			data = { mode: "items", source: "", sourceExact: false, truncated, items };
			const query = request.query?.toLowerCase();
			if (raw.nextOffset !== undefined) data.nextOffset = raw.nextOffset;
			let remaining = contentLimit - JSON.stringify({ ...data, redacted: 9999, nextOffset: 100000 }).length;
			for (const item of raw.items) {
				if (item.kind !== "item") continue;
				const row = item.fields;
				for (const field of EXTRACT_FIELDS) {
					const value = row[field];
					if (!value) continue;
					if (field === "url") row.url = cleanLinkUrl(value)?.url ?? null;
					else row[field] = cleanText(value);
				}
				if (query && !Object.values(row).some(value => value?.toLowerCase().includes(query))) continue;
				Object.assign(row, { [ITEM_OFFSET]: item.offset });
				const cost = JSON.stringify(row).length + 1;
				if (cost > remaining) {
					data.truncated = true;
					if (items.length) data.nextOffset = item.offset;
					else {
						// Never advance past a partial record or return a clipped destination.
						data.partialRecord = true;
						delete data.nextOffset;
						const budget = Math.max(0, Math.floor((remaining - 100) / Object.keys(row).length));
						for (const key of EXTRACT_FIELDS) {
							const value = row[key];
							if (!value || JSON.stringify(value).length <= budget) continue;
							row[key] = key === "url" ? null : jsonPrefix(value, budget);
						}
						items.push(row);
					}
					break;
				}
				items.push(row);
				remaining -= cost;
			}
		} else if (request.mode === "links") {
			const overhead = JSON.stringify({ mode: "links", source: "", sourceExact: false, truncated: false, redacted: 9999, links: [] }).length;
			let remaining = contentLimit - overhead;
			const seen = new Set<string>();
			const extracted: ExtractLink[] = [];
			for (const link of raw.links) {
				const cleaned = cleanLinkUrl(link.href);
				if (!cleaned) continue;
				const item: ExtractLink = { label: cleanText(link.label), url: cleaned.url, exact: cleaned.exact };
				// Dedup on the pre-strip destination minus its fragment: query-distinct links keep
				// their distinct labels even though they sanitize to the same URL (exact stays false).
				// When upstream masking already collapsed the href to a [redacted] marker, the label
				// is the only distinguishing signal left, so it joins the key.
				const supplied = link.href.split("#")[0];
				const key = supplied.includes("[redacted]") ? `${cleaned.url}\0${item.label}` : supplied;
				if (seen.has(key)) continue;
				seen.add(key);
				const cost = JSON.stringify(item).length + (extracted.length ? 1 : 0);
				if (cost > remaining) { truncated = true; break; }
				extracted.push(item);
				remaining -= cost;
			}
			data = { mode: "links", source: "", sourceExact: false, truncated, links: extracted };
		} else if (request.mode === "tables") {
			const overhead = JSON.stringify({ mode: "tables", source: "", sourceExact: false, truncated: false, redacted: 9999, tables: [] }).length;
			let remaining = contentLimit - overhead;
			const tables: ExtractTable[] = [];
			for (const item of raw.items) {
				if (item.kind !== "table") continue;
				const src = item.table;
				const caption = src.caption !== undefined ? cleanText(src.caption) : undefined;
				const headings = src.headings.map(cleanText);
				const rows = src.rows.map(row => row.map(cleanText));
				const build = (cap: string | undefined, heads: string[], rowList: string[][]): ExtractTable => ({
					...(cap !== undefined ? { caption: cap } : {}), headings: heads, rows: rowList, mergedCells: src.mergedCells,
				});
				const sep = tables.length ? 1 : 0;
				let cap = caption;
				let heads = headings;
				let skeletonLen = JSON.stringify(build(cap, heads, [])).length;
				if (skeletonLen + sep > remaining && cap !== undefined) {
					cap = undefined;
					skeletonLen = JSON.stringify(build(cap, heads, [])).length;
					truncated = true;
				}
				if (skeletonLen + sep > remaining) {
					let cols = 0;
					let cost = JSON.stringify(build(undefined, [], [])).length;
					while (cols < headings.length) {
						const headingCost = JSON.stringify(headings[cols]).length + (cols ? 1 : 0);
						if (cost + headingCost + sep > remaining) break;
						cost += headingCost;
						cols++;
					}
					if (!cols) { truncated = true; continue; }
					cap = undefined;
					heads = headings.slice(0, cols);
					skeletonLen = cost;
					truncated = true;
				}
				let tableCost = skeletonLen + sep;
				const keptRows: string[][] = [];
				while (keptRows.length < rows.length) {
					const row = heads === headings ? rows[keptRows.length] : rows[keptRows.length].slice(0, heads.length);
					const rowCost = JSON.stringify(row).length + (keptRows.length ? 1 : 0);
					if (tableCost + rowCost > remaining) break;
					keptRows.push(row);
					tableCost += rowCost;
				}
				if (keptRows.length < rows.length) truncated = true;
				tables.push(build(cap, heads, keptRows));
				remaining -= tableCost;
			}
			data = { mode: "tables", source: "", sourceExact: false, truncated, tables };
		} else {
			const lines: string[] = [];
			for (const item of raw.items) {
				if (item.kind === "heading") lines.push(`${"#".repeat(Math.min(6, Math.max(1, item.level)))} ${cleanText(item.text)}`);
				else if (item.kind === "text") lines.push(cleanText(item.text));
				else if (item.kind === "table") {
					if (item.table.caption) lines.push(cleanText(item.table.caption));
					if (item.table.headings.length) lines.push(item.table.headings.map(cleanText).join(" | "));
					for (const row of item.table.rows) lines.push(row.map(cleanText).join(" | "));
				}
			}
			const joined = lines.join("\n");
			const overhead = JSON.stringify({ mode: "text", source: "", sourceExact: false, truncated: false, redacted: 9999, text: "" }).length;
			const text = jsonPrefix(joined, contentLimit - overhead);
			if (text.length !== joined.length) truncated = true;
			data = { mode: "text", source: "", sourceExact: false, truncated, text };
		}

		const empty = (data.mode === "items" && !data.items.length) || (data.mode === "text" && !data.text.trim()) ||
			(data.mode === "tables" && !data.tables.length) || (data.mode === "links" && !data.links.length);
		if (data.truncated || omittedText) data.availability = "partial";
		else if (empty) data.availability = request.query && raw.scoped ? "no-match" : "empty";
		if (omittedText) data.omitted = omittedText;
		data.source = sourceUrl;
		data.sourceExact = source.exact && frameUrl === startUrl && !longSource;
		// Report masking without ever returning the hidden values: count the markers
		// actually present in the fitted data (plus a masked source).
		let redacted = countRedacted(data.source);
		if (data.mode === "items") redacted += countRedacted(JSON.stringify(data.items));
		else if (data.mode === "text") redacted += countRedacted(data.text);
		else if (data.mode === "tables") {
			for (const table of data.tables) {
				redacted += countRedacted(table.caption ?? "");
				for (const heading of table.headings) redacted += countRedacted(heading);
				for (const row of table.rows) for (const cell of row) redacted += countRedacted(cell);
			}
		} else {
			for (const link of data.links) redacted += countRedacted(link.label) + countRedacted(link.url);
		}
		if (redacted) data.redacted = redacted;
		if (JSON.stringify(data).length > limit) return failed;
		// Frame diagnostics ride beside the data (never merged into it); an explicit
		// frame extraction marks its own frame selected with its separate source above.
		const childFrames = page.frames().filter(frame => frame !== page.mainFrame());
		const selectedIndex = childFrames.indexOf(target) + 1;
		const frames: FrameInfo[] = frameDiagnostics(page, mask).map(info =>
			selectedIndex > 0 && info.index === selectedIndex ? { ...info, selected: true } : info);
		return frames.length ? { outcome: "extracted", data, frames } : { outcome: "extracted", data };
	} catch {
		if (signal.aborted) return cancelled;
		if (changed || page.isClosed()) return changedError;
		return target !== page.mainFrame() ? frameFailed : failed;
	} finally {
		try {
			page.off("framenavigated", onNavigation);
		} catch { /* already gone */ }
	}
}
