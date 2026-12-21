/**
 * Purpose: Keep explicit user-approved saved sites and reserve private capture files.
 * Role: ./browser.ts calls this for blink_sites persistence and blink_capture destinations.
 * Flow: Validate a landing URL to a safe origin plus path (no credentials/token-like
 * segments/query/fragment), validate an optional display name and an explicitly supplied
 * same-origin entry URL (a safe path, or an HTTPS SAML initiate-login URL whose target is
 * that dashboard path), load or save ~/.pi/blink/sites.json atomically, and reserve a
 * uniquely named exclusive file under ~/.pi/blink/exports/. A saved site is never
 * authenticated proof and is opened only when explicitly requested; no history or redirect
 * is ever read to invent an entry URL.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeUrl } from "../observation/urls.js";
import type { SiteInfo, SitesRequest } from "../types.js";

// Bounds and safe error text. A malformed or unsafe saved file is never shown in full,
// never overwritten, and blocks saves until the user fixes or removes it (as in ../config.ts).
const MAX_SITES = 100;
const MAX_SITES_BYTES = 65_536;
const MAX_URL_CHARS = 2_048;
const MAX_NAME_CHARS = 100;
const SAML_SUFFIX = "/saml/initiate-login";
const MALFORMED = "Saved pi_blink sites are malformed or unsafe; nothing was changed. Fix or remove ~/.pi/blink/sites.json.";
const SAVE_ERROR = "Could not save pi_blink sites safely. Nothing was changed.";
const EXPORT_ERROR = "Could not prepare a private local export file. Nothing was saved.";
const BOOKMARK_URL_ERROR =
	"Use a safe HTTP(S) landing URL with an origin and path only: no credentials, no token-like path segments, no query or fragment.";
const BOOKMARK_NAME_ERROR = "Use a site name of 1 to 100 characters with no control characters.";
const ENTRY_URL_ERROR =
	"Use a same-origin entry path with no query, or a same-origin HTTPS SAML initiate-login entry URL with only entityId and a target matching the dashboard path.";

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function sitesDir(): string {
	return join(homedir(), ".pi", "blink");
}

function sitesDirChain(): string[] {
	return [join(homedir(), ".pi"), sitesDir()];
}

// The fixed saved-sites file, resolved fresh from homedir() so a HOME set before use is honored.
export function blinkSitesPath(): string {
	return join(sitesDir(), "sites.json");
}

// The private fixed directory capture files are reserved in; callers never choose a path.
export function blinkExportsPath(): string {
	return join(sitesDir(), "exports");
}

function siteIdFor(url: string): string {
	return `site-${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;
}

// Validate one landing URL to its stored form: safe origin plus pathname only.
// sanitizeUrl must keep it exact, so credentials, queries, fragments and secret-looking
// segments (which it would redact) reject the whole URL instead of being silently stripped.
export function parseSiteUrl(input: unknown): { url: string; origin: string } | { error: string } {
	if (typeof input !== "string" || !input || input.length > MAX_URL_CHARS || /[\s\u0000-\u001f\u007f-\u009f]/.test(input)) {
		return { error: BOOKMARK_URL_ERROR };
	}
	const parsed = URL.parse(input);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host ||
		parsed.username || parsed.password || parsed.search || parsed.hash) {
		return { error: BOOKMARK_URL_ERROR };
	}
	const sanitized = sanitizeUrl(parsed.href);
	if (!sanitized || !sanitized.exact || sanitized.url.includes("[redacted]")) {
		return { error: BOOKMARK_URL_ERROR };
	}
	return { url: sanitized.url, origin: parsed.origin };
}

// Build one saved-site record for an already validated landing URL.
export function makeSite(url: string): SiteInfo {
	return { id: siteIdFor(url), url, origin: URL.parse(url)!.origin };
}

// Bookmarks: the dashboard url stays canonical via parseSiteUrl/makeSite. An entry URL is
// accepted only when explicitly supplied here: a same-origin safe path, or (below) a strict
// HTTPS SAML initiate-login URL. Nothing is derived from redirects or browsing history.

// Reject raw entry paths whose encoding changes meaning: structural or control escapes,
// encoded or literal dot segments, empty interior segments, and path parameters.
function hasAmbiguousEntryPath(rawPath: string): boolean {
	if (!rawPath) return false;
	const segments = rawPath.split("/");
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];
		if (!segment) {
			if (index !== 0 && index !== segments.length - 1) return true;
			continue;
		}
		if (segment.includes(";") || /%(?![0-9a-fA-F]{2})/.test(segment) || /%(?:2f|5c|3f|23)/i.test(segment)) return true;
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return true;
		}
		if (decoded === "." || decoded === ".." || /[/\\\u0000-\u001f\u007f-\u009f?#]/.test(decoded)) return true;
		if (/%(?:2f|5c|3f|23|2e|25|0[0-9a-f]|1[0-9a-f]|7f)/i.test(decoded)) return true;
	}
	return false;
}

function rawEntryPath(input: string, relative: boolean): string | undefined {
	const end = input.search(/[?#]/);
	const beforeQuery = end === -1 ? input : input.slice(0, end);
	if (relative) return beforeQuery;
	const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(beforeQuery)?.[0];
	return authority ? beforeQuery.slice(authority.length) : undefined;
}

// Validate one explicitly supplied entry URL against its dashboard (same origin only).
// A plain entry is a safe path with no query. A SAML entry must be HTTPS, end in
// /saml/initiate-login, and carry exactly entityId (a clean canonical HTTPS URL with no
// credentials, query, fragment or secret-looking path) and target (decoding to this
// dashboard path); any other query, duplicate or extra key rejects the whole entry.
function parseEntryUrl(input: unknown, dashboard: { url: string; origin: string }): { entryUrl: string } | { error: string } {
	if (typeof input !== "string" || !input || input.length > MAX_URL_CHARS ||
		/[\s\u0000-\u001f\u007f-\u009f\\]/.test(input) || input.includes("#")) {
		return { error: ENTRY_URL_ERROR };
	}
	const relative = input.startsWith("/");
	if (relative && input.startsWith("//")) return { error: ENTRY_URL_ERROR };
	let parsed: URL | null = null;
	if (relative) {
		try {
			parsed = new URL(input, dashboard.origin);
		} catch {
			return { error: ENTRY_URL_ERROR };
		}
	} else {
		if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) return { error: ENTRY_URL_ERROR };
		parsed = URL.parse(input);
	}
	if (!parsed?.host || parsed.username || parsed.password || parsed.origin !== dashboard.origin || parsed.hash ||
		(input.includes("?") && !parsed.search)) {
		return { error: ENTRY_URL_ERROR };
	}
	const rawPath = rawEntryPath(input, relative);
	if (rawPath === undefined || hasAmbiguousEntryPath(rawPath)) return { error: ENTRY_URL_ERROR };
	const samlPath = parsed.pathname.endsWith(SAML_SUFFIX);
	if (!samlPath && !parsed.search) {
		const checked = parseSiteUrl(parsed.href);
		return "error" in checked || checked.origin !== dashboard.origin ? { error: ENTRY_URL_ERROR } : { entryUrl: checked.url };
	}
	if (parsed.protocol !== "https:" || !samlPath || !parsed.search) return { error: ENTRY_URL_ERROR };
	// The fixed saml/initiate-login tail is structural, not secret; everything before it
	// must still pass the normal landing-path rules (so /auth/saml/... passes, a token
	// segment before it does not).
	const prefix = parsed.pathname.slice(0, -SAML_SUFFIX.length) || "/";
	if ("error" in parseSiteUrl(`${parsed.origin}${prefix}`)) return { error: ENTRY_URL_ERROR };
	const rawQuery = parsed.search.slice(1);
	if (!rawQuery || rawQuery.includes("+") || rawQuery.includes(";") || /%(?![0-9a-fA-F]{2})/.test(rawQuery)) {
		return { error: ENTRY_URL_ERROR };
	}
	const rawValues = new Map<string, string>();
	for (const part of rawQuery.split("&")) {
		const eq = part.indexOf("=");
		const key = eq > 0 ? part.slice(0, eq) : "";
		const value = eq > 0 ? part.slice(eq + 1) : "";
		if ((key !== "entityId" && key !== "target") || !value || rawValues.has(key)) return { error: ENTRY_URL_ERROR };
		rawValues.set(key, value);
	}
	if (rawValues.size !== 2) return { error: ENTRY_URL_ERROR };
	const entityRaw = rawValues.get("entityId")!;
	const targetRaw = rawValues.get("target")!;
	// A literal-scheme entityId with escaped separators mixes encodings ambiguously; a
	// fully escaped entityId is fine because it decodes to the clean URL checked below.
	if (entityRaw.includes("://") && /%(?:2f|5c|3a|40)/i.test(entityRaw)) return { error: ENTRY_URL_ERROR };
	let entityId: string;
	let target: string;
	try {
		entityId = decodeURIComponent(entityRaw);
		target = decodeURIComponent(targetRaw);
	} catch {
		return { error: ENTRY_URL_ERROR };
	}
	// Never let a dashboard path double as an external or double-encoded redirect.
	if (target !== new URL(dashboard.url).pathname || !target.startsWith("/") ||
		target.includes("//") || /[%\\?#;]/.test(target) || hasAmbiguousEntryPath(target)) return { error: ENTRY_URL_ERROR };
	if (/%/.test(entityId) || /[\s\u0000-\u001f\u007f-\u009f\\?#;]/.test(entityId)) return { error: ENTRY_URL_ERROR };
	const entity = URL.parse(entityId);
	if (!entity || entity.protocol !== "https:" || !entity.host || entity.username || entity.password || entity.search || entity.hash ||
		entity.pathname.includes("//") || (entity.href !== entityId && entity.href !== `${entityId}/`)) {
		return { error: ENTRY_URL_ERROR };
	}
	const entityChecked = sanitizeUrl(entity.href);
	if (!entityChecked?.exact || entityChecked.url.includes("[redacted]")) return { error: ENTRY_URL_ERROR };
	return { entryUrl: parsed.href };
}

// Canonicalize one bookmark: dashboard via parseSiteUrl, optional trimmed display name,
// and optional explicitly supplied entry URL (see parseEntryUrl). Reuses makeSite.
export function parseBookmark(url: string, name?: unknown, entryUrl?: unknown): SiteInfo | { error: string } {
	const checked = parseSiteUrl(url);
	if ("error" in checked) return checked;
	let canonicalName: string | undefined;
	if (name !== undefined) {
		if (typeof name !== "string" || /[\u0000-\u001f\u007f-\u009f]/.test(name)) return { error: BOOKMARK_NAME_ERROR };
		canonicalName = name.trim();
		if (!canonicalName || canonicalName.length > MAX_NAME_CHARS || /:\/\/|[\u202a-\u202e\u2066-\u2069]/.test(canonicalName)) return { error: BOOKMARK_NAME_ERROR };
	}
	let canonicalEntryUrl: string | undefined;
	if (entryUrl !== undefined) {
		const checkedEntry = parseEntryUrl(entryUrl, checked);
		if ("error" in checkedEntry) return checkedEntry;
		canonicalEntryUrl = checkedEntry.entryUrl;
	}
	const site = makeSite(checked.url);
	if (canonicalName !== undefined) site.name = canonicalName;
	if (canonicalEntryUrl !== undefined) site.entryUrl = canonicalEntryUrl;
	return site;
}

// Parse an untrusted blink_sites request into a fresh, strictly typed request.
// This is the single sites-request validator: ./browser.ts re-runs it before any work.
export function parseSitesRequest(input: unknown): SitesRequest | { error: string } {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { error: "Unsupported sites action." };
	}
	const request = input as Record<string, unknown>;
	const keys = Object.keys(request);
	const validId = typeof request.id === "string" && /^site-[0-9a-f]{12}$/.test(request.id);
	switch (request.action) {
		case "list":
			return keys.length === 1 ? { action: "list" } : { error: "Unsupported sites action." };
		case "add": {
			if (keys.length === 2 && request.current === true) return { action: "add", current: true };
			// name/entryUrl are add-by-url only (never with current:true), validated by parseBookmark.
			if (typeof request.url === "string" &&
				keys.every(key => key === "action" || key === "url" || key === "name" || key === "entryUrl")) {
				const bookmark = parseBookmark(request.url, request.name, request.entryUrl);
				if ("error" in bookmark) return bookmark;
				return {
					action: "add", url: bookmark.url,
					...(bookmark.name !== undefined ? { name: bookmark.name } : {}),
					...(bookmark.entryUrl !== undefined ? { entryUrl: bookmark.entryUrl } : {}),
				};
			}
			return { error: "Add a site with a safe landing url (optional name and entryUrl), or current:true for the active page." };
		}
		case "remove":
		case "open":
			return keys.length === 2 && validId
				? { action: request.action, id: request.id as string }
				: { error: "Use a site id from blink_sites list." };
		default:
			return { error: "Unsupported sites action." };
	}
}

// Any existing link in the .pi/blink chain or the file itself makes the path unsafe to use.
function unsafeExistingPath(path: string, mustBeDir: boolean): boolean {
	try {
		const info = lstatSync(path);
		return info.isSymbolicLink() || (mustBeDir ? !info.isDirectory() : !info.isFile());
	} catch (error) {
		return errorCode(error) !== "ENOENT";
	}
}

// Load saved sites from disk (fresh each call, so saves by any caller are seen).
// A missing file is an empty list; a malformed or unsafe one blocks reads and saves alike.
export function loadSites(): { sites: SiteInfo[] } | { error: string } {
	for (const dir of sitesDirChain()) {
		try {
			lstatSync(dir);
		} catch (error) {
			if (errorCode(error) === "ENOENT") continue;
			return { error: MALFORMED };
		}
		if (unsafeExistingPath(dir, true)) return { error: MALFORMED };
	}
	const path = blinkSitesPath();
	let text: string;
	try {
		const info = lstatSync(path);
		if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SITES_BYTES) return { error: MALFORMED };
		text = readFileSync(path, "utf8");
	} catch (error) {
		return errorCode(error) === "ENOENT" ? { sites: [] } : { error: MALFORMED };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { error: MALFORMED };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: MALFORMED };
	const record = parsed as Record<string, unknown>;
	if (Object.keys(record).some(key => key !== "sites") || !Array.isArray(record.sites) ||
		record.sites.length > MAX_SITES) {
		return { error: MALFORMED };
	}
	const sites: SiteInfo[] = [];
	const seenIds = new Set<string>();
	const seenUrls = new Set<string>();
	for (const entry of record.sites) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { error: MALFORMED };
		const item = entry as Record<string, unknown>;
		// Old URL-only entries stay valid; name/entryUrl are optional and must be in the
		// exact canonical form parseBookmark produces, or the whole file is malformed.
		if (Object.keys(item).some(key => key !== "id" && key !== "url" && key !== "name" && key !== "entryUrl") ||
			typeof item.id !== "string" || typeof item.url !== "string" ||
			("name" in item && typeof item.name !== "string") || ("entryUrl" in item && typeof item.entryUrl !== "string")) {
			return { error: MALFORMED };
		}
		const site = parseBookmark(item.url, item.name, item.entryUrl);
		if ("error" in site || site.url !== item.url || site.name !== item.name || site.entryUrl !== item.entryUrl) return { error: MALFORMED };
		if (site.id !== item.id || seenIds.has(site.id) || seenUrls.has(site.url)) return { error: MALFORMED };
		seenIds.add(site.id);
		seenUrls.add(site.url);
		sites.push(site);
	}
	return { sites };
}

// Create the .pi/blink directories when a save is requested, refusing any link in the chain.
function ensureSitesDirs(): string | undefined {
	for (const dir of sitesDirChain()) {
		try {
			lstatSync(dir);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return SAVE_ERROR;
			try {
				mkdirSync(dir, { mode: 0o700 });
			} catch (mkdirError) {
				if ((mkdirError as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") return SAVE_ERROR;
			}
		}
		if (unsafeExistingPath(dir, true)) return SAVE_ERROR;
	}
	return undefined;
}

// Save the whole list via a fresh temp file renamed over sites.json, as ../config.ts does,
// so readers never see a half-written file and a failure keeps the previous list.
export function saveSites(sites: SiteInfo[]): string | undefined {
	if (sites.length > MAX_SITES) return SAVE_ERROR;
	// Only canonical bookmarks are written, so a saved file always reloads as written.
	for (const site of sites) {
		const bookmark = parseBookmark(site.url, site.name, site.entryUrl);
		if ("error" in bookmark || bookmark.id !== site.id || bookmark.url !== site.url || bookmark.origin !== site.origin ||
			bookmark.name !== site.name || bookmark.entryUrl !== site.entryUrl) return SAVE_ERROR;
	}
	const dirError = ensureSitesDirs();
	if (dirError) return dirError;
	const path = blinkSitesPath();
	if (unsafeExistingPath(path, false)) return SAVE_ERROR;
	const tempPath = join(sitesDir(), `.sites.json.${process.pid}.${randomUUID()}.tmp`);
	try {
		const text = `${JSON.stringify({
			sites: sites.map(site => ({
				id: site.id, url: site.url,
				...(site.name !== undefined ? { name: site.name } : {}),
				...(site.entryUrl !== undefined ? { entryUrl: site.entryUrl } : {}),
			})),
		}, null, 2)}\n`;
		if (Buffer.byteLength(text) > MAX_SITES_BYTES) return SAVE_ERROR;
		writeFileSync(tempPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
		if (unsafeExistingPath(path, false)) {
			rmSync(tempPath, { force: true });
			return SAVE_ERROR;
		}
		renameSync(tempPath, path);
	} catch {
		try {
			rmSync(tempPath, { force: true });
		} catch { /* nothing safe left to clean up */ }
		return SAVE_ERROR;
	}
	return undefined;
}

// Ensure the exports directory exists as a real directory, refusing any link in the chain.
function ensureExportsDir(): string | undefined {
	for (const dir of [...sitesDirChain(), blinkExportsPath()]) {
		try {
			lstatSync(dir);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return EXPORT_ERROR;
			try {
				mkdirSync(dir, { mode: 0o700 });
			} catch (mkdirError) {
				if ((mkdirError as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") return EXPORT_ERROR;
			}
		}
		if (unsafeExistingPath(dir, true)) return EXPORT_ERROR;
	}
	return undefined;
}

// Reserve one uniquely named capture file with an exclusive create, so the exact path
// shown for approval is the path later written. The caller closes the handle and, on any
// denial, cancellation or failure, removes the file it reserved with discardExport().
export async function reserveExport(format: "png" | "pdf"): Promise<{ path: string; handle: FileHandle } | { error: string }> {
	const dirError = ensureExportsDir();
	if (dirError) return { error: dirError };
	for (let attempt = 0; attempt < 5; attempt++) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const path = join(blinkExportsPath(), `blink-${stamp}-${randomUUID()}.${format}`);
		try {
			const handle = await open(path, "wx", 0o600);
			return { path, handle };
		} catch (error) {
			if (errorCode(error) !== "EEXIST") return { error: EXPORT_ERROR };
		}
	}
	return { error: EXPORT_ERROR };
}

// Close a reserved export handle and remove its file; safe to call more than once.
export async function discardExport(reserved: { path: string; handle: FileHandle }): Promise<void> {
	await reserved.handle.close().catch(() => undefined);
	await unlink(reserved.path).catch(() => undefined);
}
