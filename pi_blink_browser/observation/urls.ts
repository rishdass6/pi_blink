/**
 * Purpose: Sanitize absolute URLs and scrub URLs echoed in visible text, shared by extraction and observation.
 * Only read content and extracted links honor None. Source and destination metadata stay sanitized.
 * Role: ./extract.ts sanitizes link hrefs and the source URL and scrubs extracted text/labels;
 * ./observe.ts scrubs snapshot text and stored target labels. This file imports nothing from either,
 * so neither needs to import the other for URL rules (no cycle).
 * Flow: Keep only http(s) URLs with a host, no credentials, query or hash, redacting secret-looking
 * path segments. For visible text, rewrite each URL-like token the same way, or drop it to
 * "[redacted]" when it cannot be kept; plain domains, prices and prose without a URL path stay as-is.
 * An optional mask (typed-value redaction) runs first and again on each sanitized URL.
 */

import { getRedaction } from "../config.js";

// A segment is secret-bearing when its predecessor names a credential flow (reset/token/session/...),
// when the segment itself is token-like, or when a keyword carries a value (session=<value>, token-<value>).
const SECRET_WORDS = new Set([
	"reset", "token", "tokens", "session", "sessions", "auth", "authenticate", "authentication",
	"password", "passwd", "secret", "secrets", "credential", "credentials", "verify", "verification",
	"confirm", "confirmation", "invite", "invitation", "unlock", "magic", "otp", "totp", "mfa", "code",
	"key", "keys", "signature", "signed", "sig", "apikey", "activation", "activate", "redeem", "claim",
	"cookie", "cookies", "totp", "jwt", "authorization", "recovery", "recover", "callback", "oauth", "sso", "pin", "passcode", "access", "private", "bearer", "authenticator",
]);
// Compound predecessors (sessionid, authtoken, resetpassword) count; mere prefixes (author) do not:
// a keyword must be followed by a known suffix, a separator, or the end of the segment.
const SECRET_CONTEXT = /(?:^|[^a-z0-9])(?:session|token|secret|password|passwd|credential|signature|auth|reset|verify|confirm|invite|unlock|magic|apikey|api-key)(?:id|ids|key|keys|token|session|password|secret|reset|email|phone|code|otp|auth)?(?:[^a-z0-9]+|$)/;
// Structural page names are not values, even after a keyword segment (/auth/login, /password/reset).
const PAGE_WORDS = new Set([...SECRET_WORDS, "login", "logout", "signup", "signin", "register", "settings", "dashboard", "home", "index", "main", "profile", "account", "welcome", "start", "finish", "done", "success", "error", "complete", "completed", "new", "edit", "view", "list", "details", "overview", "refresh"]);

function decodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function segmentWords(text: string): string[] {
	return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function segmentIsSecret(segment: string, previous: string): boolean {
	const decoded = decodeSegment(segment);
	if (!decoded || decoded.toLowerCase().includes("[redacted]")) return false;
	const onlyWord = segmentWords(decoded);
	if (onlyWord.length === 1 && PAGE_WORDS.has(onlyWord[0]) && decoded.toLowerCase() === onlyWord[0]) return false;
	const prev = decodeSegment(previous).toLowerCase();
	if (prev && (SECRET_CONTEXT.test(prev) || segmentWords(prev).some(word => SECRET_WORDS.has(word)))) return true;
	if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(decoded)) return true;
	if (/^[0-9a-f]{32,}$/i.test(decoded)) return true;
	if (decoded.length >= 32 && /^[A-Za-z0-9_-]+$/.test(decoded) && /[A-Za-z]/.test(decoded) && /\d/.test(decoded)) return true;
	if (decoded.length >= 16 && /token|secret|password|passwd|session|auth|apikey|api-key|signature|credential/i.test(decoded)) return true;
	const lower = decoded.toLowerCase();
	const carried = lower.match(/(?:^|[^a-z0-9])(?:session|token|secret|password|passwd|credential|signature|auth|reset|verify|confirm|invite|unlock|magic|apikey|api-key)(?:id|ids|key|keys)?[^a-z0-9]+([a-z0-9]+)/);
	if (carried && carried[1].length >= 3 && !SECRET_WORDS.has(carried[1])) return true;
	const words = segmentWords(decoded);
	const at = words.findIndex(word => SECRET_WORDS.has(word));
	const next = at >= 0 ? words[at + 1] : undefined;
	return next !== undefined && !SECRET_WORDS.has(next) && next.length >= 3;
}

// Keep only http(s) URLs with a host, no credentials, query or hash. exact is false whenever
// anything was stripped, masked here, or already masked upstream (a [redacted] segment arrives encoded).
export function sanitizeUrl(raw: string): { url: string; exact: boolean } | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host || url.username || url.password) return undefined;
	let exact = !url.search && !url.hash && !/[?#]/.test(raw);
	const segments: string[] = [];
	let previous = "";
	for (const segment of url.pathname.split("/")) {
		if (decodeSegment(segment).toLowerCase().includes("[redacted]")) exact = false;
		if (segment && segmentIsSecret(segment, previous)) {
			exact = false;
			segments.push("[redacted]");
		} else {
			segments.push(segment);
		}
		if (segment) previous = segment;
	}
	const joined = `${url.origin}${segments.join("/") || "/"}`;
	const built = joined.replace(/%5bredacted%5d/gi, "[redacted]");
	if (built !== joined) exact = false;
	return { url: built, exact };
}

// Query params an extracted link may keep: pagination/sort keys with a short plain
// token, or any non-sensitive key whose value is purely numeric (for example a
// numeric ou). Secret-bearing keys and every other (unknown) value are dropped;
// the caller reports exact:false whenever anything was dropped.
const SAFE_TOKEN_QUERY_KEYS = new Set([
	"page", "p", "pg", "offset", "limit", "perpage", "pagesize", "start", "sort", "order", "dir",
]);

function queryKeyIsSensitive(key: string): boolean {
	const words = segmentWords(key);
	const compact = words.join("");
	if (compact.includes("apikey") || compact.includes("privatekey")) return true;
	if (["tokencount", "tokentype", "tokenexpiry", "tokensused"].includes(compact)) return false;
	return words.some(word => SECRET_WORDS.has(word));
}

// With masking enabled, like sanitizeUrl, but keeps the safe query params above so an extracted link
// stays navigable to the same page (pagination, a numeric ou, ...). Fragments
// never survive, secret-looking path segments are redacted, and exact is false
// whenever the result differs from the address without its fragment.
export function sanitizeLinkUrl(raw: string): { url: string; exact: boolean } | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host || url.username || url.password) return undefined;
	if (getRedaction() === "none") return { url: url.href, exact: true };
	const bare = new URL(url.href);
	bare.hash = "";
	bare.search = "";
	const base = sanitizeUrl(bare.href);
	if (!base) return undefined;
	const kept = new URLSearchParams();
	let dropped = raw.includes("#");
	let keptCount = 0;
	for (const [key, value] of url.searchParams) {
		const safeToken = SAFE_TOKEN_QUERY_KEYS.has(segmentWords(key).join(""));
		const keep = key !== "" && !queryKeyIsSensitive(key) && keptCount < 10 &&
			(/^\d{1,15}$/.test(value) ||
				(safeToken && /^[A-Za-z0-9_-]{1,32}$/.test(value) && !segmentIsSecret(value, key)));
		if (!keep) {
			dropped = true;
			continue;
		}
		kept.append(key, value);
		keptCount++;
	}
	const query = kept.toString();
	const built = query ? `${base.url}?${query}` : base.url;
	const withoutFragment = new URL(url.href);
	withoutFragment.hash = "";
	return { url: built, exact: !dropped && built === withoutFragment.href };
}

// Scheme (<=32 chars) and host labels (<=63, the DNS limit) are length-bounded so a long run
// of letters/dots cannot make the match backtrack at every offset; the path tail is a single
// greedy run and stays linear. Shortcut: schemes/host labels beyond those bounds are not
// matched as URLs; raise the bounds only if such URLs ever need scrubbing.
const URL_TOKEN = /(?:[a-z][a-z0-9+.-]{0,31}:\/\/[^\s<>"']+|\/\/[^\s<>"']+|www\.[^\s<>"']+|[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+(?:[/?#][^\s<>"']*)?)/gi;

// Visible prose and fetched strings may contain credentials even without an input field.
const jwt = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const bearer = /\bbearer\s+[A-Za-z0-9._~+\/-]+=*\b/gi;
const credential = /\b((?:password|passwd|passcode|(?:access|refresh|auth|id)[ _-]?token|token|session(?:[ _-]?(?:id|cookie))?|api[ _-]?key|(?:mfa|otp|totp|verification)(?:[ _-]?code)?)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/gi;
const oneTimeCode = /\b((?:MFA|OTP|TOTP|verification|one[- ]time)(?:\s+(?:code|password))?\s+(?:is\s+)?)(?:\d[ -]?){3,9}\d\b/gi;
const cookie = /\b((?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi;

// Scrub raw URLs echoed in visible text/labels the same way link hrefs are sanitized:
// credentials and non-web schemes drop the whole token, query/hash/secret segments are stripped.
// A bare dotted word (Example.com, 3.14, e.g.) with no path/query/fragment is left untouched,
// as is any token glued to a preceding word character, dot or @ (emails and word-internal text).
export function scrubVisibleUrls(text: string, mask: (text: string) => string = value => value): string {
	if (getRedaction() === "none") return text;
	const clean = (input: string): { url: string; exact: boolean } | undefined => {
		const sanitized = sanitizeUrl(input);
		if (!sanitized) return undefined;
		const url = mask(sanitized.url);
		return { url, exact: sanitized.exact && url === sanitized.url };
	};
	return mask(text).replace(jwt, "[redacted]").replace(bearer, "Bearer [redacted]").replace(URL_TOKEN, (token: string, offset: number, whole: string) => {
		if (offset > 0 && /[A-Za-z0-9.@_%+]/.test(whole[offset - 1])) return token;
		// Trailing sentence/bracket punctuation belongs to the prose, not the URL: peel it by
		// moving the end index (counts taken once, so a long trailing run stays linear).
		let end = token.length;
		while (end > 0 && /[.,;:!?]/.test(token[end - 1])) end--;
		let openParens = 0;
		let closeParens = 0;
		let openBrackets = 0;
		let closeBrackets = 0;
		for (let i = 0; i < end; i++) {
			const ch = token[i];
			if (ch === "(") openParens++;
			else if (ch === ")") closeParens++;
			else if (ch === "[") openBrackets++;
			else if (ch === "]") closeBrackets++;
		}
		while (end > 0 && token[end - 1] === ")" && closeParens > openParens) { end--; closeParens--; }
		while (end > 0 && token[end - 1] === "]" && closeBrackets > openBrackets) { end--; closeBrackets--; }
		const core = token.slice(0, end);
		const trail = token.slice(end);
		let candidate: string;
		if (core.startsWith("//")) candidate = `https:${core}`;
		else if (/^www\./i.test(core)) candidate = `https://${core}`;
		else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(core)) candidate = core;
		else {
			if (!/[/?#@]/.test(core)) return token;
			candidate = `https://${core}`;
		}
		const cleaned = clean(candidate);
		if (!cleaned) return `[redacted]${trail}`;
		return `${cleaned.exact ? core : cleaned.url}${trail}`;
	}).replace(cookie, "$1[redacted]").replace(oneTimeCode, "$1[redacted]").replace(credential, "$1[redacted]");
}
