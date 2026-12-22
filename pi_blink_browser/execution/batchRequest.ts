/**
 * Purpose: Validate one blink_batch request strictly, before anything runs.
 * Role: ./batch.ts runs only the normalized request this file returns.
 * Flow: Check the plain-object shape and length limits, reuse ./safety.ts validation
 * for each action, ../observation/extract.ts parsing for each extract step and ../browser/fetch.ts parsing for each fetch step, and
 * normalize URLs with the browser's own validator. An explicit timeoutMs wins; otherwise
 * the configured batchTimeoutMs from ../config.ts (default 30000) is the deadline.
 * The compact flag (boolean only, default true: omitted/true compact, explicit false
 * keeps the full reply) changes no scheduling: ./batch.ts's compactBatchResult
 * re-packages the full result within one shared configured outputLimit budget when it
 * is set (fetch offsets from these validated steps are passed by the caller so
 * nextOffset stays exact after trimming).
 */
import { isPlainRecord, resolveBatchTimeoutMs } from "../config.js";
import { validateRequest } from "./safety.js";
import { parseExtractRequest } from "../observation/extract.js";
import { parseFetchRequest } from "../browser/fetch.js";
import type { ActionRequest, ExtractRequest, FetchRequest } from "../types.js";

// Bound the batch so one call stays a short, model-sized unit of work.
export const MAX_BATCH_STEPS = 8;
export const DEFAULT_BATCH_TIMEOUT_MS = 30_000;
export const MAX_BATCH_TIMEOUT_MS = 120_000;
const MAX_URL_LENGTH = 8_192;
const MAX_TAB_ID_LENGTH = 32;
const MAX_TEXT_LENGTH = 10_000;

// The browser supplies its webAddress check: normalized href back, or undefined.
export type UrlValidator = (url: string) => string | undefined;

// One ordered batch step: read a new tab by URL, read a managed tab, extract either one, act in a tab,
// or fetch a same-origin GET from an existing managed tab (flat blink_fetch params beside tabId).
export type BatchReadStep = { op: "read"; url: string } | { op: "read"; tabId: string };
export type BatchExtractStep =
	| { op: "extract"; url: string; request: ExtractRequest }
	| { op: "extract"; tabId: string; request: ExtractRequest };
export type BatchActStep = { op: "act"; tabId: string; request: ActionRequest };
export type BatchFetchStep = { op: "fetch"; tabId: string; request: FetchRequest };
export type BatchStep = BatchReadStep | BatchExtractStep | BatchActStep | BatchFetchStep;
export type BatchRequest = { steps: BatchStep[]; timeoutMs: number; compact: boolean };
export type ParseBatchResult = { request: BatchRequest } | { error: string; index?: number };

// Managed tab IDs are tab-N with N starting at 1 (see ../browser/browser.ts registerTab).
function tabIdOf(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= MAX_TAB_ID_LENGTH && /^tab-[1-9]\d*$/.test(value)
		? value
		: undefined;
}

const badUrl = "Use a full HTTP(S) URL without embedded credentials.";
const badTab = "Use a tabId like tab-2 from the tab list.";

// Normalize one step URL through the browser validator, or undefined when it is not a safe web address.
function normalizedUrl(value: unknown, validateUrl: UrlValidator): string | undefined {
	if (typeof value !== "string" || !value || value.length > MAX_URL_LENGTH || /[\s\u0000-\u001f\u007f-\u009f]/.test(value)) {
		return undefined;
	}
	try {
		return validateUrl(value);
	} catch {
		return undefined;
	}
}

type StepResult = BatchStep | { error: string; index: number };

// Validate one step into a fresh object carrying only known fields.
function parseStep(raw: unknown, index: number, validateUrl: UrlValidator): StepResult {
	const fail = (error: string): StepResult => ({ error, index });
	if (!isPlainRecord(raw)) return fail("Each step must be an object.");
	const keys = Object.keys(raw);

	if (raw.op === "read") {
		if (keys.some(key => key !== "op" && key !== "url" && key !== "tabId")) {
			return fail("Read steps take only op and one of url or tabId.");
		}
		const hasUrl = Object.prototype.hasOwnProperty.call(raw, "url");
		const hasTab = Object.prototype.hasOwnProperty.call(raw, "tabId");
		if (hasUrl === hasTab) return fail("A read step needs exactly one of url or tabId.");
		if (hasUrl) {
			const url = normalizedUrl(raw.url, validateUrl);
			return url ? { op: "read", url } : fail(badUrl);
		}
		const tabId = tabIdOf(raw.tabId);
		return tabId ? { op: "read", tabId } : fail(badTab);
	}

	if (raw.op === "extract") {
		// Flat extract options only; mode/section/query/region/frame/fields/offset/maxChars then go through the standalone parser unchanged.
		if (keys.some(key => key !== "op" && key !== "url" && key !== "tabId" && key !== "mode" && key !== "section" && key !== "query" && key !== "region" && key !== "frame" && key !== "fields" && key !== "offset" && key !== "maxChars") ||
			Object.getOwnPropertySymbols(raw).length) {
			return fail("Extract steps take only op, one of url or tabId, mode, section, query, region, frame, fields, offset and maxChars.");
		}
		const hasUrl = Object.prototype.hasOwnProperty.call(raw, "url");
		const hasTab = Object.prototype.hasOwnProperty.call(raw, "tabId");
		if (hasUrl === hasTab) return fail("An extract step needs exactly one of url or tabId.");
		let target: { url: string } | { tabId: string };
		if (hasUrl) {
			const url = normalizedUrl(raw.url, validateUrl);
			if (!url) return fail(badUrl);
			target = { url };
		} else {
			const tabId = tabIdOf(raw.tabId);
			if (!tabId) return fail(badTab);
			target = { tabId };
		}
		const parsed = parseExtractRequest({ mode: raw.mode, maxChars: raw.maxChars, section: raw.section, query: raw.query, region: raw.region, frame: raw.frame, fields: raw.fields, offset: raw.offset });
		if ("error" in parsed) return fail(parsed.error);
		return { op: "extract", ...target, request: parsed };
	}

	if (raw.op === "fetch") {
		// Flat blink_fetch options beside the required existing tabId; parseFetchRequest then
		// applies the standalone rules (same-origin is checked against that tab at run time).
		const allowed = ["op", "tabId", "url", "format", "path", "mode", "transport", "offset", "limit", "rowQuery", "columns", "fields", "preview"];
		if (keys.some(key => !allowed.includes(key)) || Object.getOwnPropertySymbols(raw).length) {
			return fail("Fetch steps take only op, tabId and the blink_fetch parameters (url, format, path, mode, transport, offset, limit, rowQuery, columns, fields, preview).");
		}
		const tabId = tabIdOf(raw.tabId);
		if (!tabId) return fail(badTab);
		if (!Object.prototype.hasOwnProperty.call(raw, "url")) return fail("A fetch step needs a url.");
		const input: Record<string, unknown> = {};
		for (const field of allowed.slice(2)) {
			if (Object.prototype.hasOwnProperty.call(raw, field)) input[field] = raw[field];
		}
		const parsed = parseFetchRequest(input);
		if ("error" in parsed) return fail(parsed.error);
		return { op: "fetch", tabId, request: parsed };
	}

	if (raw.op === "act") {
		if (keys.some(key => key !== "op" && key !== "tabId" && key !== "request") ||
			!Object.prototype.hasOwnProperty.call(raw, "tabId") ||
			!Object.prototype.hasOwnProperty.call(raw, "request")) {
			return fail("Act steps take only op, tabId and request.");
		}
		const tabId = tabIdOf(raw.tabId);
		if (!tabId) return fail(badTab);
		if (!isPlainRecord(raw.request)) return fail("An act step needs a request object.");
		// Length-check strings first; safety.validateRequest then applies the action rules.
		for (const field of ["ref", "value", "expectText", "region"]) {
			const text: unknown = raw.request[field];
			if (text !== undefined && (typeof text !== "string" || text.length > MAX_TEXT_LENGTH)) {
				return fail("Request text is too long.");
			}
		}
		const invalid = validateRequest(raw.request as unknown as ActionRequest);
		if (invalid) return fail(invalid);
		const source = raw.request;
		const request: ActionRequest = { action: source.action as ActionRequest["action"] };
		if (source.ref !== undefined) request.ref = source.ref as string;
		if (source.value !== undefined) request.value = source.value as string;
		if (source.expectText !== undefined) request.expectText = source.expectText as string;
		if (source.region !== undefined) request.region = source.region as string;
		if (source.minRows !== undefined) request.minRows = source.minRows as number;
		if (source.minItems !== undefined) request.minItems = source.minItems as number;
		if (source.milliseconds !== undefined) request.milliseconds = source.milliseconds as number;
		if (source.pixels !== undefined) request.pixels = source.pixels as number;
		return { op: "act", tabId, request };
	}

	return fail("A step op must be read, extract, fetch or act.");
}

// Validate the entire batch. Nothing runs unless this returns a request.
// The optional third argument is an explicit configured deadline (see ../config.ts);
// an explicit per-call timeoutMs still overrides it.
export function parseBatchRequest(input: unknown, validateUrl: UrlValidator, configuredTimeoutMs?: unknown): ParseBatchResult {
	try {
		if (typeof validateUrl !== "function") return { error: "Batch URL validation is unavailable." };
		if (!isPlainRecord(input)) return { error: "Batch must be an object with steps." };
		if (Object.keys(input).some(key => key !== "steps" && key !== "timeoutMs" && key !== "compact")) {
			return { error: "Batch takes only steps, timeoutMs and compact." };
		}
		if (input.compact !== undefined && typeof input.compact !== "boolean") {
			return { error: "compact must be true or false." };
		}
		let timeoutMs = resolveBatchTimeoutMs(configuredTimeoutMs);
		if (input.timeoutMs !== undefined) {
			const value: unknown = input.timeoutMs;
			if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BATCH_TIMEOUT_MS) {
				return { error: "timeoutMs must be a whole number from 1 to 120000." };
			}
			timeoutMs = value;
		}
		if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > MAX_BATCH_STEPS) {
			return { error: "Batch needs from 1 to 8 steps." };
		}
		const steps: BatchStep[] = [];
		for (let index = 0; index < input.steps.length; index++) {
			const step = parseStep(input.steps[index], index, validateUrl);
			if ("error" in step) return step;
			steps.push(step);
		}
		return { request: { steps, timeoutMs, compact: input.compact !== false } };
	} catch {
		return { error: "Invalid batch request." };
	}
}
