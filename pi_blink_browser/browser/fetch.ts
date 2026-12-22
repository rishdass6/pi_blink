/**
 * Purpose: Bounded structured GET reads from the active page's exact origin.
 * Body redaction follows the saved setting; URL and transport safeguards apply in every mode.
 * Role: ../browser/browser.ts owns the job queue, the active tab, the login gate, the
 * approval prompt and the redirect loop; this file owns request parsing, both bounded GET
 * transports, and turning a response body into a scrubbed, size-fitted result.
 * ../tools/tools.ts registers blink_fetch.
 * Flow: Parse strictly, resolve the URL against the active origin (cross-origin, credentials
 * and fragments rejected), then get(url) over node:http(s) carrying only cookies read from the
 * managed browser context — never page-overridable fetch, user headers/body or page JS.
 * Redirects are validated and followed by browser.ts only when same-origin (bounded, no
 * replay, sanitized chain/effective URL on success and errors) and non-2xx bodies are never
 * read. Transport "browser" uses the Playwright browser context's own request API, whose
 * signed-in cookies the context manages itself; neither transport runs page JS. JSON is navigated by a
 * dot path and scrubbed (sensitive keys, JWT/bearer strings and secret-bearing URLs).
 * JSON fields then select dot-path subfields per record on the scrubbed array at path (or
 * the scrubbed object at path) after the offset/limit window and before output fitting,
 * and preview:true instead returns a bounded value-free shape (safe keys to type names,
 * array lengths with a sampled first-element shape; sensitive/unsafe keys omitted); a
 * missing JSON path names a few safe keys at the level where navigation stopped.
 * HTML is tokenized inertly on this side, fetching no resources and dropping
 * scripts/fields/hidden subtrees, into text lines or compact \"cell | cell\" table rows.
 * Downloads stop at MAX_FETCH_BYTES, the request times out, and the caller signal cancels;
 * results fit the configured outputLimit with explicit truncated/partial/next flags.
 * A lone oversized JSON record shrinks inside itself instead of dropping to an empty
 * array, is marked partialRecord, and omits any advancing nextOffset (refetch the same
 * offset narrower); fitting never emits a zero-progress nextOffset (zero returned omits it).
 * offset/limit slice a JSON array or the concatenated HTML table rows (nextOffset);
 * a safe server next is retained alongside it. In tables mode, rowQuery/columns first
 * filter/project the parsed sanitized cells (before slicing and output fitting), so a
 * late matching row survives and unselected bulk cells never enter the output budget.
 * Raw HTML, response headers beyond content-type/link/location, server error bodies and
 * secret query values never return.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { getRedaction, resolveOutputLimit, isPlainRecord } from "../config.js";
import { countRedacted } from "../observation/redaction.js";
import { sanitizeUrl, scrubVisibleUrls } from "../observation/urls.js";
import type { FetchHop, FetchRequest, FetchResult, FetchTable } from "../types.js";

export const MAX_FETCH_BYTES = 1_048_576;
export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_FETCH_REDIRECTS = 5;
const MAX_OFFSET = 100_000;
const MAX_LIMIT = 1_000;
const MAX_ROW_QUERY = 160;
const MAX_COLUMNS = 32;
const MAX_COLUMN_INDEX = 999;
const MAX_FIELDS = 32;
const MAX_PREVIEW_KEYS = 20;
const MAX_PREVIEW_DEPTH = 6;
const MAX_PREVIEW_NODES = 200;
const MAX_HINT_KEYS = 5;
const MAX_HINT_KEY_LENGTH = 64;
const MAX_URL_LENGTH = 8_192;
const MAX_PATH_LENGTH = 256;
const MAX_PATH_SEGMENTS = 8;
const MAX_JSON_DEPTH = 32;

const FORMATS = new Set(["auto", "json", "html", "text"]);
const MODES = new Set(["text", "tables"]);
const TRANSPORTS = new Set(["cookies", "browser"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isFetchRedirectStatus(status: number): boolean {
	return REDIRECT_STATUSES.has(status);
}
const PATH_SEGMENT = /^[A-Za-z0-9_$][A-Za-z0-9_$\-]*$/;
// Prototype-touching segments never navigate or project, even as own JSON keys.
const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

// Normalize one dot path (optional leading "$."; bare "$" means the root as "").
// Returns undefined for any overlong, malformed or prototype-touching shape.
function validDotPath(raw: string): string | undefined {
	const normalized = raw === "$" ? "" : raw.startsWith("$.") ? raw.slice(2) : raw;
	if (!normalized) return raw === "$" ? "" : undefined;
	const segments = normalized.split(".");
	if (segments.length > MAX_PATH_SEGMENTS ||
		segments.some(segment => !PATH_SEGMENT.test(segment) || UNSAFE_PATH_SEGMENTS.has(segment))) {
		return undefined;
	}
	return normalized;
}

// Validate one blink_fetch request strictly: url plus optional format/path/mode/transport/
// offset/limit/rowQuery/columns/fields/preview only. transport is the fixed "cookies"/"browser" enum (never a URL, header
// or script). offset/limit are bounded integers; content-dependent misuse (slicing a
// non-array/non-table response) fails later in buildFetchResult without returning the body.
// path is dot-separated keys or array indices (optional leading \"$.\"); every other
// character, key or shape fails closed without echoing the rejected input back.
// fields/preview are JSON-only and mutually exclusive; preview also excludes the
// offset/limit window and HTML table options. Incompatible combinations visible before
// dispatch (explicit html/text format, explicit mode, table options, a preview window)
// fail here; an auto-format response of the wrong kind fails in buildFetchResult.
export function parseFetchRequest(input: unknown): FetchRequest | { error: string } {
	const invalid = { error: "Invalid fetch request." };
	if (!isPlainRecord(input) || Object.getOwnPropertySymbols(input).length) return invalid;
	const record = input;
	for (const key of Object.keys(record)) {
		if (key !== "url" && key !== "format" && key !== "path" && key !== "mode" &&
			key !== "transport" && key !== "offset" && key !== "limit" &&
			key !== "query" && key !== "rowQuery" && key !== "columns" && key !== "fields" && key !== "preview") return invalid;
	}
	const rawUrl = record.url;
	if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > MAX_URL_LENGTH ||
		/[\u0000-\u0020\u007f\\<>\"']/.test(rawUrl)) return invalid;
	const request: FetchRequest = { url: rawUrl };
	if (record.format !== undefined) {
		if (typeof record.format !== "string" || !FORMATS.has(record.format)) return invalid;
		request.format = record.format as FetchRequest["format"];
	}
	if (record.mode !== undefined) {
		if (typeof record.mode !== "string" || !MODES.has(record.mode)) return invalid;
		if (request.format === "json" || request.format === "text") return invalid;
		request.mode = record.mode as FetchRequest["mode"];
	}
	if (record.transport !== undefined) {
		if (typeof record.transport !== "string" || !TRANSPORTS.has(record.transport)) return invalid;
		request.transport = record.transport as FetchRequest["transport"];
	}
	if (record.offset !== undefined || record.limit !== undefined) {
		if (request.format === "text" || request.mode === "text") return invalid;
	}
	if (record.offset !== undefined) {
		if (typeof record.offset !== "number" || !Number.isInteger(record.offset) ||
			record.offset < 0 || record.offset > MAX_OFFSET) return invalid;
		request.offset = record.offset;
	}
	if (record.limit !== undefined) {
		if (typeof record.limit !== "number" || !Number.isInteger(record.limit) ||
			record.limit < 1 || record.limit > MAX_LIMIT) return invalid;
		request.limit = record.limit;
	}
	if (record.path !== undefined) {
		if (request.format === "html" || request.format === "text") return invalid;
		if (typeof record.path !== "string" || record.path.length > MAX_PATH_LENGTH) return invalid;
		const normalized = validDotPath(record.path);
		if (normalized === undefined) return invalid;
		if (normalized) request.path = normalized;
	}
	// fields/preview are JSON-only (never with an explicit html/text format, explicit mode
	// or HTML table options) and never together; preview also excludes the offset/limit
	// window. fields are 1-32 distinct dot paths validated like path (prototype-touching
	// segments rejected); preview is a strict boolean and only true is stored, so the
	// omitted/false default keeps prior behavior exactly. Content-dependent misuse (an
	// auto/html/text response, fields on a scalar) fails later without returning the body.
	if (record.fields !== undefined) {
		if (request.format === "html" || request.format === "text" || request.mode !== undefined ||
			record.rowQuery !== undefined || record.columns !== undefined) return invalid;
		if (!Array.isArray(record.fields) || record.fields.length < 1 || record.fields.length > MAX_FIELDS) return invalid;
		const fields: string[] = [];
		for (const field of record.fields) {
			if (typeof field !== "string" || !field || field.length > MAX_PATH_LENGTH) return invalid;
			const normalized = validDotPath(field);
			if (!normalized) return invalid;
			fields.push(normalized);
		}
		if (new Set(fields).size !== fields.length) return invalid;
		request.fields = fields;
	}
	if (record.preview !== undefined) {
		if (typeof record.preview !== "boolean") return invalid;
		if (record.preview) {
			if (request.format === "html" || request.format === "text" || request.mode !== undefined ||
				record.rowQuery !== undefined || record.columns !== undefined ||
				request.offset !== undefined || request.limit !== undefined ||
				request.fields !== undefined) return invalid;
			request.preview = true;
		}
	}
	// rowQuery/columns cut HTML tables only: never with a JSON path, a json/text format, or
	// explicit text mode. Content-dependent misuse (auto/json/text responses, default text
	// mode) fails later in buildFetchResult without returning the body. rowQuery follows the
	// extract filter bounds (blank/overlong/markup-bearing text fails closed); columns are
	// 1-32 distinct integer indices in [0, MAX_COLUMN_INDEX], kept in the caller's order.
	if (record.rowQuery !== undefined || record.columns !== undefined) {
		if (request.format === "json" || request.format === "text" || request.mode === "text" ||
			request.path !== undefined) return invalid;
	}
	if (record.query !== undefined && (record.rowQuery !== undefined || request.mode === "tables" || record.columns !== undefined ||
		request.path || request.fields || request.preview || request.format === "json" || request.format === "text" || request.offset !== undefined || request.limit !== undefined)) return invalid;
	if (record.rowQuery !== undefined || record.query !== undefined) {
		const filter = record.query !== undefined ? record.query : record.rowQuery;
		if (typeof filter !== "string") return invalid;
		const cleaned = filter.replace(/\s+/g, " ").trim();
		if (!cleaned || cleaned.length > MAX_ROW_QUERY ||
			/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f<>`\\{}]/.test(cleaned)) return invalid;
		if (record.query !== undefined) {
			request.mode = "text";
			request.query = cleaned;
		} else request.rowQuery = cleaned;
	}
	if (record.columns !== undefined) {
		if (!Array.isArray(record.columns) || record.columns.length < 1 || record.columns.length > MAX_COLUMNS ||
			record.columns.some(column => typeof column !== "number" || !Number.isInteger(column) ||
				column < 0 || column > MAX_COLUMN_INDEX) ||
			new Set(record.columns).size !== record.columns.length) return invalid;
		request.columns = [...record.columns] as number[];
	}
	return request;
}

// Resolve a fetch target against the active page origin. A leading-slash path stays on
// that origin; an absolute URL must match it exactly. Protocol-relative, credentialed,
// fragment-bearing and backslash forms are rejected before any prompt or request.
export function resolveFetchUrl(raw: string, origin: string): URL | undefined {
	if (!raw || raw.length > MAX_URL_LENGTH || raw.includes("#") || /[\u0000-\u0020\u007f\\]/.test(raw)) {
		return undefined;
	}
	let base: URL;
	let url: URL;
	try {
		base = new URL(origin);
		url = raw.startsWith("/") ? new URL(raw, base) : new URL(raw);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== base.origin) return undefined;
	if (url.username || url.password) return undefined;
	if (raw.startsWith("//")) return undefined;
	return url;
}

// Sanitized model-facing form of a fetch URL: origin + path with secret-looking segments
// redacted (via sanitizeUrl, which also drops query/hash), then the non-sensitive query
// params appended back. Sensitive-key params and any fragment never appear.
export function sanitizeFetchUrl(input: URL): string {
	const copy = new URL(input.href);
	copy.hash = "";
	for (const key of [...new Set(copy.searchParams.keys())]) {
		if (sensitiveKey(key)) copy.searchParams.delete(key);
	}
	const sanitized = sanitizeUrl(copy.href);
	if (!sanitized) return `${copy.origin}/`;
	return `${sanitized.url}${copy.search}`;
}

// Resolve one redirect Location against the hop that sent it. Only an exact same-origin
// http(s) target without credentials, fragment, controls or backslashes resolves; anything
// else (cross-origin, protocol-relative, credentialed, malformed, overlong) is refused
// and never dispatched. The caller decides followability by status and remaining budget.
export function resolveFetchRedirect(current: URL, location: string | undefined): URL | undefined {
	if (!location || location.length > MAX_URL_LENGTH || location.trim() !== location ||
		location.includes("#") || location.startsWith("//") || /[\u0000-\u0020\u007f\\]/.test(location)) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(location, current);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== current.origin) return undefined;
	if (url.username || url.password) return undefined;
	return url;
}

// --- Scrubbing ---------------------------------------------------------------

const SENSITIVE_WORDS = new Set([
	"token", "password", "passwd", "secret", "credential", "credentials", "authorization",
	"cookie", "cookies", "session", "csrf", "xsrf", "otp", "totp", "mfa", "passcode",
	"signature", "bearer", "jwt", "auth", "authentication", "pwd", "tokens", "passphrase",
]);
const SENSITIVE_COMPACT_EXEMPT = new Set(["tokencount", "tokentype", "tokenexpiry", "tokensused"]);

function keyWords(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

// A key is sensitive when a whole word names a credential (accessToken, api_key via the
// compact check, sessionId) — never for mere substrings (author, tokenCount exempt above).
function sensitiveKey(key: string): boolean {
	const words = keyWords(key);
	const compact = words.join("");
	if (SENSITIVE_COMPACT_EXEMPT.has(compact)) return false;
	if (compact.includes("apikey") || compact.includes("privatekey")) return true;
	return words.some(word => SENSITIVE_WORDS.has(word));
}

// Read policy never relaxes destination validation or automatic pagination safeguards.
function maskKey(key: string): boolean {
	return getRedaction() !== "none" && sensitiveKey(key);
}

function scrubString(value: string, state: { redacted: number }): string {
	const out = scrubVisibleUrls(value);
	state.redacted += countRedacted(out);
	return out;
}

// Deep-copy JSON with sensitive values replaced and URL-like strings scrubbed. Depth past
// the cap becomes \"[truncated]\" and flags the result partial instead of recursing forever.
function scrubValue(value: unknown, depth: number, state: { redacted: number; depthTruncated: boolean }): unknown {
	if (depth > MAX_JSON_DEPTH) {
		state.depthTruncated = true;
		return "[truncated]";
	}
	if (typeof value === "string") return scrubString(value, state);
	if (Array.isArray(value)) return value.map(item => scrubValue(item, depth + 1, state));
	if (value && typeof value === "object") {
		const copy: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (maskKey(key)) {
				copy[key] = "[redacted]";
				state.redacted += 1;
			} else {
				copy[key] = scrubValue(entry, depth + 1, state);
			}
		}
		return copy;
	}
	return value;
}

// Walk a validated dot path through objects/arrays only. No expressions, no prototypes:
// only own keys and in-range numeric indices resolve. A path through a sensitive key
// reports sensitive, so a selected sensitive descendant (or index under one) is redacted
// by the caller instead of returned before scrubbing.
function navigateJson(value: unknown, path: string | undefined): { found: boolean; value?: unknown; sensitive?: boolean } {
	if (!path) return { found: true, value };
	let current: unknown = value;
	let sensitive = false;
	for (const segment of path.split(".")) {
		if (Array.isArray(current)) {
			if (!/^\d+$/.test(segment) || Number(segment) >= current.length) return { found: false };
			current = current[Number(segment)];
		} else if (current && typeof current === "object") {
			if (!Object.hasOwn(current, segment)) return { found: false };
			if (maskKey(segment)) sensitive = true;
			current = (current as Record<string, unknown>)[segment];
		} else return { found: false };
	}
	return { found: true, value: current, sensitive };
}

// A key safe to name back to the caller in a hint or preview: short, path-shaped, not
// prototype-touching and not sensitive. Everything else (overlong, spaced, URL-like or
// secret-looking server keys) is omitted rather than echoed.
function safeKey(key: string): boolean {
	return key.length <= MAX_HINT_KEY_LENGTH && PATH_SEGMENT.test(key) &&
		!UNSAFE_PATH_SEGMENTS.has(key) && !maskKey(key);
}

// The existing not-found error, plus a few safe keys at the level where navigation
// stopped. Walking stops at a sensitive segment (no keys under a sensitive ancestor are
// named) and at arrays/scalars (only an array length is hinted, never element values).
function missingPathError(root: unknown, path: string | undefined): string {
	const base = "JSON path was not found in the fetched response.";
	if (!path) return base;
	let current: unknown = root;
	for (const segment of path.split(".")) {
		if (Array.isArray(current)) {
			if (!/^\d+$/.test(segment) || Number(segment) >= current.length) {
				return `${base} Available here: array length ${current.length}.`;
			}
			current = current[Number(segment)];
		} else if (current && typeof current === "object") {
			if (!Object.hasOwn(current, segment)) {
				const keys = Object.keys(current).filter(safeKey).slice(0, MAX_HINT_KEYS);
				return keys.length ? `${base} Available keys: ${keys.join(", ")}.` : base;
			}
			if (maskKey(segment)) return base;
			current = (current as Record<string, unknown>)[segment];
		} else return base;
	}
	return base;
}

// Value-free preview of a navigated JSON value: scalars become their type name, objects
// map safe keys (bounded count, sensitive/unsafe keys omitted) to nested previews, and
// arrays become {type:"array", length, items} sampling the first element only. Depth
// and total node count are capped, so a crafted body cannot expand into a huge shape;
// no string value, key beyond the safe filter, or sensitive descendant ever appears.
function previewShape(value: unknown, depth: number, state: { nodes: number }): unknown {
	state.nodes += 1;
	if (value === null) return "null";
	if (Array.isArray(value)) {
		if (depth >= MAX_PREVIEW_DEPTH || state.nodes > MAX_PREVIEW_NODES) {
			return { type: "array", length: value.length };
		}
		return {
			type: "array",
			length: value.length,
			...(value.length ? { items: previewShape(value[0], depth + 1, state) } : {}),
		};
	}
	if (typeof value === "object") {
		if (depth >= MAX_PREVIEW_DEPTH || state.nodes > MAX_PREVIEW_NODES) return "object";
		const shape: Record<string, unknown> = {};
		for (const key of Object.keys(value).filter(safeKey).slice(0, MAX_PREVIEW_KEYS)) {
			shape[key] = previewShape((value as Record<string, unknown>)[key], depth + 1, state);
			if (state.nodes > MAX_PREVIEW_NODES) break;
		}
		return shape;
	}
	return typeof value;
}

// Set one projected value at a dot path inside a fresh record, creating nested
// objects/arrays by segment kind. Unsafe segments skip the field (parse already rejects
// them; this guards direct internal callers) so no prototype is ever assigned through.
function setProjected(root: Record<string, unknown> | unknown[], segments: string[], value: unknown): void {
	let container: Record<string, unknown> | unknown[] = root;
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];
		if (UNSAFE_PATH_SEGMENTS.has(segment)) return;
		const last = index === segments.length - 1;
		const numeric = /^\d+$/.test(segment);
		if (Array.isArray(container)) {
			if (!numeric) return;
			const at = Number(segment);
			if (last) {
				container[at] = value;
				return;
			}
			const nextIsIndex = /^\d+$/.test(segments[index + 1]);
			if (!container[at] || typeof container[at] !== "object") container[at] = nextIsIndex ? [] : {};
			container = container[at] as Record<string, unknown> | unknown[];
		} else {
			if (numeric) return;
			if (last) {
				container[segment] = value;
				return;
			}
			const nextIsIndex = /^\d+$/.test(segments[index + 1]);
			const existing = container[segment];
			if (!existing || typeof existing !== "object") container[segment] = nextIsIndex ? [] : {};
			container = container[segment] as Record<string, unknown> | unknown[];
		}
	}
}

// Project the requested fields on one scrubbed record via navigateJson (own properties
// only). Only found fields are set, so a field missing in this record is omitted there;
// a sensitive selected leaf stays "[redacted]" and a field under a scrubbed sensitive
// key no longer resolves. The root kind follows the first found field's first segment.
function projectRecord(record: unknown, fields: string[]): unknown {
	let root: Record<string, unknown> | unknown[] | undefined;
	for (const field of fields) {
		const segments = field.split(".");
		const navigated = navigateJson(record, field);
		if (!navigated.found) continue;
		const wantsArray = /^\d+$/.test(segments[0]);
		if (root === undefined) root = wantsArray ? [] : {};
		if (Array.isArray(root) !== wantsArray) continue;
		setProjected(root, segments, navigated.sensitive ? "[redacted]" : navigated.value);
	}
	return root ?? (Array.isArray(record) ? [] : {});
}

// Apply fields per record: arrays map in row order (a non-object record projects to {}
// so its row position is kept), a single object projects directly. The caller rejects
// scalar targets before this runs.
function projectFields(value: unknown, fields: string[]): unknown {
	if (Array.isArray(value)) return value.map(record => projectRecord(record, fields));
	return projectRecord(value, fields);
}

// --- Pagination next ----------------------------------------------------------

// Reduce a server-supplied next candidate to a same-origin relative path+query the model
// can pass back as url. Cross-origin, credentialed, protocol-relative and secret-segment
// candidates yield nothing; sensitive query params are dropped, the rest are kept.
function cleanNext(candidate: unknown, requestUrl: URL): string | undefined {
	if (typeof candidate !== "string" || !candidate || candidate.length > MAX_URL_LENGTH) return undefined;
	if (candidate.trim() !== candidate || candidate.startsWith("//") || candidate.includes("#") ||
		/[\u0000-\u0020\u007f\\]/.test(candidate)) return undefined;
	let url: URL;
	try {
		url = new URL(candidate, requestUrl);
	} catch {
		return undefined;
	}
	if (url.origin !== requestUrl.origin || url.username || url.password) return undefined;
	for (const key of [...new Set(url.searchParams.keys())]) {
		if (sensitiveKey(key)) url.searchParams.delete(key);
	}
	const sanitized = sanitizeUrl(url.href);
	if (!sanitized) return undefined;
	const path = new URL(sanitized.url).pathname;
	if (path.includes("[redacted]")) return undefined;
	return `${path}${url.search}`;
}

function nextCandidateOf(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	for (const key of ["next", "nextUrl", "next_url"]) {
		const entry = record[key];
		if (typeof entry === "string") return entry;
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			const href = (entry as Record<string, unknown>).href;
			if (typeof href === "string") return href;
		}
	}
	for (const key of ["pagination", "meta", "links", "paging"]) {
		const nested = nextCandidateOf(record[key]);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

function hasMoreOf(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	for (const key of ["hasMore", "hasNext", "has_more", "has_next"]) {
		if (record[key] === true) return true;
	}
	for (const key of ["pagination", "meta", "paging"]) {
		if (hasMoreOf(record[key])) return true;
	}
	return false;
}

// The RFC 8288 Link header is the one header read; only its rel=next target is used and
// it still passes the same cleanNext validation as a body next.
function nextFromLinkHeader(header: string | undefined, requestUrl: URL): string | undefined {
	if (!header) return undefined;
	const match = header.match(/<([^>]+)>\s*;[^,]*?\brel\s*=\s*"?next"?/i);
	return match ? cleanNext(match[1], requestUrl) : undefined;
}

function findNext(
	root: unknown, navigated: unknown, linkHeader: string | undefined, requestUrl: URL,
): { next?: string; moreWithoutNext: boolean } {
	const fromLink = nextFromLinkHeader(linkHeader, requestUrl);
	if (fromLink) return { next: fromLink, moreWithoutNext: false };
	for (const source of [navigated, root]) {
		const next = cleanNext(nextCandidateOf(source), requestUrl);
		if (next) return { next, moreWithoutNext: false };
	}
	const more = hasMoreOf(navigated) || (navigated !== root && hasMoreOf(root));
	return { next: undefined, moreWithoutNext: more };
}

// --- Inert HTML parsing -------------------------------------------------------

const SKIP_TAGS = new Set([
	"script", "style", "noscript", "template", "iframe", "object", "embed", "svg", "math",
	"head", "textarea", "select", "option", "input", "form",
]);
const VOID_TAGS = new Set([
	"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
]);
const BLOCK_TAGS = new Set([
	"p", "div", "section", "article", "main", "aside", "li", "ul", "ol", "dl", "dt", "dd",
	"h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figure", "figcaption",
	"header", "footer", "nav", "address", "fieldset",
]);
const HIDDEN_CLASSES = new Set(["hidden", "sr-only", "visually-hidden"]);

const ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
	hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", middot: "·",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
		if (body.startsWith("#x") || body.startsWith("#X")) {
			const code = Number.parseInt(body.slice(2), 16);
			return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		if (body.startsWith("#")) {
			const code = Number.parseInt(body.slice(1), 10);
			return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[body.toLowerCase()] ?? whole;
	});
}

function attribute(attrs: string, name: string): string | undefined {
	const match = attrs.match(new RegExp(`(?:^|\\s)${name}(?=\\s|=|$)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+)))?`, "i"));
	return match ? (match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

function isExcluded(tag: string, attrs: string): boolean {
	// A form's labels are page text; only its fields are excluded, so a form itself is
	// skipped only when hidden markup rules below say so, never via SKIP_TAGS.
	if (tag !== "form" && SKIP_TAGS.has(tag)) return true;
	const hidden = attribute(attrs, "hidden");
	if (hidden !== undefined && hidden.toLowerCase() !== "false") return true;
	if (attribute(attrs, "aria-hidden")?.trim().toLowerCase() === "true") return true;
	const style = attribute(attrs, "style");
	if (style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
	const classes = attribute(attrs, "class");
	if (classes && classes.toLowerCase().split(/\s+/).some(name => HIDDEN_CLASSES.has(name))) return true;
	return false;
}

type RawRow = { cells: string[]; head: boolean };

// Cells stay separate until the caller filters/projects them: joining here would lose
// column boundaries (a cell may itself contain " | ").
type ParsedTable = { caption?: string; headings: string[]; rows: string[][]; mergedCells: boolean };

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

// An automatic GET must use the actual href, not href-like text inside a quoted attribute.
function anchorHref(attrs: string): string {
	const token = /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/y;
	let href: string | undefined;
	while (token.lastIndex < attrs.length) {
		const part = token.exec(attrs);
		if (!part) return "";
		if (part[1].toLowerCase() !== "href") continue;
		if (href !== undefined) return "";
		href = part[2] ?? part[3] ?? part[4] ?? "";
	}
	return decodeEntities(href ?? "");
}

// Tokenize response HTML on this side of the wire: no DOM, no script execution, no
// resource fetching (img/link/script URLs are never requested). Excluded subtrees
// (scripts, fields, hidden markup, head) contribute nothing; tables become headings
// plus compact \"cell | cell\" rows. Malformed markup degrades to the text seen so far.
function parseHtml(html: string, nextLabel?: string): { lines: string[]; tables: ParsedTable[]; links: Set<string> } {
	// Only visible anchor text participates; hidden subtrees follow the same exclusions as data.
	const links = new Set<string>();
	let anchor: { href: string; text: string[] } | undefined;
	const lines: string[] = [];
	let lineParts: string[] = [];
	const flushLine = () => {
		const line = collapse(lineParts.join(" "));
		lineParts = [];
		if (line) lines.push(line);
	};
	const tables: ParsedTable[] = [];
	let table: { caption: string; rows: RawRow[]; merged: boolean } | undefined;
	let row: RawRow | undefined;
	let cellParts: string[] | undefined;
	let cellHead = false;
	let captionParts: string[] | undefined;
	let inHead = false;
	const skipStack: string[] = [];

	const finishCell = () => {
		if (cellParts && row) {
			row.cells.push(collapse(cellParts.join(" ")));
			if (cellHead) row.head = true;
		}
		cellParts = undefined;
	};
	const finishRow = () => {
		finishCell();
		if (row) {
			if (row.cells.some(cell => cell)) table?.rows.push(row);
			const rowLine = collapse(row.cells.join(" | "));
			if (rowLine) lines.push(rowLine);
		}
		row = undefined;
	};
	const finishTable = () => {
		finishRow();
		if (!table) return;
		const [first, ...rest] = table.rows;
		const hasHeadings = first !== undefined && first.head;
		const built: ParsedTable = {
			...(table.caption ? { caption: table.caption } : {}),
			headings: hasHeadings ? first.cells : [],
			rows: (hasHeadings ? rest : table.rows).map(entry => entry.cells),
			mergedCells: table.merged,
		};
		if (built.headings.length || built.rows.length) tables.push(built);
		table = undefined;
	};

	const tokenPattern = /<!--[\s\S]*?-->|<![^>]*>|<\?[\s\S]*?\?>|<\/?[A-Za-z][^>]*?>|[^<]+|</g;
	for (const token of html.match(tokenPattern) ?? []) {
		if (!token.startsWith("<") || token === "<") {
			if (!skipStack.length) {
				const text = decodeEntities(token);
				anchor?.text.push(text);
				if (captionParts) captionParts.push(text);
				else if (cellParts) cellParts.push(text);
				else lineParts.push(text);
			}
			continue;
		}
		if (token.startsWith("<!--") || token.startsWith("<!") || token.startsWith("<?")) continue;
		const closing = token.startsWith("</");
		const inner = token.slice(closing ? 2 : 1, -1);
		const nameMatch = inner.match(/^\s*([A-Za-z][A-Za-z0-9-]*)/);
		if (!nameMatch) continue;
		const tag = nameMatch[1].toLowerCase();
		const attrs = inner.slice(nameMatch[0].length);
		const selfClosing = /\/\s*$/.test(attrs);

		if (closing) {
			if (skipStack.length) {
				const at = skipStack.lastIndexOf(tag);
				if (at >= 0) skipStack.length = at;
				continue;
			}
			if (tag === "a" && anchor) {
				if (collapse(anchor.text.join(" ")).toLowerCase() === nextLabel?.toLowerCase()) links.add(anchor.href);
				anchor = undefined;
			}
			if (tag === "table") finishTable();
			else if (tag === "tr") finishRow();
			else if (tag === "td" || tag === "th") finishCell();
			else if (tag === "caption") {
				if (captionParts && table) table.caption = collapse(captionParts.join(" "));
				captionParts = undefined;
			} else if (tag === "thead") inHead = false;
			else if (BLOCK_TAGS.has(tag) || tag === "button" || tag === "a") flushLine();
			continue;
		}

		if (skipStack.length) {
			if (!selfClosing && !VOID_TAGS.has(tag)) skipStack.push(tag);
			continue;
		}
		if (tag === "br") {
			if (cellParts) cellParts.push(" ");
			else if (!captionParts) flushLine();
			continue;
		}
		if (VOID_TAGS.has(tag)) continue;
		if (isExcluded(tag, attrs)) {
			if (!selfClosing) skipStack.push(tag);
			continue;
		}
		if (nextLabel && tag === "a" && !selfClosing) {
			anchor = { href: anchorHref(attrs.trimEnd()), text: [] };
		}
		if (tag === "table") {
			if (!table) {
				table = { caption: "", rows: [], merged: false };
				flushLine();
			}
			continue;
		}
		if (table) {
			if (tag === "caption" && !cellParts) captionParts = [];
			else if (tag === "thead") inHead = true;
			else if (tag === "tr") {
				finishRow();
				row = { cells: [], head: inHead };
				if (cellParts) cellParts = undefined;
			} else if ((tag === "td" || tag === "th") && row) {
				finishCell();
				const span = (name: string) => Number.parseInt(attribute(attrs, name) ?? "", 10);
				if (span("colspan") > 1 || span("rowspan") > 1) table.merged = true;
				cellParts = [];
				cellHead = tag === "th";
			}
			continue;
		}
		if (BLOCK_TAGS.has(tag)) flushLine();
	}
	finishTable();
	flushLine();
	return { lines, tables, links };
}

// --- Output fitting -----------------------------------------------------------

function serialized(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

// Shrink a scrubbed JSON value in place (it is a fresh copy): halve the largest array
// holding more than one item, else halve the longest string, else drop keys from the
// largest object. A single-item array falls through to shrink inside its lone record
// (dropping it whole would leave a zero-progress nextOffset for that same record);
// only with nothing shrinkable inside does the lone record itself go — shrinking from
// inside a lone record sets holder.partialRecord so no advancing nextOffset claims it
// complete. Returns false when nothing shrinkable remains; the envelope then fits or
// the value was a scalar.
function shrinkOnce(holder: { data: unknown; partialRecord?: boolean }): boolean {
	const root = holder.data;
	// True only while the root is a lone array record being cut from inside, never for a
	// complete-record prefix (root array halved above) or a non-array value.
	const insideLoneRecord = Array.isArray(root) && root.length === 1;
	if (Array.isArray(root)) {
		if (!root.length) return false;
		if (root.length > 1) {
			root.length = Math.floor(root.length / 2);
			return true;
		}
	}
	let largestArray: unknown[] | undefined;
	let longest: { parent: Record<string, unknown> | unknown[]; key: string | number; length: number } | undefined;
	let largestObject: Record<string, unknown> | undefined;
	const stack: unknown[] = [root];
	while (stack.length) {
		const node = stack.pop();
		if (Array.isArray(node)) {
			if (node.length && (!largestArray || node.length > largestArray.length)) largestArray = node;
			node.forEach((item, index) => {
				if (typeof item === "string" && (!longest || item.length > longest.length)) {
					longest = { parent: node, key: index, length: item.length };
				}
				stack.push(item);
			});
		} else if (node && typeof node === "object") {
			const record = node as Record<string, unknown>;
			if (!largestObject || Object.keys(record).length > Object.keys(largestObject).length) {
				largestObject = record;
			}
			for (const [key, entry] of Object.entries(record)) {
				if (typeof entry === "string" && (!longest || entry.length > longest.length)) {
					longest = { parent: record, key, length: entry.length };
				}
				stack.push(entry);
			}
		}
	}
	if (largestArray && largestArray.length > 1) {
		if (insideLoneRecord) holder.partialRecord = true;
		largestArray.length = Math.floor(largestArray.length / 2);
		return true;
	}
	if (longest && longest.length > 1) {
		if (insideLoneRecord) holder.partialRecord = true;
		const target = longest as { parent: Record<string, unknown> | unknown[]; key: string | number; length: number };
		const current = target.parent[target.key as never] as string;
		(target.parent as Record<string, unknown>)[target.key as string] =
			current.slice(0, Math.floor(current.length / 2));
		return true;
	}
	if (largestObject) {
		const keys = Object.keys(largestObject);
		if (!keys.length) return false;
		if (insideLoneRecord) holder.partialRecord = true;
		for (const key of keys.slice(Math.floor(keys.length / 2))) delete largestObject[key];
		return true;
	}
	if (Array.isArray(root) && root.length === 1) {
		root.length = 0;
		return true;
	}
	if (typeof root === "string" && root.length > 1) {
		holder.data = root.slice(0, Math.floor(root.length / 2));
		return true;
	}
	return false;
}

function fitJsonData(
	value: unknown,
	limit: number,
	make: (data: unknown, shrunk: boolean, partialRecord: boolean) => FetchResult,
): FetchResult {
	const holder: { data: unknown; partialRecord?: boolean } = { data: value };
	let result = make(holder.data, false, false);
	for (let guard = 0; guard < 200 && serialized(result) > limit && shrinkOnce(holder); guard++) {
		result = make(holder.data, true, holder.partialRecord === true);
	}
	return result;
}

// --- Transport ------------------------------------------------------------------

export type FetchTransport =
	| { status: number; contentType: string; link: string; body: Buffer; truncated: boolean }
	| { errorKind: "cancelled" | "timeout" | "failed" | "redirect" | "unauthenticated" | "http"; status?: number; location?: string };

// One GET over node:http(s): a fixed Accept chosen by the tool's format enum, identity
// encoding, the browser-context cookie header built by the caller, and no other headers.
// The page cannot override this transport. Non-2xx bodies are destroyed unread; byte and
// time bounds and caller cancellation destroy the request itself.
export function fetchSameOrigin(
	url: URL,
	cookieHeader: string | undefined,
	accept: string,
	signal: AbortSignal,
	timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<FetchTransport> {
	return new Promise(resolve => {
		let settled = false;
		let timedOut = false;
		const chunks: Buffer[] = [];
		let total = 0;
		const finish = (result: FetchTransport) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onAbort = () => {
			try { req.destroy(); } catch { /* already gone */ }
			finish({ errorKind: "cancelled" });
		};
		const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
		const req = transport(url, {
			method: "GET",
			agent: false,
			headers: {
				accept,
				"accept-encoding": "identity",
				"user-agent": "pi-blink",
				...(cookieHeader ? { cookie: cookieHeader } : {}),
			},
		});
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		req.setTimeout(timeoutMs, () => {
			timedOut = true;
			req.destroy();
		});
		req.on("error", () => {
			if (signal.aborted) finish({ errorKind: "cancelled" });
			else if (timedOut) finish({ errorKind: "timeout" });
			else finish({ errorKind: "failed" });
		});
		req.on("response", res => {
			const status = res.statusCode ?? 0;
			if (status >= 300 && status < 400) {
				const location = res.headers.location;
				res.destroy();
				finish({ errorKind: "redirect", status, ...(typeof location === "string" ? { location } : {}) });
				return;
			}
			if (status < 200 || status >= 300) {
				res.destroy();
				finish(status === 401 ? { errorKind: "unauthenticated", status } : { errorKind: "http", status });
				return;
			}
			const succeed = (truncated: boolean) => finish({
				status,
				contentType: String(res.headers["content-type"] ?? ""),
				link: String(res.headers.link ?? ""),
				body: Buffer.concat(chunks).subarray(0, total),
				truncated,
			});
			res.on("data", (chunk: Buffer) => {
				total += chunk.length;
				if (total > MAX_FETCH_BYTES) {
					req.destroy();
					res.destroy();
					succeed(true);
					return;
				}
				chunks.push(chunk);
			});
			res.on("end", () => succeed(false));
			res.on("error", () => {
				if (signal.aborted) finish({ errorKind: "cancelled" });
				else if (timedOut) finish({ errorKind: "timeout" });
				else finish({ errorKind: "failed" });
			});
		});
		req.end();
	});
}

// The slice of Playwright's APIRequestContext this transport uses. browser.ts passes a
// bound wrapper around context.request.get; the page itself is never involved, so page
// scripts cannot override fetch, read the headers, or inject code through this path.
export type FetchBrowserRequest = (
	url: string,
	options: { headers: Record<string, string>; maxRedirects: number; timeout: number; failOnStatusCode: boolean },
) => Promise<{
	status(): number;
	headers(): Record<string, string>;
	body(): Promise<Buffer>;
}>;

function headerValue(headers: Record<string, string>, name: string): string {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === name) return value;
	}
	return "";
}

// One GET through the Playwright browser context (transport "browser"): the context's own
// request API sends its signed-in cookies itself, redirects are left unfollowed
// (maxRedirects 0) for the caller's loop, and non-2xx bodies are never read. A 2xx body is
// sliced to MAX_FETCH_BYTES after download (Playwright buffers it; the bound still caps what
// is retained/returned). Caller cancellation races the await so a slow hop reports cancelled
// promptly instead of at timeout. shortcut: the underlying Playwright request is not aborted
// on a lost race, only bounded by timeoutMs; upgrade if Playwright exposes request signals.
export async function fetchBrowserContextSameOrigin(
	request: FetchBrowserRequest,
	url: URL,
	accept: string,
	signal: AbortSignal,
	timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<FetchTransport> {
	if (signal.aborted) return { errorKind: "cancelled" };
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(new Error("fetch aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const race = <T>(work: Promise<T>): Promise<T> => Promise.race([work, aborted]);
	try {
		const response = await race(request(url.href, {
			headers: { accept, "accept-encoding": "identity", "user-agent": "pi-blink" },
			maxRedirects: 0,
			timeout: timeoutMs,
			failOnStatusCode: false,
		}));
		if (signal.aborted) return { errorKind: "cancelled" };
		const status = response.status();
		const headers = response.headers();
		if (status >= 300 && status < 400) {
			const location = headerValue(headers, "location");
			return { errorKind: "redirect", status, ...(location ? { location } : {}) };
		}
		if (status < 200 || status >= 300) {
			return status === 401 ? { errorKind: "unauthenticated", status } : { errorKind: "http", status };
		}
		const body = await race(response.body());
		if (signal.aborted) return { errorKind: "cancelled" };
		const truncated = body.length > MAX_FETCH_BYTES;
		return {
			status,
			contentType: headerValue(headers, "content-type"),
			link: headerValue(headers, "link"),
			body: truncated ? body.subarray(0, MAX_FETCH_BYTES) : body,
			truncated,
		};
	} catch (error) {
		if (signal.aborted) return { errorKind: "cancelled" };
		const message = error instanceof Error ? error.message : "";
		return { errorKind: /timeout/i.test(message) ? "timeout" : "failed" };
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

// Accept header fixed by the requested format enum (never by model-supplied headers).
export function fetchAccept(request: FetchRequest): string {
	switch (request.format) {
		case "json": return "application/json";
		case "html": return "text/html, application/xhtml+xml;q=0.8";
		case "text": return "text/plain";
		default: return "application/json, text/html;q=0.8, text/plain;q=0.5, */*;q=0.1";
	}
}

// --- Result building --------------------------------------------------------------

type SuccessfulTransport = Extract<FetchTransport, { status: number }>;

function resolvedFormat(request: FetchRequest, contentType: string, bodyText: string):
	"json" | "html" | "text" | undefined {
	const base = contentType.split(";")[0].trim().toLowerCase();
	const isJson = base === "application/json" || base.endsWith("+json");
	const isHtml = base === "text/html" || base === "application/xhtml+xml";
	const isText = base === "text/plain";
	const wanted = request.format ?? "auto";
	if (wanted === "json") return isJson ? "json" : undefined;
	if (wanted === "html") return isHtml ? "html" : undefined;
	if (wanted === "text") return isText ? "text" : undefined;
	if (isJson) return "json";
	if (isHtml) return "html";
	if (isText) return "text";
	if (base) return undefined;
	const first = bodyText.trimStart()[0];
	if (first === "{" || first === "[") return "json";
	if (first === "<") return "html";
	return "text";
}

// Turn one successful transport result into the bounded model-facing result. Anything
// the server said in error bodies or headers beyond content-type/link never reaches here.
// chain is the caller's per-hop record including this final hop; without one a one-hop
// chain is synthesized. offset/limit misuse and format/JSON errors return no payload;
// the caller attaches chain/effectiveUrl/status to those errors.
export function buildFetchResult(
	request: FetchRequest,
	url: URL,
	transport: SuccessfulTransport,
	chain?: FetchHop[],
	nextLabel?: string,
): FetchResult {
	const limit = resolveOutputLimit();
	const bodyText = transport.body.toString("utf8");
	const format = resolvedFormat(request, transport.contentType, bodyText);
	if (!format) return { error: "Fetched response was not in the requested format." };
	if (request.mode && format !== "html") {
		return { error: "Fetch mode text/tables applies only to HTML responses." };
	}
	if (request.path && format !== "json") {
		return { error: "Fetch path applies only to JSON responses." };
	}
	if ((request.rowQuery !== undefined || request.columns !== undefined) &&
		!(format === "html" && request.mode === "tables")) {
		return { error: "Fetch rowQuery/columns apply only to HTML tables." };
	}
	if ((request.fields?.length || request.preview) && format !== "json") {
		return { error: "Fetch fields/preview apply only to JSON responses." };
	}
	if (request.fields?.length && request.preview) {
		return { error: "Fetch fields and preview cannot be combined." };
	}
	const effectiveUrl = sanitizeFetchUrl(url);
	const base = {
		outcome: "fetched" as const,
		origin: url.origin,
		status: transport.status,
		format,
		effectiveUrl,
		chain: chain ?? [{ url: effectiveUrl, status: transport.status }],
	};
	const hasWindow = request.offset !== undefined || request.limit !== undefined;
	const sliceError = hasWindow && format !== "html" && format !== "json"
		? { error: "Fetch offset/limit apply only to JSON arrays or HTML tables." } : undefined;
	if (sliceError) return sliceError;
	if (request.preview && hasWindow) {
		return { error: "Fetch preview cannot be combined with offset/limit." };
	}

	if (format === "json") {
		const linkNext = nextFromLinkHeader(transport.link, url);
		if (transport.truncated) {
			return {
				...base,
				truncated: true,
				partial: true,
				...(linkNext ? { next: linkNext } : {}),
			};
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(bodyText);
		} catch {
			return { error: "Fetched response was not valid JSON." };
		}
		const navigated = navigateJson(parsed, request.path);
		if (!navigated.found) return { error: missingPathError(parsed, request.path) };
		// Preview returns only the bounded shape (never values); a sensitive ancestor
		// falls through to the redacted path below so nothing under it is described.
		if (request.preview && !navigated.sensitive) {
			const shape = previewShape(navigated.value, 0, { nodes: 0 });
			const { next, moreWithoutNext } = findNext(parsed, navigated.value, transport.link, url);
			return fitJsonData(shape, limit, (data, shrunk) => ({
				...base,
				truncated: shrunk,
				partial: shrunk || moreWithoutNext || next !== undefined,
				data,
				...(next ? { next } : {}),
			}));
		}
		if (request.fields?.length && !navigated.sensitive &&
			(navigated.value === null || typeof navigated.value !== "object")) {
			return { error: "Fetch fields apply only to JSON objects or arrays." };
		}
		const state = { redacted: 0, depthTruncated: false };
		const scrubbed = navigated.sensitive ? "[redacted]" : scrubValue(navigated.value, 0, state);
		if (navigated.sensitive) state.redacted += 1;
		if (hasWindow && !Array.isArray(navigated.value)) {
			return { error: "Fetch offset/limit apply only to JSON arrays or HTML tables." };
		}
		const offset = request.offset ?? 0;
		const total = Array.isArray(navigated.value) ? navigated.value.length : undefined;
		const sliced = Array.isArray(scrubbed) && total !== undefined
			? scrubbed.slice(offset, request.limit !== undefined ? offset + request.limit : undefined)
			: scrubbed;
		// Fields project per record after path, scrubbing and the window slice
		// (the scrubbed sliced value), before output fitting; a sensitive ancestor stays fully redacted.
		const projected = request.fields?.length && !navigated.sensitive
			? projectFields(sliced, request.fields)
			: sliced;
		const { next, moreWithoutNext } = findNext(parsed, navigated.value, transport.link, url);
		const extraPartial = state.depthTruncated || moreWithoutNext || next !== undefined;
		return fitJsonData(projected, limit, (data, shrunk, partialRecord) => {
			const returned = Array.isArray(data) ? data.length : undefined;
			// A lone record shortened from inside is incomplete: no advancing nextOffset past it.
			const nextOffset = !partialRecord && total !== undefined && returned !== undefined && returned > 0 && offset + returned < total
				? offset + returned : undefined;
			return {
			...base,
			truncated: shrunk,
			partial: shrunk || partialRecord || extraPartial || nextOffset !== undefined,
			data,
			...(next ? { next } : {}),
			...(nextOffset !== undefined ? { nextOffset } : {}),
			...(partialRecord ? { partialRecord: true as const } : {}),
			...(state.redacted ? { redacted: state.redacted } : {}),
			};
		});
	}

	if (format === "html") {
		const mode = request.mode ?? "text";
		const state = { redacted: 0 };
		const parsedHtml = parseHtml(bodyText, nextLabel);
		// Never substitute a Link header or silently rewrite a sensitive destination.
		const { next: headerNext, moreWithoutNext } = findNext(undefined, undefined, nextLabel ? undefined : transport.link, url);
		let next = headerNext;
		if (nextLabel && parsedHtml.links.size) {
			const [href] = parsedHtml.links;
			next = cleanNext(href, url);
			if (parsedHtml.links.size !== 1 || !next || new URL(href, url).href !== new URL(next, url).href) {
				return { error: "Pagination link is unsafe or ambiguous. Stopped before following it." };
			}
		}
		let truncated = transport.truncated || moreWithoutNext;
		if (mode === "text") {
			if (hasWindow) return { error: "Fetch offset/limit apply only to JSON arrays or HTML tables." };
			const query = request.query?.toLowerCase();
			const lines = parsedHtml.lines.map(line => scrubString(line, state))
				.filter(line => !query || line.toLowerCase().includes(query));
			let text = lines.join("\n");
			let result: FetchResult = {
				...base,
				truncated,
				partial: truncated || next !== undefined,
				text,
				...(next ? { next } : {}),
				...(state.redacted ? { redacted: state.redacted } : {}),
			};
			while (serialized(result) > limit) {
				if (lines.length > 1) {
					lines.length = Math.max(1, Math.floor(lines.length / 2));
					text = lines.join("\n");
				} else if (text.length > 1) {
					text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
				} else break;
				truncated = true;
				result = {
					...base,
					truncated,
					partial: true,
					text,
					...(next ? { next } : {}),
					...(state.redacted ? { redacted: state.redacted } : {}),
				};
			}
			return result;
		}
		// Scrub cell by cell, then filter and project BEFORE offset/limit slicing and output
		// fitting, so a late matching row is inside the window and unselected bulk cells
		// never consume the output budget. The query matches sanitized cells only (hidden
		// markup was already dropped by the parser and secrets are already scrubbed, so
		// neither can match), in any column, before projection; headings are not matched.
		// Columns are 0-based indices in the caller's order; a missing heading/cell pads
		// "", while a table with no headings keeps headings absent ([]).
		const needle = request.rowQuery?.replace(/\s+/g, " ").trim().toLowerCase() || undefined;
		const selected = request.columns;
		const filterEmptied = new Set<FetchTable>();
		const allTables: FetchTable[] = [];
		for (const table of parsedHtml.tables) {
			const headings = table.headings.map(heading => scrubString(heading, state));
			const caption = table.caption !== undefined ? scrubString(table.caption, state) : undefined;
			const cells = table.rows.map(row => row.map(cell => scrubString(cell, state)));
			const matched = needle
				? cells.filter(row => row.some(cell => cell.toLowerCase().includes(needle)))
				: cells;
			if (needle && !matched.length && cells.length && !headings.length && !caption) continue;
			const projected = selected ? matched.map(row => selected.map(index => row[index] ?? "")) : matched;
			const built: FetchTable = {
				...(caption !== undefined ? { caption } : {}),
				headings: selected && headings.length ? selected.map(index => headings[index] ?? "") : headings,
				rows: projected.map(row => row.join(" | ")),
				mergedCells: table.mergedCells,
			};
			// A query that empties a headed/captioned table keeps that context (rows [])
			// instead of making the table indistinguishable from a page with no tables.
			if (needle && !matched.length && cells.length) filterEmptied.add(built);
			allTables.push(built);
		}
		// offset/limit slice one flattened stream of the filtered rows across tables in
		// source order, so a single nextOffset cursor pages through every table's rows.
		const offset = request.offset ?? 0;
		const totalRows = allTables.reduce((sum, table) => sum + table.rows.length, 0);
		let tables = allTables;
		if (hasWindow) {
			let skip = offset;
			let room = request.limit ?? Number.POSITIVE_INFINITY;
			tables = [];
			for (const table of allTables) {
				if (filterEmptied.has(table)) {
					tables.push(table);
					continue;
				}
				const start = Math.min(skip, table.rows.length);
				skip -= start;
				const rows = table.rows.slice(start, start + room);
				room -= rows.length;
				if (rows.length) tables.push({ ...table, rows });
				if (room <= 0) break;
			}
		}
		const windowNextOffset = (): number | undefined => {
			if (transport.truncated) return undefined;
			const returned = tables.reduce((sum, table) => sum + table.rows.length, 0);
			return returned > 0 && offset + returned < totalRows ? offset + returned : undefined;
		};
		let result: FetchResult = {
			...base,
			truncated,
			partial: truncated || next !== undefined || windowNextOffset() !== undefined,
			tables,
			...(next ? { next } : {}),
			...(windowNextOffset() !== undefined ? { nextOffset: windowNextOffset() } : {}),
			...(state.redacted ? { redacted: state.redacted } : {}),
		};
		for (let guard = 0; serialized(result) > limit && guard < 200; guard++) {
			const withRows = [...tables].reverse().find(table => table.rows.length);
			if (withRows) {
				withRows.rows.length = Math.max(0, Math.floor(withRows.rows.length / 2));
			} else if (tables.length) {
				tables.pop();
			} else break;
			truncated = true;
			result = {
				...base,
				truncated,
				partial: true,
				tables,
				...(next ? { next } : {}),
				...(windowNextOffset() !== undefined ? { nextOffset: windowNextOffset() } : {}),
				...(state.redacted ? { redacted: state.redacted } : {}),
			};
		}
		return result;
	}

	// Plain text: scrub URL-like tokens and credential strings, then fit by halving.
	const state = { redacted: 0 };
	let text = scrubString(bodyText, state);
	let truncated = transport.truncated;
	let result: FetchResult = {
		...base,
		truncated,
		partial: truncated,
		text,
		...(state.redacted ? { redacted: state.redacted } : {}),
	};
	while (serialized(result) > limit && text.length > 1) {
		text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
		truncated = true;
		result = {
			...base,
			truncated,
			partial: true,
			text,
			...(state.redacted ? { redacted: state.redacted } : {}),
		};
	}
	return result;
}
