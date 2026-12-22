/**
 * Purpose: Define the shared shapes of browser requests, results, tabs and control references.
 * Role: These types keep the tools in ./tools/, ./browser/browser.ts and the page helpers in agreement.
 * Flow: TypeScript checks how callers pass requests and return results. This file runs no code;
 * the receiving modules validate actual input at runtime.
 */
// Report navigation status and browser reuse, or a safe error. effectiveUrl is the
// scrubbed origin+path of the final page (query/fragment dropped, secret-looking
// segments redacted); exact is present and false only when scrubbing dropped or
// redacted something, so the address may differ from the page's exact URL.
export type OpenResult =
	| { outcome: "navigated"; status: number; reused: boolean; effectiveUrl?: string; exact?: boolean }
	| { outcome: "same-document"; status: null; reused: boolean; effectiveUrl?: string; exact?: boolean }
	| { error: string };

// Return compact text, the number of printed refs and whether any text was cut.
// frames/redacted appear only when the page embeds frames or masking hid text.
// omitted, when present, is a concise value-free reason part of the page was not
// shown or verified (unverified fields, an extraction fallback); refs never cover it.
export type ObserveResult =
	| {
		outcome: "observed"; snapshot: string; refs: number; truncated: boolean;
		effectiveUrl?: string; exact?: boolean; frames?: FrameInfo[]; redacted?: number; omitted?: string;
		// Query lookups only: how many control labels matched (0 is an explicit no-match).
		matches?: number;
	}
	| { error: string };

// Optional blink_observe view over the same snapshot path: controlsOnly keeps control,
// dialog and select-option lines without prose; ref inspects one existing public ref
// compactly (sibling refs preserved, stale refs rejected, field values never shown);
// query publishes only controls whose sanitized label matches (fresh refs replace the
// tab's, like controlsOnly). Views are mutually exclusive (browser.ts validates).
export type ObserveRequest = { controlsOnly?: boolean; ref?: string; query?: string };

// One embedded frame (never the main frame): sanitized origin, bounded name and whether
// its origin matches the main page. Cross-origin frames are readable only when named explicitly.
export type FrameInfo = { index: number; name?: string; origin?: string; accessible: boolean; selected?: boolean };

// Describe one action, its target, any text that should appear afterwards, the region that
// text must appear in ("main" or a named region/preview), a wait's minimum table rows, a
// standalone delay's bounded milliseconds (wait only, never combined with conditions),
// and a ref-less scroll's bounded signed vertical pixels (scroll only, with no ref).
export type ActionRequest = {
	action: "click" | "fill" | "select" | "scroll" | "hover" | "press" | "wait";
	ref?: string;
	value?: string;
	expectText?: string;
	region?: string;
	minRows?: number;
	minItems?: number;
	milliseconds?: number;
	pixels?: number;
};

// Optional standalone blink_act follow-up read, run on the same tab only after the
// single action succeeds: an observe view (ObserveRequest without ref, so it always
// publishes fresh refs) or an extract (type mirrors ExtractRequest.mode). It is not
// part of ActionRequest: grouped fields and blink_batch act steps never carry it,
// and ../browser/browser.ts validates it before dispatch, then strips it.
export type AfterRequest =
	| { mode: "observe"; controlsOnly?: boolean; query?: string }
	| { mode: "extract"; type: ExtractRequest["mode"]; maxChars?: number; section?: string; query?: string; region?: string; frame?: string; fields?: ExtractField[]; offset?: number };

export type StandaloneActionRequest = ActionRequest & { after?: AfterRequest };

// Map the public ID to the exact Playwright control and the label shown for approval.
export type Target = { ref: string; label: string };

// Ask Pi for approval and stop waiting when the caller cancels.
export type Confirm = (message: string, signal: AbortSignal) => Promise<boolean>;

// Distinguish sending an action from seeing the expected result. selection is only the
// bounded label of a verified native-select option: never an option value or typed text.
// rows is the populated data-row count a minRows wait actually saw. after, when a
// standalone after read ran, is that read's own result (marked untrusted) or its
// error alone: the action outcome/selection/rows above stay intact either way and
// the action is never replayed to retry the read.
export type AfterResult =
	| (Extract<ObserveResult, { outcome: "observed" }> & { untrustedPage: true })
	| (Extract<ExtractResult, { outcome: "extracted" }> & { untrustedPage: true })
	| { error: string };
export type ActionResult =
	| { outcome: "performed" | "verified"; selection?: string; rows?: number; after?: AfterResult }
	| { error: string; freshControls?: Extract<ObserveResult, { outcome: "observed" }>; untrustedPage?: true };

// One grouped fill/select entry: action is optional and inferred from the control
// (fillable text field or native dropdown) when omitted; only fill/select are allowed.
export type GroupField =
	| { ref: string; action: "fill"; value?: string }
	| { ref: string; action?: "select"; value: string };

// A grouped write replaces the single-action shape on blink_act only (never blink_batch):
// 1-8 distinct current refs on one tab, preflighted together under one approval.
export type GroupRequest = { fields: GroupField[] };

// One completed grouped field. Carries no typed value; selection is a verified select's
// bounded option label only, mirroring ActionResult.selection.
export type GroupFieldResult = { ref: string; action: "fill" | "select"; outcome: "performed"; selection?: string };

// All fields performed, or a stop (denial/cancel/stale/uncertainty/failure) with the
// fields completed before it listed in results and no values reported.
export type GroupActionResult =
	| { outcome: "grouped"; results: GroupFieldResult[] }
	| { error: string; results: GroupFieldResult[] };

// Request one tab operation. ./browser/browser.ts validates every field again at runtime.
export type TabRequest =
	| { action: "list" }
	| { action: "open"; url: string }
	| { action: "switch"; tabId: string }
	| { action: "close"; tabId: string };

// Show only a managed tab ID, its active flag and, for web pages, its safe origin
// plus scrubbed effectiveUrl (origin+path only; exact:false when scrubbing dropped
// or redacted part of the address). unsavedEdits is true only when a Blink
// fill/select was dispatched on the tab and no navigation has happened since: the
// work may be unsaved, never confirmed saved.
export type TabInfo = {
	tabId: string; active: boolean; origin?: string; effectiveUrl?: string; exact?: boolean; unsavedEdits?: boolean;
};

// Report the tab operation, or a sanitized error. A listed result also carries the
// saved cleanup policy (dashboard|close|keep from ../config.ts) so the model can apply
// it at task end without a separate discovery call; it never closes anything by itself.
export type TabsResult =
	| { outcome: "listed"; tabs: TabInfo[]; cleanup: "dashboard" | "close" | "keep" }
	| { outcome: "opened"; tabId: string; active: true; status: number | null; origin?: string; effectiveUrl?: string; exact?: boolean }
	| { outcome: "switched"; tabId: string; active: true; origin?: string; effectiveUrl?: string; exact?: boolean }
	| { outcome: "closed"; tabId: string }
	| { error: string };

// Report browser start or reuse with the active managed tab, if any.
export type StartResult =
	| { outcome: "started"; reused: boolean; activeTabId?: string }
	| { error: string };

// Report a clean restartable stop that keeps the profile on disk.
export type StopResult = { outcome: "stopped" } | { error: string };

// Report clearing managed tabs and refs while keeping saved authentication.
export type ResetResult = { outcome: "reset" } | { error: string };

// Snapshot connection state only, never page content. browser is the effective mode:
// the launched mode while running, otherwise the configured mode. manualChrome is true
// only during the regular-Chrome manual sign-in phase, before Playwright resumes.
export type BrowserStatus = {
	state: "running" | "stopped";
	browser: "chromium" | "chrome";
	headless: boolean;
	busy: boolean;
	authPending: boolean;
	manualChrome?: boolean;
	managedTabs: number;
	activeTabId?: string;
};

// Ask the user to finish sign-in in the visible browser. Resolve true only for explicit handback.
export type ManualAuthHandback = (signal: AbortSignal) => Promise<boolean>;

// Give a validated URL to open for sign-in, or omit it to use the current managed page.
export type ManualAuthRequest = { url?: string };

// access-confirmed means only: explicit handback, expected origin, usable page, no login form detected.
// dashboardUrl, when present, is the validated dashboard URL for that origin.
export type ManualAuthResult = { outcome: "access-confirmed"; origin: string; dashboardUrl?: string } | { error: string };

// Run trusted local cleanup with the profile directory after the browser is fully closed.
export type ProfileCleanup = (profileDir: string, signal: AbortSignal) => Promise<void>;

// Report profile cleanup, or a sanitized error.
export type ProfileCleanupResult = { outcome: "cleaned" } | { error: string };

export const EXTRACT_CHARS = { min: 1_000, default: 16_000, max: 48_000 } as const;

// Internal cursor survives batch projection but is never serialized into the response.
export const ITEM_OFFSET = Symbol("itemOffset");

// The fields one items extraction (ExtractData mode "items") can return per item.
export const EXTRACT_FIELDS = ["title", "date", "url", "body", "status", "author", "text"] as const;
export type ExtractField = (typeof EXTRACT_FIELDS)[number];

// Ask for visible page content in one mode. Optional section/query are literal filters, never
// selectors or code. region is "main" (default) or a named region/preview label; frame is
// "main" (default), a frame name, or "#n" from the frames indices of the last observation.
// items mode: fields optionally selects the fields returned per item (default: all available)
// and offset resumes the item list at that index (see ExtractData nextOffset).
export type ExtractRequest = {
	mode: "text" | "tables" | "links" | "items";
	maxChars?: number;
	section?: string;
	query?: string;
	region?: string;
	frame?: string;
	fields?: ExtractField[];
	offset?: number;
};

// One extracted table. Empty cells stay empty strings; mergedCells flags any colspan/rowspan in the source.
export type ExtractTable = {
	caption?: string;
	headings: string[];
	rows: string[][];
	mergedCells: boolean;
};

// One extracted link. Safe numeric/pagination query params are kept; exact is false
// when any other query value, the fragment, a secret-looking segment or a masked
// value was stripped, so url is not the page's exact href.
export type ExtractLink = { label: string; url: string; exact: boolean };

// Return mode-specific data from a sanitized source URL, or a safe error. sourceExact is false
// when the source was stripped/masked. redacted counts "[redacted]" markers in the returned
// data (masking happened; the hidden values themselves never appear).
// Availability describes this read, never a claim that the site has no data: partial when the
// result was truncated or part was omitted; otherwise, for an empty result, no-match only
// when a query was given and the scope held readable content it missed, else empty.
// omitted, when present, lists concise value-free reasons items were dropped or
// not masked by pattern (see ./observation/document.ts); availability is partial then.
// items mode: nextOffset resumes the item list (before query filtering) when
// more remain; partialRecord means the lone returned item was shortened from inside, so
// it carries no advancing nextOffset (refetch the same offset narrower instead).
export type ExtractData = { availability?: "partial" | "empty" | "no-match"; omitted?: string } & (
	| { mode: "text"; source: string; sourceExact: boolean; truncated: boolean; text: string; redacted?: number }
	| { mode: "tables"; source: string; sourceExact: boolean; truncated: boolean; tables: ExtractTable[]; redacted?: number }
	| { mode: "links"; source: string; sourceExact: boolean; truncated: boolean; links: ExtractLink[]; redacted?: number }
	| { mode: "items"; source: string; sourceExact: boolean; truncated: boolean; items: Partial<Record<ExtractField, string | null>>[]; nextOffset?: number; partialRecord?: boolean; redacted?: number }
);

// Report extracted page data plus embedded-frame diagnostics (never merged into data), or a safe error.
export type ExtractResult = { outcome: "extracted"; data: ExtractData; frames?: FrameInfo[] } | { error: string };

// One explicit user-approved saved site: url is the safe HTTP(S) dashboard landing
// (origin plus path only, no credentials, token-like segments, query or fragment). name is an
// optional user-supplied display label. entryUrl, when explicitly supplied, is a same-origin
// entry path or HTTPS SAML initiate-login URL for this dashboard; it is never harvested from
// redirects. Saving a site says nothing about being signed in there, and a site is opened only
// on an explicit request.
export type SiteInfo = { id: string; url: string; origin: string; name?: string; entryUrl?: string };

// List saved sites, add one by URL (optionally named, with an explicit entryUrl) or from the
// active page, remove one by id, or open one saved site in a new managed tab.
// ./browser/browser.ts validates every field again.
export type SitesRequest =
	| { action: "list" }
	| { action: "add"; url: string; name?: string; entryUrl?: string }
	| { action: "add"; current: true }
	| { action: "remove"; id: string }
	| { action: "open"; id: string };

// Report saved sites separately from origins already open in managed tabs; the two are
// never merged into an authenticated claim. alreadySaved marks an idempotent re-add.
// A listed result carries the same cleanup policy as TabsResult (see above).
export type SitesResult =
	| { outcome: "listed"; sites: SiteInfo[]; openOrigins: string[]; cleanup: "dashboard" | "close" | "keep" }
	| { outcome: "saved"; site: SiteInfo; alreadySaved?: boolean }
	| { outcome: "removed"; id: string }
	| { outcome: "opened"; tabId: string; active: true; status: number | null; origin?: string; effectiveUrl?: string; exact?: boolean; site: SiteInfo }
	| { error: string };

// Report a local capture file by metadata only: path, size and origin, never page
// content or image data. The file is unredacted and stays on this device.
export type CaptureResult =
	| { outcome: "exported"; format: "png" | "pdf"; path: string; bytes: number; origin: string }
	| { error: string };

// Report one model-visible screenshot (viewport by default, or one bounded
// full-page capture when fullPage is true), or a safe error. data is base64 PNG
// pixels for Pi image content only: the tool must never copy it into details or any
// text result. Nothing is written to disk for a vision result.
export type VisionResult =
	| { outcome: "seen"; origin: string; bytes: number; fullPage?: boolean; data: string }
	| { error: string };

// One bounded same-origin GET read from the active managed page's origin. url is a full
// same-origin HTTP(S) URL or an origin-relative path; format auto picks JSON/HTML/text
// from the response type. path navigates JSON by dot-separated keys/indices, mode picks
// HTML text or tables. transport "cookies" (default) is the bounded Node-side GET carrying
// cookies read from the managed browser context; "browser" uses the Playwright browser
// context's own request API (signed-in cookies managed by the context, no page JS). offset/
// limit slice a JSON array (after path) or the concatenated HTML table rows in tables mode.
// rowQuery (literal, case-insensitive) and columns (explicit 0-based indices, in the order
// given) cut HTML tables before offset/limit slicing and output fitting; both need tables mode.
// JSON pipeline order is path, then the offset/limit window, then fields: fields (1-32
// distinct dot paths) select subfields per record on the array at path (or on the object
// at path) after scrubbing and before output fitting, preserving row order and dropping
// unselected siblings (a field missing in one record is omitted there). preview:true (JSON
// only, never with fields or a window) returns a value-free shape in data instead: safe
// keys mapped to nested type names, arrays as {type:"array", length, items} with the first
// element's shape sampled (bounded depth/keys/nodes, sensitive and unsafe keys omitted).
// No user headers, body, credentials or query-building beyond url.
export type FetchRequest = {
	url: string;
	format?: "auto" | "json" | "html" | "text";
	path?: string;
	mode?: "text" | "tables";
	transport?: "cookies" | "browser";
	offset?: number;
	limit?: number;
	query?: string;
	rowQuery?: string;
	columns?: number[];
	fields?: string[];
	preview?: boolean;
};

// One dispatched fetch hop: sanitized URL, response status, and the sanitized same-origin
// Location the hop pointed at (present only for redirect hops with a safe Location).
export type FetchHop = { url: string; status: number; location?: string };

// One inertly parsed HTML table: compact rows join cells with " | " so grade-style rows
// stay one line each. headings is empty when the source table has no header row.
export type FetchTable = { caption?: string; headings: string[]; rows: string[]; mergedCells: boolean };

// Report one fetched read: origin/status, the sanitized effective URL (secret path
// segments redacted, sensitive query params dropped, no fragment/credentials) and the
// per-hop chain, the scrubbed payload for its format, whether returned bytes/output were
// cut (truncated) or more remains (partial), a scrubbed same-origin relative server next
// when the response links onward, and nextOffset when offset/limit slicing (or output
// fitting) left more array/table rows. partialRecord, when true, means the lone returned
// array record was shortened from inside by output fitting: it carries no advancing
// nextOffset, so refetch that same offset narrower instead of resuming past it. With
// preview:true, data is the value-free shape described on FetchRequest. Server error
// bodies/headers never return.
// Errors carry the same chain/effectiveUrl/status for every hop already dispatched;
// a hop that was never dispatched (denied, unsafe redirect) does not appear.
export type FetchResult =
	| {
		outcome: "fetched";
		origin: string;
		status: number;
		format: "json" | "html" | "text";
		truncated: boolean;
		partial: boolean;
		effectiveUrl: string;
		chain: FetchHop[];
		data?: unknown;
		text?: string;
		tables?: FetchTable[];
		next?: string;
		nextOffset?: number;
		partialRecord?: boolean;
		redacted?: number;
	}
	| { error: string; effectiveUrl?: string; status?: number; chain?: FetchHop[] };
