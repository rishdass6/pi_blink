/**
 * Purpose: Manage Chromium, its tabs and the controls identified on each page.
 * Role: The tools and commands in ../tools/ share the one session this file creates.
 * Flow: Take one request at a time. Start Chromium when needed (extract alone never
 * launches it), find the managed tab, then run the requested operation. Clear stale
 * refs and release the profile on shutdown.
 * A batch runs as that one request: ../execution/batch.ts schedules its steps, and the
 * callbacks below reuse the same per-tab snapshot, action, extract and fetch helpers without switching tabs.
 * A dispatched action consumes only its own ref; valid sibling refs stay reusable (each is
 * rechecked against identity, label and origin before use), while validation failures and
 * denied approvals leave every ref intact for a corrected retry. A standalone blink_act
 * after read is preflighted with the existing observe/extract validators before dispatch
 * and, only after the single action succeeds, runs those same helpers on the same tab
 * inside the same run, nested as after without replaying the action. An empty/no-match after
 * read is retried once as a read-only operation. The grouped form of that
 * contract runs preflight + one approval in ../execution/execute.ts, consuming each field's
 * ref only when its step is dispatched. Targeted inspection and controls-only observation
 * reuse the same snapshot path; inspection publishes no refs and changes none.
 * Bundled Chromium is the default mode. The optional installed-Chrome mode keeps its own
 * dedicated profile, begins sign-in in a regular visible Chrome window with no Playwright
 * or debugging attached, and resumes through Playwright only after the user quits it.
 */

// Load the helpers for navigating, reading and acting on managed browser tabs.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { BrowserContext, Frame, Page } from "playwright";
import type {
	ActionRequest, ActionResult, AfterRequest, AfterResult, BrowserStatus, CaptureResult, Confirm, ExtractRequest, ExtractResult, FetchHop, FetchRequest, FetchResult, GroupActionResult, GroupFieldResult, GroupRequest,
	ManualAuthHandback, ManualAuthRequest, ManualAuthResult, ObserveRequest, OpenResult, ObserveResult, ProfileCleanup,
	ProfileCleanupResult, ResetResult, SiteInfo, SitesResult, StandaloneActionRequest, StartResult, StopResult, TabInfo, TabRequest, TabsResult, Target, VisionResult,
} from "../types.js";
import { landedLoginBlock, LOGIN_CHALLENGE, LOGIN_UNAUTHENTICATED, LOGIN_UNSTABLE, LOGIN_UNVERIFIED, loginScreen, safeOrigin, safePageOrigin, SIGN_IN_CLOSED, verifyAuthPage, waitForHandback } from "../auth/auth.js";
import { runBatch } from "../execution/batch.js";
import type { BatchActOutcome, BatchActStep, BatchExtractOutcome, BatchFetchOutcome, BatchReadOutcome, BatchResult } from "../execution/batch.js";
import { executeAction, executeGroupAction, stale, waitPostAction } from "../execution/execute.js";

import { extractPage, parseExtractRequest } from "../observation/extract.js";
import { collect, planCollection, type Collection } from "./collect.js";
import { buildFetchResult, fetchAccept, fetchBrowserContextSameOrigin, fetchSameOrigin, isFetchRedirectStatus, MAX_FETCH_REDIRECTS, parseFetchRequest, resolveFetchRedirect, resolveFetchUrl, sanitizeFetchUrl } from "./fetch.js";
import { observePage, observePageDetailed } from "../observation/observe.js";
import { sanitizeUrl } from "../observation/urls.js";
import type { ObserveView } from "../observation/observe.js";
import { getBlinkConfig, isPlainRecord, resolveBrowserMode, resolveCleanupMode, resolvePermissionMode } from "../config.js";
import type { BrowserMode } from "../config.js";
import { prepareProfile } from "./profile.js";
import { discardExport, loadSites, makeSite, parseBookmark, parseSiteUrl, parseSitesRequest, reserveExport, saveSites } from "./sites.js";

const BROWSER_UNAVAILABLE =
	"Browser unavailable. Run npm run browser:install and close other pi_blink sessions using this profile.";
const BROWSER_SWITCH =
	"Browser mode changed in settings. Run /blink stop first; the running browser and its profile were not switched.";
const CHROME_UNAVAILABLE =
	"Google Chrome is unavailable or its dedicated Blink Chrome profile is locked. Install Google Chrome, quit any dedicated Blink Chrome window still open, or switch back with /blink config browser chromium. Your personal Chrome profile was not used.";
const CHROME_NOT_FOUND =
	"Google Chrome was not found. Install Google Chrome or switch back with /blink config browser chromium; bundled Chromium mode is unchanged and your personal Chrome profile was not used.";
// Fail-closed sign-in gate with a short safe reason, from what the probe actually observed:
// a visible challenge, a page that redirected or kept changing (unstable), or a check that
// could not complete (unverified). Only "none" lets the request continue; reaching the
// expected origin alone never counts as signed in.
async function loginBlock(page: Page, signal: AbortSignal, unstable?: () => boolean): Promise<string | undefined> {
	const screen = await loginScreen(page, signal);
	if (screen === "none") return undefined;
	if (screen === "challenge") return LOGIN_CHALLENGE;
	return screen === "inconclusive" && unstable?.() ? LOGIN_UNSTABLE : LOGIN_UNVERIFIED;
}
const BUSY = "Browser busy. Wait for the current operation to finish.";
const CANCELLED = "Browser request cancelled.";
const NO_PAGE = "No web page is open. Call blink_open first.";
// One vision result is never larger than this; an oversized (full-page) capture
// is refused below instead of being sent to the model.
const MAX_VISION_BYTES = 8 * 1024 * 1024;
const afterReadRetryMs = 250;

// Keep one managed page with its own refs and listeners. unsavedEdits marks a tab where
// a Blink fill/select was dispatched since the last navigation: edits may be unsaved
// (never confirmed saved), so navigation or closing asks before discarding them.
type ManagedTab = {
	id: string;
	page: Page;
	targets: Map<string, Target>;
	unsavedEdits: boolean;
	onClose: () => void;
	onNav: (frame: Frame) => void;
};

// Check the address and reject non-web URLs or embedded credentials before launch.
function webAddress(input: string): string | undefined {
	if (!/^https?:\/\//i.test(input)) return;
	const url = URL.parse(input);
	if (!url || url.username || url.password) return;
	return url.href;
}

// Find an installed Google Chrome executable from standard locations only. This is used
// solely to open the regular manual sign-in window; automated launch goes through
// Playwright's channel "chrome" below. Undefined means Chrome is not installed here.
function findChromeExecutable(): string | undefined {
	const candidates: string[] = [];
	if (process.platform === "win32") {
		for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]) {
			if (root) candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"));
		}
	} else if (process.platform === "darwin") {
		candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
		candidates.push(join(homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"));
	} else {
		for (const dir of (process.env.PATH ?? "").split(delimiter)) {
			if (dir) for (const name of ["google-chrome", "google-chrome-stable"]) candidates.push(join(dir, name));
		}
	}
	return candidates.find(candidate => existsSync(candidate));
}

// Real Chrome waits indefinitely instead of launching when
// %USERPROFILE%\AppData\Local\Google\Chrome is absent (disposable test homes, or an
// installed-but-never-run Chrome). Create that standard directory first, as a normal
// first Chrome run would; ignore failures and let the launch report unavailable.
function ensureChromeDirs(): void {
	if (process.platform !== "win32") return;
	try {
		mkdirSync(join(homedir(), "AppData", "Local", "Google", "Chrome"), { recursive: true });
	} catch { /* launch below reports unavailable */ }
}

// Chrome's own profile singleton markers, present while a Chrome window owns the profile.
function chromeSingletonPresent(profileDir: string): boolean {
	// Unix singleton files can be dangling symlinks; existsSync follows them.
	try {
		return ["SingletonLock", "SingletonCookie"].some(name =>
			lstatSync(join(profileDir, name), { throwIfNoEntry: false }) !== undefined
		);
	} catch {
		return true;
	}
}

// True only for Chromium's initial blank page.
function isBlankPage(page: Page): boolean {
	try {
		return page.url() === "about:blank";
	} catch {
		return false;
	}
}

// Parse an untrusted tab request into a fresh, strictly typed request.
// This is the single tab-request validator: ../tools/tools.ts uses it before any
// close prompt, and tabs() below re-runs it before doing browser work.
export function parseTabRequest(input: unknown): TabRequest | { error: string } {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { error: "Unsupported tab action." };
	}
	const request = input as Record<string, unknown>;
	const keys = Object.keys(request);
	const action: unknown = request.action;
	switch (action) {
		case "list":
			return keys.length === 1 ? { action: "list" } : { error: "Unsupported tab action." };
		case "open": {
			const url = typeof request.url === "string" ? webAddress(request.url) : undefined;
			const valid = keys.every(key => key === "action" || key === "url") && url !== undefined;
			return valid ? { action: "open", url } : { error: "Use a full HTTP(S) URL without embedded credentials." };
		}
		case "switch":
		case "close": {
			const tabId = request.tabId;
			const valid = keys.every(key => key === "action" || key === "tabId") && typeof tabId === "string" && tabId !== "";
			return valid ? { action, tabId } : { error: "Use a tabId from the tab list." };
		}
		default:
			return { error: "Unsupported tab action." };
	}
}

// Validate an untrusted observe request: one view only — optional controlsOnly, one
// existing ref, or a bounded literal query. This is the single observe-request
// validator, re-run here before any browser work.
function parseObserveRequest(input: unknown): ObserveRequest | { error: string } {
	const usage = "Use blink_observe with only one view: controlsOnly (true), ref like e3, or query text.";
	if (input === undefined) return {};
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { error: usage };
	}
	const request = input as Record<string, unknown>;
	if (Object.keys(request).some(key => key !== "controlsOnly" && key !== "ref" && key !== "query")) {
		return { error: usage };
	}
	if (request.controlsOnly !== undefined && typeof request.controlsOnly !== "boolean") {
		return { error: "controlsOnly must be true or omitted." };
	}
	if (request.ref !== undefined && (typeof request.ref !== "string" || !/^e\d+$/.test(request.ref))) {
		return { error: "Use a ref like e3 from blink_observe." };
	}
	let query: string | undefined;
	if (request.query !== undefined) {
		// Same literal-filter rule as blink_extract queries: short, nonblank, and free
		// of characters that could break out of plain text (see ../observation/extract.ts).
		const cleaned = typeof request.query === "string" ? request.query.replace(/\s+/g, " ").trim() : "";
		if (!cleaned || cleaned.length > 160 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f<>`\\{}]/.test(cleaned)) {
			return { error: "Use a short literal query of 1 to 160 characters, e.g. blink_observe query \"My Home\"." };
		}
		query = cleaned;
	}
	if (query !== undefined && (request.ref !== undefined || request.controlsOnly === true)) {
		return { error: usage };
	}
	return {
		...(request.controlsOnly !== undefined ? { controlsOnly: request.controlsOnly } : {}),
		...(request.ref !== undefined ? { ref: request.ref } : {}),
		...(query !== undefined ? { query } : {}),
	};
}

// Validate a standalone blink_act after read by delegating to the existing single-read
// validators (parseObserveRequest above, parseExtractRequest in ../observation/extract.ts),
// so an invalid after can never dispatch its action. Observe takes only controlsOnly/query
// (never ref); extract takes type in place of mode. Runs before any approval or dispatch.
function parseAfterRequest(input: unknown): AfterRequest | { error: string } {
	const usage = "Invalid after. Use after:{mode:'observe',controlsOnly?,query?} or after:{mode:'extract',type:'text'|'tables'|'links'|'items',section?,query?,region?,frame?,fields?,offset?,maxChars?}. No action taken.";
	if (!isPlainRecord(input) || Object.getOwnPropertySymbols(input).length) return { error: usage };
	const request = input;
	if (request.mode === "observe") {
		if (Object.keys(request).some(key => key !== "mode" && key !== "controlsOnly" && key !== "query")) {
			return { error: usage };
		}
		const parsed = parseObserveRequest({ controlsOnly: request.controlsOnly, query: request.query });
		if ("error" in parsed) return { error: `Invalid after: ${parsed.error} No action taken.` };
		return {
			mode: "observe",
			...(parsed.controlsOnly !== undefined ? { controlsOnly: parsed.controlsOnly } : {}),
			...(parsed.query !== undefined ? { query: parsed.query } : {}),
		};
	}
	if (request.mode === "extract") {
		if (Object.keys(request).some(key => key !== "mode" && key !== "type" && key !== "section" && key !== "query" && key !== "region" && key !== "frame" && key !== "fields" && key !== "offset" && key !== "maxChars")) {
			return { error: usage };
		}
		const parsed = parseExtractRequest({
			mode: request.type, maxChars: request.maxChars, section: request.section, query: request.query, region: request.region, frame: request.frame, fields: request.fields, offset: request.offset,
		});
		if ("error" in parsed) return { error: `Invalid after: ${parsed.error} No action taken.` };
		const { mode: type, ...filters } = parsed;
		return { mode: "extract", type, ...filters };
	}
	return { error: usage };
}

// A successful but empty follow-up can be a transient read; partial/error results are not retried.
function emptyAfterResult(result: AfterResult): boolean {
	if ("error" in result) return false;
	if (result.outcome === "observed") {
		if (result.truncated) return false;
		if (result.matches === 0) return !result.omitted || result.omitted === "no control label matches the query";
		return !result.omitted && !result.snapshot.trim() && result.refs === 0;
	}
	return !result.data.truncated && !result.data.omitted &&
		(result.data.availability === "empty" || result.data.availability === "no-match");
}

// Keep managed tabs, the active job and control state together for this Pi session.
export function createBrowser(onConnectionChange?: (connected: boolean) => void) {
	// Dedicated profiles only: Chromium and Chrome never share a directory, and neither
	// is ever the user's personal profile. The mode is re-read from settings at launch.
	function profileDirectoryFor(mode: BrowserMode): string {
		return join(homedir(), ".pi", "blink", "profiles", mode === "chrome" ? "chrome" : "default");
	}
	let launchedMode: BrowserMode | undefined;
	let launchedHeadless = false;
	let manualChromePending = false;
	let context: BrowserContext | undefined;
	let managed = new Map<string, ManagedTab>();
	let activeTabId: string | undefined;
	let nextTab = 1;
	let nextRef = 1;
	let active: Promise<unknown> | undefined;
	let activeKind: "job" | "auth" | "control" | undefined;
	let authActive = false;
	let shuttingDown = false;
	let generation = new AbortController();
	let closePromise: Promise<void> | undefined;
	let releaseProfile: (() => Promise<void>) | undefined;

	function notifyConnection(connected: boolean) {
		try {
			onConnectionChange?.(connected);
		} catch { /* Status UI must not affect browser operations. */ }
	}

	// Detach one managed tab’s listeners.
	function detachTab(entry: ManagedTab) {
		try {
			entry.page.off("close", entry.onClose);
		} catch { /* already gone */ }
		try {
			entry.page.off("framenavigated", entry.onNav);
		} catch { /* already gone */ }
	}

	// Forget one managed tab and its refs. Manually created tabs are never in this map.
	function removeManaged(id: string) {
		const entry = managed.get(id);
		if (!entry) return;
		managed.delete(id);
		entry.targets.clear();
		detachTab(entry);
		if (activeTabId === id) activeTabId = [...managed.keys()][0];
	}

	// Close one page and report whether it is actually closed.
	async function closeManagedPage(entry: ManagedTab): Promise<boolean> {
		if (!entry.page.isClosed()) await entry.page.close().catch(() => undefined);
		return entry.page.isClosed();
	}

	// Register the launch blank tab, or a tab this code creates itself.
	function registerTab(page: Page): ManagedTab {
		const entry: ManagedTab = {
			id: `tab-${nextTab++}`,
			page,
			targets: new Map(),
			unsavedEdits: false,
			onClose: () => undefined,
			onNav: () => undefined,
		};
		entry.onClose = () => {
			if (managed.get(entry.id) === entry) removeManaged(entry.id);
		};
		entry.onNav = frame => {
			if (!page.isClosed() && frame === page.mainFrame()) {
				entry.targets.clear();
				entry.unsavedEdits = false;
			}
		};
		page.on("close", entry.onClose);
		page.on("framenavigated", entry.onNav);
		managed.set(entry.id, entry);
		if (!activeTabId) activeTabId = entry.id;
		return entry;
	}

	// Create and register one managed tab in the live context.
	async function createTab(): Promise<ManagedTab | undefined> {
		const ctx = context;
		if (!ctx) return undefined;
		try {
			return registerTab(await ctx.newPage());
		} catch {
			if (context?.isClosed()) forgetBrowser();
			return undefined;
		}
	}

	// Drop managed tabs the user closed outside our control.
	function pruneClosed() {
		for (const entry of [...managed.values()]) {
			if (entry.page.isClosed()) removeManaged(entry.id);
		}
	}

	// Return the active managed tab, choosing another managed tab if it closed.
	function activeTab(): ManagedTab | undefined {
		pruneClosed();
		if (activeTabId) {
			const entry = managed.get(activeTabId);
			if (entry) return entry;
		}
		activeTabId = [...managed.keys()][0];
		return activeTabId ? managed.get(activeTabId) : undefined;
	}

	// Scrubbed effective origin+path of a live page for result fields (query/fragment
	// dropped, secret-looking segments redacted). Approval prompts keep using the
	// origin only; this is for model-facing results, never prompts.
	function effectivePageUrl(page: Page): { url: string; exact: boolean } | undefined {
		try {
			return sanitizeUrl(page.url());
		} catch {
			return undefined;
		}
	}

	function locatedFields(page: Page): { effectiveUrl?: string; exact?: boolean } {
		const located = effectivePageUrl(page);
		return {
			...(located ? { effectiveUrl: located.url } : {}),
			...(located && !located.exact ? { exact: false } : {}),
		};
	}

	// Describe one managed tab without its title or query. The unsavedEdits flag
	// carries no field values or labels, only that Blink edits may be unsaved here.
	function tabInfo(entry: ManagedTab): TabInfo {
		const origin = safePageOrigin(entry.page);
		const info: TabInfo = { tabId: entry.id, active: entry.id === activeTabId };
		if (origin) info.origin = origin;
		Object.assign(info, locatedFields(entry.page));
		if (entry.unsavedEdits) info.unsavedEdits = true;
		return info;
	}

	// Forget managed tabs after a disconnect; the profile lock stays held
	// until the next closeContext() releases it.
	function forgetBrowser() {
		const wasConnected = context !== undefined;
		for (const entry of managed.values()) {
			entry.targets.clear();
			detachTab(entry);
		}
		managed.clear();
		activeTabId = undefined;
		context = undefined;
		launchedMode = undefined;
		launchedHeadless = false;
		if (wasConnected) notifyConnection(false);
	}

	// Release the held profile lock, keeping its release available to retry if it fails.
	async function releaseLock() {
		const release = releaseProfile;
		if (!release) return;
		await release();
		if (releaseProfile === release) releaseProfile = undefined;
	}

	// Close the context fully before forgetting tabs or releasing the lock. A still-live context is kept.
	async function closeContext(): Promise<boolean> {
		const closing = context;
		if (closing && !closing.isClosed()) {
			await closing.close().catch(() => undefined);
			if (!closing.isClosed()) return false;
		}
		forgetBrowser();
		await releaseLock();
		return true;
	}

	// Reuse a live context, recover from disconnect, or launch the configured browser lazily.
	// Bundled Chromium stays the default launch; Chrome mode adds only channel "chrome"
	// on its own dedicated profile. A mode change never switches a running browser.
	async function ensureContext(signal: AbortSignal, headless = getBlinkConfig().headless): Promise<{ reused: boolean } | { error: string }> {
		if (context && !context.isClosed() && context.browser()?.isConnected() !== false) {
			pruneClosed();
			if (launchedMode && launchedMode !== resolveBrowserMode()) return { error: BROWSER_SWITCH };
			// Headed Chromium can be exiting after its last window closes, before the close event.
			if (launchedHeadless || context.pages().length) return { reused: true };
		}
		// Settle shutdown and release the profile lock before launching again.
		if (!await closeContext()) return { error: BROWSER_UNAVAILABLE };
		const mode = resolveBrowserMode();
		const profileDirectory = profileDirectoryFor(mode);
		let launched: BrowserContext | undefined;
		try {
			const { chromium } = await import("playwright");
			try {
				releaseProfile = await prepareProfile(profileDirectory, signal);
			} catch (error) {
				// Profile preparation only throws fixed, path-free messages (locked/unsafe/cancelled).
				if (signal.aborted) return { error: CANCELLED };
				return { error: error instanceof Error && error.message ? error.message : mode === "chrome" ? CHROME_UNAVAILABLE : BROWSER_UNAVAILABLE };
			}
			if (signal.aborted) {
				await closeContext();
				return { error: CANCELLED };
			}
			if (mode === "chrome") ensureChromeDirs();
			launched = await chromium.launchPersistentContext(profileDirectory, {
				headless,
				// Use full Chromium in both modes; our installer omits the separate headless shell.
				channel: mode,
				chromiumSandbox: true,
				acceptDownloads: false,
				...(mode === "chrome" ? { timeout: 30_000 } : {}),
				args: ["--enable-automation"],
			});
			context = launched;
			launchedMode = mode;
			launchedHeadless = headless;
			launched.on("close", () => {
				if (context === launched) forgetBrowser();
			});
			// Register Chromium's initial blank tab; a fresh tabs-open may reuse it below.
			const initial = launched.pages().find(isBlankPage);
			if (initial) registerTab(initial);
			if (launched.isClosed() || launched.browser()?.isConnected() === false || (!initial && !await createTab())) {
				await closeContext();
				return { error: mode === "chrome" ? CHROME_UNAVAILABLE : BROWSER_UNAVAILABLE };
			}
			notifyConnection(true);
			if (signal.aborted) {
				await closeContext();
				return { error: CANCELLED };
			}
			return { reused: false };
		} catch {
			if (launched) context = launched;
			await closeContext();
			return { error: signal.aborted ? CANCELLED : mode === "chrome" ? CHROME_UNAVAILABLE : BROWSER_UNAVAILABLE };
		}
	}

	// Clean up the tab being navigated when its load is cancelled: close only that page,
	// never the whole context, so other pages survive. If it was the last page, the next
	// open re-creates a tab (or relaunches if the context went away); a page that refuses
	// to close stays listed as managed instead of becoming an undisclosed phantom.
	async function cleanupAbortedNavigation(entry: ManagedTab) {
		try {
			if (await closeManagedPage(entry)) removeManaged(entry.id);
			if (context?.isClosed()) forgetBrowser();
		} catch {
			if (context?.isClosed()) forgetBrowser();
		}
	}

	// Navigate one managed tab, then block agent use if a login challenge is visible. A
	// transient inconclusive/redirected landing probe is rechecked once on the same live
	// page (never a second navigation); a real challenge stops at once and a persistently
	// unstable page fails closed. Origin/dashboard and abort handling here are unchanged.
	async function navigateTo(entry: ManagedTab, url: string, signal: AbortSignal, reused: boolean, dashboard?: string, waitForLoad = false): Promise<OpenResult> {
		entry.targets.clear();
		try {
			// blink_open only: wait for the full load event (same 30s deadline/abort);
			// tabs/sites/batch/auth keep domcontentloaded. Load never proves async data ready.
			const response = await entry.page.goto(url, {
				waitUntil: waitForLoad ? "load" : "domcontentloaded",
				timeout: 30_000,
				signal,
			});
			if (signal.aborted) {
				await cleanupAbortedNavigation(entry);
				return { error: "Navigation cancelled." };
			}
			const status = response?.status() ?? null;
			if (status !== null && status >= 400) return { error: `Page returned HTTP ${status}.` };
			// A saved entry can briefly show an identity provider before the dashboard.
			let reached = true;
			if (dashboard) {
				await entry.page.waitForURL(url => url.origin + url.pathname === dashboard, {
					timeout: 5_000, waitUntil: "domcontentloaded", signal,
				}).catch(() => { reached = false; });
			}
			const blocked = await landedLoginBlock(entry.page, signal);
			if (signal.aborted) {
				await cleanupAbortedNavigation(entry);
				return { error: "Navigation cancelled." };
			}
			if (blocked) return { error: blocked };
			if (dashboard) {
				const current = URL.parse(entry.page.url());
				if (!reached || !current || current.origin + current.pathname !== dashboard) {
					return { error: "Saved dashboard not reached. Check the entry URL or complete manual sign-in with /blink auth." };
				}
			}
			const located = locatedFields(entry.page);
			return response
				? { outcome: "navigated", status: response.status(), reused, ...located }
				: { outcome: "same-document", status: null, reused, ...located };
		} catch {
			if (signal.aborted) {
				await cleanupAbortedNavigation(entry);
				return { error: "Navigation cancelled." };
			}
			if (context?.isClosed()) forgetBrowser();
			else if (entry.page.isClosed()) removeManaged(entry.id);
			return { error: "Navigation failed or timed out. Check the address and connection." };
		}
	}

	// Reject overlapping agent jobs and stop the active job on caller or browser cancellation.
	async function run<T>(
		operation: (stop: AbortSignal) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T | { error: string }> {
		if (shuttingDown || signal?.aborted) return { error: CANCELLED };
		if (active) return { error: authActive ? "Browser busy: sign-in is in progress." : BUSY };
		const stop = signal ? AbortSignal.any([signal, generation.signal]) : generation.signal;
		const job = operation(stop);
		active = job;
		activeKind = "job";
		try {
			return await job;
		} finally {
			if (active === job) {
				active = undefined;
				activeKind = undefined;
			}
		}
	}

	// Cancel and await a pending agent job, then run one exclusive control operation.
	async function runControl<T>(
		operation: (signal?: AbortSignal) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T | { error: string }> {
		if (shuttingDown || signal?.aborted) return { error: CANCELLED };
		if (authActive) return { error: "Finish or cancel sign-in first." };
		if (active && activeKind === "control") return { error: BUSY };
		const prior = active;
		let release!: () => void;
		const claimed = new Promise<void>(resolve => {
			release = resolve;
		});
		active = claimed;
		activeKind = "control";
		generation.abort();
		try {
			if (prior) await prior.catch(() => undefined);
			generation = new AbortController();
			if (signal?.aborted) return { error: CANCELLED };
			return await operation(signal);
		} catch {
			return { error: "Browser operation failed." };
		} finally {
			release();
			if (active === claimed) {
				active = undefined;
				activeKind = undefined;
			}
		}
	}

	// Warn that discarding a tab may lose Blink edits whose saving pi_blink cannot confirm.
	// The origin is the only page detail shown; field values and labels never appear here.
	function unsavedWarning(entry: ManagedTab): string {
		const origin = safePageOrigin(entry.page);
		const where = origin ? ` (${origin})` : "";
		return `Managed tab ${entry.id}${where} may contain edits made through pi_blink that have not been confirmed saved or submitted. Leaving or closing it may lose that work; pi_blink cannot confirm the page saved it.`;
	}

	// Ask before navigating away from potentially unsaved Blink edits. Without an
	// explicit approval (or any interactive confirmation) the navigation is blocked,
	// never silently discarding the page. A clean tab needs no prompt and keeps the
	// plain open(url, signal) behaviour existing callers rely on.
	async function confirmDiscard(entry: ManagedTab, confirm: Confirm | undefined, stop: AbortSignal): Promise<boolean> {
		if (!entry.unsavedEdits) return true;
		if (!confirm || stop.aborted) return false;
		try {
			return await confirm(`pi_blink: leave page with unsaved edits?\n${unsavedWarning(entry)}\nLeave anyway and discard the unsaved work?`, stop) === true;
		} catch {
			return false;
		}
	}

	// Validate the URL before reserving the active managed tab for navigation.
	async function open(input: string, signal?: AbortSignal, confirm?: Confirm): Promise<OpenResult> {
		const url = webAddress(input);
		if (!url) return { error: "Use a full HTTP(S) URL without embedded credentials." };
		return run(async stop => {
			const ensured = await ensureContext(stop);
			if ("error" in ensured) return ensured;
			let entry = activeTab();
			if (!entry) {
				entry = await createTab();
				if (!entry) return { error: BROWSER_UNAVAILABLE };
			}
			if (!await confirmDiscard(entry, confirm, stop)) {
				return { error: stop.aborted
					? CANCELLED
					: "Navigation blocked because the active tab may have unsaved pi_blink edits and leaving was not approved. Nothing was navigated." };
			}
			activeTabId = entry.id;
			return navigateTo(entry, url, stop, ensured.reused, undefined, true);
		}, signal);
	}

	// List, open, switch or close managed tabs only. Manually created tabs are never included.
	async function tabs(input: TabRequest, signal?: AbortSignal, dashboard?: string): Promise<TabsResult> {
		const parsed = parseTabRequest(input);
		if ("error" in parsed) return parsed;
		const request = parsed;
		return run(async stop => {
			if (request.action === "list") {
				if (!context || context.isClosed()) {
					if (context) forgetBrowser();
					return { outcome: "listed", tabs: [], cleanup: resolveCleanupMode() } satisfies TabsResult;
				}
				pruneClosed();
				return { outcome: "listed", tabs: [...managed.values()].map(tabInfo), cleanup: resolveCleanupMode() } satisfies TabsResult;
			}
			if (request.action === "open") {
				const url = webAddress(request.url)!;
				const ensured = await ensureContext(stop);
				if ("error" in ensured) return ensured;
				// Fresh launch only: reuse Chromium's initial blank tab instead of
				// leaving a phantom second blank managed tab behind. A reused
				// browser always gets a genuinely new tab below.
				let entry: ManagedTab | undefined;
				if (!ensured.reused) {
					const initial = activeTab();
					if (initial && isBlankPage(initial.page)) entry = initial;
				}
				const createdTab = !entry;
				entry ??= await createTab();
				if (!entry) return { error: BROWSER_UNAVAILABLE };
				activeTabId = entry.id;
				const nav = await navigateTo(entry, url, stop, ensured.reused, dashboard);
				if ("error" in nav) {
					// Close a newly created tab that failed to open, so it is not left
					// behind undisclosed; a reused initial blank tab stays as it was.
					if (createdTab && await closeManagedPage(entry)) removeManaged(entry.id);
					return nav;
				}
				const opened: Extract<TabsResult, { outcome: "opened" }> = {
					outcome: "opened",
					tabId: entry.id,
					active: true,
					status: nav.status,
					...locatedFields(entry.page),
				};
				const origin = safePageOrigin(entry.page);
				if (origin) opened.origin = origin;
				return opened;
			}
			if (request.action === "switch") {
				const entry = managed.get(request.tabId);
				if (!entry || entry.page.isClosed()) {
					if (entry) removeManaged(entry.id);
					return { error: "Unknown or closed tab. List tabs first." } satisfies TabsResult;
				}
				activeTabId = entry.id;
				await entry.page.bringToFront().catch(() => undefined);
				if (entry.page.isClosed()) {
					removeManaged(entry.id);
					return { error: "Unknown or closed tab. List tabs first." } satisfies TabsResult;
				}
				const switched: Extract<TabsResult, { outcome: "switched" }> = {
					outcome: "switched",
					tabId: entry.id,
					active: true,
					...locatedFields(entry.page),
				};
				const origin = safePageOrigin(entry.page);
				if (origin) switched.origin = origin;
				return switched;
			}
			const entry = managed.get(request.tabId);
			if (!entry) return { error: "Unknown or closed tab. List tabs first." } satisfies TabsResult;
			if (!await closeManagedPage(entry)) {
				return { error: "Tab could not be closed. List tabs and try again." } satisfies TabsResult;
			}
			removeManaged(entry.id);
			if (context?.isClosed()) forgetBrowser();
			return { outcome: "closed", tabId: entry.id } satisfies TabsResult;
		}, signal);
	}

	// Snapshot result plus how many capture attempts actually ran (for the one batch retry).
	type TabObservation = { result: ObserveResult; attempts: number; retries: number };

	// Snapshot one managed tab without switching to it. Old refs are discarded first; new
	// refs are published only after a successful capture on a live, unchanged document, with
	// no cancellation (stop already combines the caller signal and the browser generation).
	// The navigation watcher always runs, from before the login check until publishing, so a
	// navigation at any await discards the capture as stale. A batch may retry a transient
	// capture failure once, as ../observation/observe.ts marks it; checking login, abort and
	// navigation again before that retry keeps it on the same document.
	async function snapshotTab(entry: ManagedTab, stop: AbortSignal, allowRetry: boolean, view?: ObserveView): Promise<TabObservation> {
		let attempts = 0;
		let changed = false;
		function onNavigation(frame: Frame) {
			if (!entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
		}
		entry.page.on("framenavigated", onNavigation);
		const done = (result: ObserveResult): TabObservation => ({
			result, attempts: Math.max(1, attempts), retries: Math.max(0, attempts - 1),
		});
		try {
			for (let attempt = 1; attempt <= (allowRetry ? 2 : 1); attempt++) {
				if (managed.get(entry.id) !== entry || entry.page.isClosed() || !webAddress(entry.page.url())) {
					return done({ error: NO_PAGE });
				}
				entry.targets.clear();
				if (stop.aborted) return done({ error: "Observation cancelled." });
				if (changed) return done({ error: "Page changed or closed. Observe again." });
				const blocked = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return done({ error: "Observation cancelled." });
				if (blocked) return done({ error: blocked });
				if (changed) return done({ error: "Page changed or closed. Observe again." });
				attempts++;
				const pending = new Map<string, Target>();
				const result = await observePageDetailed(entry.page, stop, target => {
					const ref = `e${nextRef++}`;
					pending.set(ref, target);
					return ref;
				}, undefined, view);
				if (stop.aborted) return done({ error: "Observation cancelled." });
				if (changed) return done({ error: "Page changed or closed. Observe again." });
				if ("outcome" in result) {
					if (managed.get(entry.id) !== entry || entry.page.isClosed()) {
						return done({ error: "Page changed or closed. Observe again." });
					}
					entry.targets = pending;
					return done(result);
				}
				const transient = "transientSnapshot" in result && result.transientSnapshot === true;
				if (
					transient && allowRetry && attempt === 1 && !stop.aborted && !changed &&
					managed.get(entry.id) === entry && !entry.page.isClosed()
				) continue;
				return done({ error: result.error });
			}
			return done({ error: "Observation failed or timed out. Observe again." });
		} finally {
			try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
		}
	}

	// Act on one managed tab without switching to it. Refs are not consumed up front: a
	// validation rejection or a denied approval leaves every ref intact for a corrected
	// retry, and a dispatched (or possibly dispatched) action consumes only its own ref,
	// leaving valid siblings reusable under the identity rechecks in ../execution/execute.ts.
	// A text wait never consumes refs. Navigation while the login check runs also invalidates
	// the captured target (the tab's own navigation watcher clears the map), so a stale ref
	// cannot replay, and a login challenge clears them too.
	async function actOnTab(
		entry: ManagedTab, request: ActionRequest, confirm: Confirm, stop: AbortSignal, refresh = false,
	): Promise<ActionResult> {
		const waiting = request?.action === "wait";
		const target = !waiting && request?.ref ? entry.targets.get(request.ref) : undefined;
		if (entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
		if (stop.aborted) return { error: "Action cancelled before dispatch." };
		let changed = false;
		function onNavigation(frame: Frame) {
			if (!entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
		}
		if (!waiting) entry.page.on("framenavigated", onNavigation);
		try {
			const blocked = await loginBlock(entry.page, stop, () => changed);
			if (stop.aborted) return { error: "Action cancelled before dispatch." };
			if (blocked) {
				entry.targets.clear();
				return { error: blocked };
			}
			if (
				managed.get(entry.id) !== entry || entry.page.isClosed() ||
				(!waiting && changed)
			) {
				return { error: waiting ? NO_PAGE : "The target is missing or changed. Call blink_observe again." };
			}
			// Consume exactly the attempted ref, even if dispatch later times out. A dispatched
			// fill/select also marks the tab potentially unsaved from this moment, so even a
			// performed-but-unverified edit is never silently discarded by later navigation.
			let dispatched = false;
			const result = await executeAction(entry.page, request, target, confirm, stop, () => {
				dispatched = true;
				if (request.ref) entry.targets.delete(request.ref);
				if (request.action === "fill" || request.action === "select") entry.unsavedEdits = true;
			});
			// Never replace live sibling refs, retry an action, or refresh inside a batch.
			if (refresh && !dispatched && !stop.aborted && "error" in result && result.error === stale &&
				(entry.targets.size === 0 || (target && entry.targets.size === 1))) {
				const fresh = await snapshotTab(entry, stop, false, { controlsOnly: true });
				if ("outcome" in fresh.result) return { error: "The target is missing or changed. No action taken. Choose a fresh ref.", freshControls: fresh.result, untrustedPage: true };
			}
			return result;
		} finally {
			if (!waiting) {
				try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
			}
		}
	}

	// Inspect one existing public ref on a managed tab. The capture is a focused internal
	// snapshot (same masking/kinds as observe) matched on native ref + stored label; it
	// publishes no refs and leaves the tab's whole ref map untouched, so siblings stay
	// reusable. A ref absent from the map, or one whose control no longer matches, is
	// stale; navigation, login challenge and cancellation discard the capture as usual.
	async function inspectTab(entry: ManagedTab, publicRef: string, stop: AbortSignal): Promise<ObserveResult> {
		const staleRef = { error: "The target is missing or changed. Call blink_observe again." };
		const target = entry.targets.get(publicRef);
		if (!target) return staleRef;
		if (managed.get(entry.id) !== entry || entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
		if (stop.aborted) return { error: "Observation cancelled." };
		let changed = false;
		function onNavigation(frame: Frame) {
			if (!entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
		}
		entry.page.on("framenavigated", onNavigation);
		try {
			const blocked = await loginBlock(entry.page, stop, () => changed);
			if (stop.aborted) return { error: "Observation cancelled." };
			if (blocked) {
				entry.targets.clear();
				return { error: blocked };
			}
			if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) return staleRef;
			let matched = false;
			const result = await observePage(entry.page, stop, current => {
				if (current.ref === target.ref && current.label === target.label) matched = true;
				return current.ref === target.ref && current.label === target.label ? publicRef : current.ref;
			}, undefined, { focusRef: target.ref });
			if (stop.aborted) return { error: "Observation cancelled." };
			if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) return staleRef;
			if (!("outcome" in result)) return result;
			return matched ? result : staleRef;
		} finally {
			try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
		}
	}

	// Run one grouped fill/select on a managed tab (blink_act active tab only; blink_batch
	// keeps its own approval gate and never reaches this path). Shape is checked here,
	// then the shared login/navigation/cancellation guards mirror actOnTab while
	// ../execution/execute.ts owns preflight, the single approval and per-step checks.
	// Each dispatched step consumes only its own ref via the callback below.
	async function groupOnTab(
		entry: ManagedTab, request: GroupRequest, confirm: Confirm, stop: AbortSignal,
	): Promise<GroupActionResult> {
		const none: GroupFieldResult[] = [];
		if (!request || typeof request !== "object" || Array.isArray(request) ||
			Object.keys(request).some(key => key !== "fields")) {
			return { error: "Grouped fill/select takes only fields. No action taken.", results: none };
		}
		if (entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE, results: none };
		if (stop.aborted) return { error: "Grouped fill/select cancelled before dispatch. No fields were run.", results: none };
		let changed = false;
		function onNavigation(frame: Frame) {
			if (!entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
		}
		entry.page.on("framenavigated", onNavigation);
		try {
			const blocked = await loginBlock(entry.page, stop, () => changed);
			if (stop.aborted) return { error: "Grouped fill/select cancelled before dispatch. No fields were run.", results: none };
			if (blocked) {
				entry.targets.clear();
				return { error: blocked, results: none };
			}
			if (managed.get(entry.id) !== entry || entry.page.isClosed() || changed) {
				return { error: "The target is missing or changed. Call blink_observe again.", results: none };
			}
			// Each dispatched grouped field marks the tab potentially unsaved at dispatch,
			// so a partial group (some fields done, then a stop) is warned about exactly
			// like a completed one; undispatched fields mark nothing.
			return await executeGroupAction(entry.page, request.fields, ref => entry.targets.get(ref), confirm, stop, ref => {
				entry.targets.delete(ref);
				entry.unsavedEdits = true;
			});
		} finally {
			try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
		}
	}

	// Extract one managed tab without switching to it, clearing or issuing refs.
	// The navigation watcher runs from before the login check until the result is
	// delivered, so a change at any await discards the extraction; extractPage
	// rechecks unsafe fields and the document itself inside that same window.
	async function extractTab(entry: ManagedTab, request: ExtractRequest, stop: AbortSignal): Promise<ExtractResult> {
		if (managed.get(entry.id) !== entry || entry.page.isClosed() || !webAddress(entry.page.url())) {
			return { error: NO_PAGE };
		}
		if (stop.aborted) return { error: "Extraction cancelled." };
		let changed = false;
		function onNavigation(frame: Frame) {
			if (!entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
		}
		entry.page.on("framenavigated", onNavigation);
		const changedError = { error: "Page changed or closed. Extract again." };
		try {
			if (stop.aborted) return { error: "Extraction cancelled." };
			const blocked = await loginBlock(entry.page, stop, () => changed);
			if (stop.aborted) return { error: "Extraction cancelled." };
			if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || !webAddress(entry.page.url())) {
				return changedError;
			}
			if (blocked) return { error: blocked };
			const result = await extractPage(entry.page, request, stop);
			if (stop.aborted) return { error: "Extraction cancelled." };
			if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) return changedError;
			return result;
		} finally {
			try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
		}
	}

	// Discard the active tab’s old refs, block login pages, then publish new refs only on success.
	// controlsOnly and query use the same publishing snapshot (prose dropped; query also
	// keeps only label matches), so both replace the tab's refs; a ref instead inspects
	// that one existing control and neither discards nor republishes any refs.
	async function observe(input?: unknown, signal?: AbortSignal): Promise<ObserveResult> {
		const parsed = parseObserveRequest(input);
		if ("error" in parsed) return parsed;
		return run(async stop => {
			const entry = activeTab();
			if (!entry) return { error: NO_PAGE };
			if (parsed.ref !== undefined) return inspectTab(entry, parsed.ref, stop);
			const view: ObserveView | undefined = parsed.query !== undefined ? { query: parsed.query }
				: parsed.controlsOnly ? { controlsOnly: true } : undefined;
			const observation = await snapshotTab(entry, stop, false, view);
			return observation.result;
		}, signal);
	}

	// Use only the active tab’s refs. A text wait leaves them all reusable; any other action
	// consumes only its own ref when dispatched and leaves valid siblings for rechecked reuse.
	// A fields request is the grouped fill/select path on this same active tab; it is never
	// reachable from blink_batch, whose act steps stay single-action and approval-gated.
	// A standalone after is preflighted here, before run/approval/dispatch (an invalid one
	// acts on nothing and leaves refs intact), stripped before actOnTab, and only after the
	// action succeeds does its existing read run on this same tab inside this same run:
	// snapshotTab for observe (fresh refs replace the tab's, as standalone observe) or
	// extractTab for extract (no refs issued or cleared). Action failures return untouched
	// and never run it; a failed after read nests as after:{error} beside the preserved
	// action outcome, and the action is never replayed. One empty/no-match after read may
	// be retried once, as a read only. Before that read, the one adaptive post-action wait
	// (load, 500ms DOM quiet and visible loading indicators where detected, capped at 5s)
	// applies only where
	// the action itself took none: click/press/select already waited inside
	// executeAction, and expectText and explicit waits keep their own readiness rule.
	async function act(request: ActionRequest | GroupRequest | StandaloneActionRequest, confirm: Confirm, signal?: AbortSignal): Promise<ActionResult | GroupActionResult> {
		let after: AfterRequest | undefined;
		let actionRequest: ActionRequest | GroupRequest = request as ActionRequest | GroupRequest;
		const groupedRequest = !!request && typeof request === "object" && "fields" in request;
		if (!groupedRequest && request && typeof request === "object" && !Array.isArray(request) &&
			"after" in request && (request as StandaloneActionRequest).after !== undefined) {
			const parsedAfter = parseAfterRequest((request as StandaloneActionRequest).after);
			if ("error" in parsedAfter) return parsedAfter;
			after = parsedAfter;
			const clean = { ...(request as StandaloneActionRequest) } as Record<string, unknown>;
			delete clean.after;
			actionRequest = clean as ActionRequest;
		} else if (groupedRequest && (request as unknown as StandaloneActionRequest).after !== undefined) {
			// Grouped fields never carry after: reject it before approval or any dispatch.
			return { error: "after is only for a single blink_act action, not grouped fields. No action taken.", results: [] };
		}
		return run(async stop => {
			const entry = activeTab();
			if (!entry) {
				return groupedRequest ? { error: NO_PAGE, results: [] } : { error: NO_PAGE };
			}
			if (groupedRequest) return groupOnTab(entry, actionRequest as GroupRequest, confirm, stop);
			const result = await actOnTab(entry, actionRequest as ActionRequest, confirm, stop, true);
			if (!after || "error" in result) return result;
			try {
				if ("action" in actionRequest && actionRequest.action !== "wait" && !actionRequest.expectText
					&& actionRequest.action !== "click" && actionRequest.action !== "press" && actionRequest.action !== "select") {
					await waitPostAction(entry.page, stop);
				}
				const readAfter = async (): Promise<AfterResult> => {
					if (after!.mode === "observe") {
						const view: ObserveView | undefined = after!.query !== undefined ? { query: after!.query }
							: after!.controlsOnly ? { controlsOnly: true } : undefined;
						const observation = await snapshotTab(entry, stop, false, view);
						return "outcome" in observation.result
							? { ...observation.result, untrustedPage: true }
							: { error: observation.result.error };
					}
					const { mode: _afterMode, type, ...filters } = after!;
					const extracted = await extractTab(entry, { mode: type, ...filters }, stop);
					return "outcome" in extracted
						? { ...extracted, untrustedPage: true }
						: { error: extracted.error };
				};
				let afterResult = await readAfter();
				if (emptyAfterResult(afterResult) && !stop.aborted && !entry.page.isClosed()) {
					await delay(afterReadRetryMs, undefined, { signal: stop }).catch(() => undefined);
					if (stop.aborted) afterResult = { error: "Follow-up read cancelled. Do not repeat the action." };
					else if (managed.get(entry.id) === entry && !entry.page.isClosed()) afterResult = await readAfter();
				}
				return { ...result, after: afterResult };
			} catch {
				return { ...result, after: { error: "Follow-up read failed. Do not repeat the action." } };
			}
		}, signal);
	}

	// Extract the active managed page only. Validate first, launch nothing, and take
	// the one browser job like observe and act; refs and the active tab stay put.
	async function extract(input: unknown, signal?: AbortSignal): Promise<ExtractResult> {
		const parsed = parseExtractRequest(input);
		if ("error" in parsed) return parsed;
		return run(async stop => {
			const entry = activeTab();
			if (!entry) return { error: NO_PAGE };
			return extractTab(entry, parsed, stop);
		}, signal);
	}

	// Fetch bounded same-origin GET hops from the active page's exact origin: parse first, never
	// launch, validate the destination against the active origin before prompting, gate on the
	// login challenge and a main-frame navigation watcher. Strict permission mode shows the full
	// destination for approval before the first hop and the known sanitized chain before each
	// next redirect hop (future hops cannot be known before dispatch); balanced/full skip fetch
	// confirmation entirely. Each hop is dispatched once (no replay); refs are neither issued
	// nor cleared. Transports and payload building live in ./fetch.ts.
	async function fetchData(input: unknown, confirm: Confirm, signal?: AbortSignal): Promise<FetchResult | Collection> {
		if (input && typeof input === "object" && ("urls" in input || "nextLabel" in input || "maxPages" in input)) {
			return run(async stop => {
				const entry = activeTab();
				const origin = entry && safePageOrigin(entry.page);
				if (!entry || !origin || entry.page.isClosed()) return { error: NO_PAGE };
				const plan = planCollection(input, origin);
				if ("error" in plan) return plan;
				return collect(plan, origin, stop, async (request, label) => {
					if (entry.page.isClosed() || safePageOrigin(entry.page) !== origin) return { error: "Page changed or closed." };
					return fetchFromEntry(entry, request, confirm, stop, label);
				});
			}, signal);
		}
		const parsed = parseFetchRequest(input);
		if ("error" in parsed) return parsed;
		return run(async stop => {
			const entry = activeTab();
			if (!entry || entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
			return fetchFromEntry(entry, parsed, confirm, stop);
		}, signal);
	}

	// The standalone fetch body, reusable on any managed tab: blink_batch calls it directly on a
	// preexisting tab inside its one outer run() job, never through a nested run() (which would
	// reject as busy) and never by switching the active tab. Same origin/login/navigation
	// checks, cookie transport, strict per-hop prompts (callers supply confirm; batch supplies
	// a deny-all confirm behind its approval-required stop) and one dispatch per hop.
	async function fetchFromEntry(entry: ManagedTab, parsed: FetchRequest, confirm: Confirm, stop: AbortSignal, nextLabel?: string): Promise<FetchResult> {
			const origin = safePageOrigin(entry.page);
			if (!origin) return { error: NO_PAGE };
			const url = resolveFetchUrl(parsed.url, origin);
			if (!url) {
				return { error: "Fetch URL must be on the active page's origin, without embedded credentials or a fragment." };
			}
			if (stop.aborted) return { error: CANCELLED };
			let changed = false;
			function onNavigation(frame: Frame) {
				if (entry && !entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
			}
			entry.page.on("framenavigated", onNavigation);
			const changedError = { error: "Page changed or closed. Fetch again." };
			try {
				const blocked = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blocked) return { error: blocked };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
					return changedError;
				}
				// Strict asks before the first hop and again before each known redirect hop;
				// balanced/full skip fetch confirmation entirely (confirm is never called).
				const strictMode = resolvePermissionMode() === "strict";
				const chain: FetchHop[] = [];
				let current = url;
				let redirectsFollowed = 0;
				const fail = (error: string, status?: number): FetchResult => ({
					error,
					effectiveUrl: sanitizeFetchUrl(current),
					chain: [...chain],
					...(status !== undefined ? { status } : {}),
				});
				const ask = async (message: string): Promise<boolean> => {
					if (!strictMode) return true;
					if (typeof confirm !== "function" || stop.aborted) return false;
					try {
						return await confirm(message, stop) === true;
					} catch {
						return false;
					}
				};
				let approved = !strictMode;
				if (strictMode && typeof confirm === "function" && !stop.aborted) {
					try {
						approved = await confirm(
							`pi_blink: fetch same-origin GET?\nDestination: ${url.origin}${url.pathname}${url.search}\nThis is a GET request to the active page's origin. Your signed-in session cookies for this origin, if any, are sent; no body and no custom headers are sent, no body or custom headers are sent, nothing runs in the page, and same-origin redirects are followed only on this origin; in strict mode each known next hop is shown for approval again before it is dispatched, and hops beyond the next response cannot be known before dispatch.`,
							stop,
						) === true;
					} catch {
						approved = false;
					}
				}
				if (!approved) {
					return fail(stop.aborted
						? CANCELLED
						: "The user did not approve fetching this destination. Nothing was requested.");
				}
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
					return changedError;
				}
				const blockedAgain = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blockedAgain) return { error: blockedAgain };
				if (!context) return { error: BROWSER_UNAVAILABLE };
				const browserContext = context;
				// One dispatch per hop, never a replay: a redirect either advances `current`
				// to its validated same-origin Location or ends the fetch with the chain so far.
				for (;;) {
					if (stop.aborted) return fail(CANCELLED);
					// Cookies come from the managed context on this side of the wire, never from
					// page JS or the model; a cookie we cannot send safely is simply not sent.
					// The "browser" transport needs none here: the context sends its own cookies.
					let cookieHeader: string | undefined;
					if (parsed.transport !== "browser") {
						try {
							const cookies = await browserContext.cookies(current.href);
							const parts = cookies
								.filter(cookie => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(cookie.name) && !/[\r\n;]/.test(cookie.value))
								.map(cookie => `${cookie.name}=${cookie.value}`);
							if (parts.length) cookieHeader = parts.join("; ");
						} catch {
							return fail("Fetch failed. Check the active page and try again.");
						}
					}
					if (stop.aborted) return fail(CANCELLED);
					const transport = parsed.transport === "browser"
						? await fetchBrowserContextSameOrigin((u, o) => browserContext.request.get(u, o), current, fetchAccept(parsed), stop)
						: await fetchSameOrigin(current, cookieHeader, fetchAccept(parsed), stop);
					if (stop.aborted) return fail(CANCELLED);
					if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) return fail(changedError.error);
					if ("errorKind" in transport) {
						if (transport.errorKind === "redirect") {
							const status = transport.status ?? 0;
							const resolved = resolveFetchRedirect(current, transport.location);
							chain.push({ url: sanitizeFetchUrl(current), status, ...(resolved ? { location: sanitizeFetchUrl(resolved) } : {}) });
							if (!isFetchRedirectStatus(status)) {
								return fail(`Fetch was redirected with status ${status}. That redirect was not followed.`, status);
							}
							if (!resolved) {
								return fail("Fetch was redirected outside the active page's origin or to an unsafe URL. The redirect was not followed.", status);
							}
							if (redirectsFollowed >= MAX_FETCH_REDIRECTS) {
								return fail("Fetch redirect limit reached. No further hop was requested.", status);
							}
							redirectsFollowed += 1;
							if (strictMode) {
								const known = chain.map((hop, index) => `${index + 1}. ${hop.url} -> ${hop.status}${hop.location ? ` Location: ${hop.location}` : ""}`).join("\n");
								const nextApproved = await ask(`pi_blink: fetch same-origin GET?\nKnown chain:\n${known}\nNext destination: ${sanitizeFetchUrl(resolved)}\nThis is the next hop of a same-origin GET redirect chain from the active page's origin. Hops beyond this one cannot be known before they are dispatched.`);
								if (!nextApproved) {
									return fail(stop.aborted ? CANCELLED : "The user did not approve fetching this destination. Nothing further was requested.", status);
								}
								if (stop.aborted) return fail(CANCELLED);
								if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
									return fail(changedError.error);
								}
							}
							current = resolved;
							continue;
						}
						if (transport.status !== undefined) {
							chain.push({ url: sanitizeFetchUrl(current), status: transport.status });
						}
						switch (transport.errorKind) {
							case "cancelled": return fail(CANCELLED);
							case "timeout": return fail("Fetch timed out. Nothing was returned.");
							case "unauthenticated": return fail(LOGIN_UNAUTHENTICATED, transport.status);
							case "http": {
								const status = transport.status;
								return fail(status !== undefined && status >= 100 && status <= 599
									? `Fetch failed with status ${status}.`
									: "Fetch failed. Check the active page and try again.", status);
							}
							default: return fail("Fetch failed. Check the active page and try again.");
						}
					}
					chain.push({ url: sanitizeFetchUrl(current), status: transport.status });
					const built = buildFetchResult(parsed, current, transport, chain, nextLabel);
					return "error" in built
						? { ...built, effectiveUrl: sanitizeFetchUrl(current), status: transport.status, chain: [...chain] }
						: built;
				}
			} finally {
				try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
			}
	}

	// Run a whole batch inside the one browser job above. The scheduler owns ordering,
	// concurrency and its deadline; these callbacks only do per-tab browser work.
	async function batch(input: unknown, signal?: AbortSignal): Promise<BatchResult> {
		const result = await run(async stop => {
			// Only tabs that already exist may be named by tabId steps in this batch.
			// A tab allocated for a URL step below is returned to the model, never guessable here.
			const preexisting = new Map(managed);
			// One lazily started, shared launch for every new-URL step in this batch.
			let sharedLaunch: ReturnType<typeof ensureContext> | undefined;
			let initialBlankUsed = false;
			// Anything needing approval is denied here too; runBatch already stops before it.
			const denyConfirm: Confirm = async () => false;

			// Close only a tab created for a failed URL step. A reused initial blank stays,
			// as in tabs open, and no other tab is touched. True means the tab is gone.
			async function discardFailedUrlTab(entry: ManagedTab, createdTab: boolean): Promise<boolean> {
				entry.targets.clear();
				if (!createdTab) return false;
				if (await closeManagedPage(entry)) removeManaged(entry.id);
				return managed.get(entry.id) !== entry;
			}

			// Convert one snapshot (or a navigation failure) to a read outcome. A tab discarded
			// above (closed and forgotten) contributes no tabId or origin; a kept tab does.
			function readOutcome(entry: ManagedTab, result: ObserveResult, attempts: number, retries: number): BatchReadOutcome {
				if ("outcome" in result) {
					return {
						outcome: "observed", tabId: entry.id, origin: safePageOrigin(entry.page),
						snapshot: result.snapshot, refs: result.refs, truncated: result.truncated,
						attempts, retries,
						...(result.frames ? { frames: result.frames } : {}),
						...(result.redacted ? { redacted: result.redacted } : {}),
					};
				}
				const kept = managed.get(entry.id) === entry && !entry.page.isClosed();
				return kept
					? { error: result.error, tabId: entry.id, origin: safePageOrigin(entry.page), attempts, retries }
					: { error: result.error, attempts, retries };
			}

			// Read one preexisting managed tab by identity, without making it active.
			async function readTab(tabId: string, batchSignal: AbortSignal): Promise<BatchReadOutcome> {
				const entry = preexisting.get(tabId);
				if (!entry || managed.get(tabId) !== entry) {
					return { error: "Unknown or closed tab. List tabs first." };
				}
				const observation = await snapshotTab(entry, batchSignal, true);
				return readOutcome(entry, observation.result, observation.attempts, observation.retries);
			}

			// Navigate a new URL on its own distinct tab once: shared launch, then the
			// initial blank tab reused only by the first new-URL step (read or extract).
			// Creating tabs never replaces an existing active tab (registerTab only fills
			// an empty active slot), so the old active tab is preserved. A failure is
			// already converted to a read outcome; extract maps it back below.
			async function navigateUrlTab(url: string, batchSignal: AbortSignal): Promise<
				| { entry: ManagedTab; createdTab: boolean }
				| { failure: BatchReadOutcome }
			> {
				sharedLaunch ??= ensureContext(batchSignal);
				const ensured = await sharedLaunch;
				if ("error" in ensured) return { failure: ensured };
				if (batchSignal.aborted) return { failure: { error: CANCELLED } };
				let entry: ManagedTab | undefined;
				let createdTab = false;
				if (!ensured.reused && !initialBlankUsed) {
					const blank = [...managed.values()].find(tab => isBlankPage(tab.page));
					if (blank) {
						entry = blank;
						initialBlankUsed = true;
					}
				}
				// No abort check between the ensured check above and navigation on the blank-tab
				// path (all synchronous), and none is needed before createTab for the same
				// reason; the check after createTab covers that await, discard included.
				if (!entry) {
					entry = await createTab();
					createdTab = true;
					if (!entry) return { failure: { error: BROWSER_UNAVAILABLE } };
					if (batchSignal.aborted) {
						await discardFailedUrlTab(entry, true);
						return { failure: { error: CANCELLED } };
					}
				}
				const nav = await navigateTo(entry, url, batchSignal, ensured.reused);
				if ("error" in nav) {
					await discardFailedUrlTab(entry, createdTab);
					return { failure: readOutcome(entry, { error: nav.error }, 1, 0) };
				}
				return { entry, createdTab };
			}

			// Read a new URL: navigate its tab once, then snapshot that tab.
			async function readUrl(url: string, batchSignal: AbortSignal): Promise<BatchReadOutcome> {
				const nav = await navigateUrlTab(url, batchSignal);
				if ("failure" in nav) return nav.failure;
				const observation = await snapshotTab(nav.entry, batchSignal, true);
				if (!("outcome" in observation.result)) await discardFailedUrlTab(nav.entry, nav.createdTab);
				return readOutcome(nav.entry, observation.result, observation.attempts, observation.retries);
			}

			// Convert one extraction to an extract outcome. A tab discarded above
			// (closed and forgotten) contributes no tabId or origin; a kept tab does.
			function extractOutcome(entry: ManagedTab, result: ExtractResult): BatchExtractOutcome {
				if ("outcome" in result) {
					return {
						outcome: "extracted", tabId: entry.id, origin: safePageOrigin(entry.page), data: result.data,
						...(result.frames ? { frames: result.frames } : {}),
					};
				}
				const kept = managed.get(entry.id) === entry && !entry.page.isClosed();
				return kept
					? { error: result.error, tabId: entry.id, origin: safePageOrigin(entry.page) }
					: { error: result.error };
			}

			// Extract a preexisting managed tab by identity, without making it active
			// or clearing its refs. Extraction runs once; no snapshot retry applies here.
			async function extractExistingTab(tabId: string, request: ExtractRequest, batchSignal: AbortSignal): Promise<BatchExtractOutcome> {
				const entry = preexisting.get(tabId);
				if (!entry || managed.get(tabId) !== entry) {
					return { error: "Unknown or closed tab. List tabs first." };
				}
				return extractOutcome(entry, await extractTab(entry, request, batchSignal));
			}

			// Extract a new URL: navigate its tab once, then extract that tab once.
			// The navigation is never replayed when extraction itself fails.
			async function extractUrl(url: string, request: ExtractRequest, batchSignal: AbortSignal): Promise<BatchExtractOutcome> {
				const nav = await navigateUrlTab(url, batchSignal);
				if ("failure" in nav) {
					const failure = nav.failure;
					if (!("error" in failure)) return { error: "Extraction failed. Try again." };
					const mapped: BatchExtractOutcome = { error: failure.error };
					if (failure.tabId) mapped.tabId = failure.tabId;
					if (failure.origin) mapped.origin = failure.origin;
					return mapped;
				}
				const result = await extractTab(nav.entry, request, batchSignal);
				if (!("outcome" in result)) await discardFailedUrlTab(nav.entry, nav.createdTab);
				return extractOutcome(nav.entry, result);
			}

			// Fetch from a preexisting managed tab by identity: no activation switch, no nested run()
			// queue, refs neither issued nor cleared, and the deny-all confirm behind the batch's
			// strict approval-required stop means a mid-batch mode flip can never bypass prompts.
			async function fetchExistingTab(tabId: string, request: FetchRequest, batchSignal: AbortSignal): Promise<BatchFetchOutcome> {
				const entry = preexisting.get(tabId);
				if (!entry || managed.get(tabId) !== entry) {
					return { error: "Unknown or closed tab. List tabs first." };
				}
				const result = await fetchFromEntry(entry, request, denyConfirm, batchSignal);
				const origin = safePageOrigin(entry.page);
				if ("outcome" in result) {
					const { outcome: _outcome, origin: _origin, ...fetch } = result;
					return { outcome: "fetched", tabId: entry.id, origin, fetch };
				}
				const kept = managed.get(entry.id) === entry && !entry.page.isClosed();
				return {
					error: result.error,
					...(kept ? { tabId: entry.id, origin } : {}),
					...(result.effectiveUrl ? { effectiveUrl: result.effectiveUrl } : {}),
					...(result.status !== undefined ? { status: result.status } : {}),
					...(result.chain ? { chain: result.chain } : {}),
				};
			}

			// Act on a preexisting tab through the normal per-tab path: acted-ref consumption,
			// sibling preservation, login check and safety all run, and approval can never be granted in a batch.
			async function actTab(
				call: { tabId: string; request: BatchActStep["request"] }, batchSignal: AbortSignal,
			): Promise<BatchActOutcome> {
				const entry = preexisting.get(call.tabId);
				if (!entry || managed.get(call.tabId) !== entry) {
					return { error: "Unknown or closed tab. List tabs first." };
				}
				const result = await actOnTab(entry, call.request, denyConfirm, batchSignal);
				const origin = safePageOrigin(entry.page);
				return "outcome" in result
					? {
						outcome: result.outcome, tabId: entry.id, origin,
						...(result.selection ? { selection: result.selection } : {}),
						...(result.rows !== undefined ? { rows: result.rows } : {}),
					}
					: { error: result.error, tabId: entry.id, origin };
			}

			// Hand the validated batch to the scheduler inside this single run() job.
			// Passing stop links caller cancellation and browser generation to its deadline.
			return runBatch(input, {
				read: (call, batchSignal) => call.kind === "url"
					? readUrl(call.url, batchSignal)
					: readTab(call.tabId, batchSignal),
				extract: (call, batchSignal) => call.kind === "url"
					? extractUrl(call.url, call.request, batchSignal)
					: extractExistingTab(call.tabId, call.request, batchSignal),
				fetch: (call, batchSignal) => fetchExistingTab(call.tabId, call.request, batchSignal),
				fetchNeedsApproval: resolvePermissionMode() === "strict",
				act: actTab,
				validateUrl: webAddress,
			}, stop);
		}, signal);
		return "steps" in result ? result : { error: result.error, steps: [] };
	}

	// Save a screenshot (PNG) or PDF of the active managed page as a local file. The
	// destination is the fixed private exports directory (never a caller-chosen path),
	// reserved exclusively before approval so the prompt shows the exact file to be
	// written. Approval names the origin, that destination and the unredacted risk;
	// denial, cancellation, navigation or a login challenge discards the reserved file
	// and writes nothing. Only metadata returns, so no page image reaches the model.
	async function capture(input: unknown, confirm: Confirm, signal?: AbortSignal): Promise<CaptureResult> {
		if (!input || typeof input !== "object" || Array.isArray(input)) {
			return { error: "Use blink_capture with format png or pdf." };
		}
		const request = input as Record<string, unknown>;
		if (Object.keys(request).some(key => key !== "format") || (request.format !== "png" && request.format !== "pdf")) {
			return { error: "Use blink_capture with format png or pdf." };
		}
		const format = request.format;
		return run(async stop => {
			const entry = activeTab();
			if (!entry || entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
			if (stop.aborted) return { error: CANCELLED };
			let changed = false;
			function onNavigation(frame: Frame) {
				if (entry && !entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
			}
			entry.page.on("framenavigated", onNavigation);
			let reserved: Awaited<ReturnType<typeof reserveExport>> | undefined;
			try {
				const blocked = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blocked) return { error: blocked };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) {
					return { error: "Page changed or closed. Nothing was saved." };
				}
				const origin = safePageOrigin(entry.page);
				if (!origin) return { error: NO_PAGE };
				reserved = await reserveExport(format);
				if ("error" in reserved) return reserved;
				const destination = reserved.path;
				let approved = false;
				if (typeof confirm === "function" && !stop.aborted) {
					try {
						approved = await confirm(
							`Save an unredacted ${format.toUpperCase()} capture of ${origin} to this device?\nDestination: ${destination}\nThe file may include sensitive content, including embedded pages. PDFs use the site’s print layout. Blink returns the path and metadata. File contents are never sent to the model by this tool.`,
							stop,
						) === true;
					} catch {
						approved = false;
					}
				}
				if (!approved) {
					return { error: stop.aborted
						? CANCELLED
						: "The user did not approve saving this capture. Nothing was saved." };
				}
				// The page must still be the approved one: no navigation, closure or login
				// challenge while the prompt was open, and the origin must be unchanged.
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
					return { error: "Page changed or closed. Nothing was saved." };
				}
				const blockedAgain = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blockedAgain) return { error: blockedAgain };
				let bytes: Buffer;
				try {
					bytes = format === "png"
						? await entry.page.screenshot({ type: "png" })
						: await entry.page.pdf({ printBackground: true });
				} catch {
					return { error: stop.aborted ? CANCELLED : "Capture failed. Nothing was saved." };
				}
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) {
					return { error: "Page changed or closed. Nothing was saved." };
				}
				try {
					await reserved.handle.writeFile(bytes);
					await reserved.handle.close();
				} catch {
					return { error: "Capture failed. Nothing was saved." };
				}
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) {
					return { error: "Page changed or closed. Nothing was saved." };
				}
				reserved = undefined;
				return { outcome: "exported", format, path: destination, bytes: bytes.byteLength, origin };
			} finally {
				try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
				// Any path that did not finish above (denial, cancel, navigation, failure)
				// removes its reserved file; a completed capture cleared reserved already.
				if (reserved && "handle" in reserved) await discardExport(reserved);
			}
		}, signal);
	}

	// Send one PNG screenshot of the active managed page to the model as Pi image
	// content: the viewport by default, or one bounded full-page capture when
	// fullPage is true. This is capture's safety path without the disk reservation:
	// one browser job, the login-challenge gate before and after any approval, and a
	// main-frame navigation watcher, so a changed, closed or challenged page sends
	// nothing. Strict permission mode prompts on every call (naming the origin and
	// that the unredacted pixels go to the model/provider); balanced/full skip the
	// confirmation entirely, like blink_fetch. Denial, no UI in strict mode (the
	// caller's confirm returns false), cancellation or failure returns no image and
	// writes nothing to disk. A rendered PDF is just the page Chromium shows, so
	// its screenshot includes the PDF viewer's rendered page text, not only the toolbar.
	async function vision(input: unknown, confirm: Confirm, signal?: AbortSignal): Promise<VisionResult> {
		let fullPage = false;
		if (input !== undefined) {
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				return { error: "Use blink_vision with optional fullPage (true) only." };
			}
			const request = input as Record<string, unknown>;
			if (Object.keys(request).some(key => key !== "fullPage") ||
				(request.fullPage !== undefined && typeof request.fullPage !== "boolean")) {
				return { error: "Use blink_vision with optional fullPage (true) only." };
			}
			fullPage = request.fullPage === true;
		}
		return run(async stop => {
			const entry = activeTab();
			if (!entry || entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
			if (stop.aborted) return { error: CANCELLED };
			let changed = false;
			function onNavigation(frame: Frame) {
				if (entry && !entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
			}
			entry.page.on("framenavigated", onNavigation);
			try {
				const blocked = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blocked) return { error: blocked };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed()) {
					return { error: "Page changed or closed. Nothing was sent." };
				}
				const origin = safePageOrigin(entry.page);
				if (!origin) return { error: NO_PAGE };
				// Strict prompts before sending; balanced/full never invoke confirm.
				const strictMode = resolvePermissionMode() === "strict";
				let approved = !strictMode;
				if (strictMode && typeof confirm === "function" && !stop.aborted) {
					try {
						approved = await confirm(
							`Send an unredacted ${fullPage ? "full-page" : "viewport"} screenshot of ${origin} to the model?\nThe exact pixels ${fullPage ? "of the whole page, including content below the visible viewport" : "visible in the managed browser viewport"} — including embedded pages and any sensitive on-screen content — will be returned to the model as an image through your configured model/provider. Nothing is saved to disk by blink_vision. Approve only if those pixels may leave this device to the provider.`,
							stop,
						) === true;
					} catch {
						approved = false;
					}
				}
				if (!approved) {
					return { error: stop.aborted
						? CANCELLED
						: "The user did not approve sending this screenshot to the model. Nothing was sent." };
				}
				// The page must still be the approved one: no navigation, closure or login
				// challenge while the prompt was open, and the origin must be unchanged.
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
					return { error: "Page changed or closed. Nothing was sent." };
				}
				const blockedAgain = await loginBlock(entry.page, stop, () => changed);
				if (stop.aborted) return { error: CANCELLED };
				if (blockedAgain) return { error: blockedAgain };
				let bytes: Buffer;
				try {
					bytes = await entry.page.screenshot({ type: "png", ...(fullPage ? { fullPage: true } : {}) });
				} catch {
					return { error: stop.aborted ? CANCELLED : "Screenshot failed. Nothing was sent." };
				}
				if (stop.aborted) return { error: CANCELLED };
				if (changed || managed.get(entry.id) !== entry || entry.page.isClosed() || safePageOrigin(entry.page) !== origin) {
					return { error: "Page changed or closed. Nothing was sent." };
				}
				if (bytes.byteLength > MAX_VISION_BYTES) {
					return { error: "Screenshot too large. Nothing was sent." };
				}
				return { outcome: "seen", origin, bytes: bytes.byteLength, fullPage, data: bytes.toString("base64") };
			} finally {
				try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
			}
		}, signal);
	}

	// List, add, remove or open explicit user-approved saved sites. List also reports
	// origins already open in managed tabs, kept separate from saved sites: neither
	// state proves sign-in, and nothing navigates until open is explicitly requested.
	// Add and remove ask through the caller's confirm callback before touching disk;
	// no browsing history is ever read or scanned for candidates.
	async function sites(input: unknown, confirm: Confirm, signal?: AbortSignal): Promise<SitesResult> {
		const parsed = parseSitesRequest(input);
		if ("error" in parsed) return parsed;
		const ask = async (message: string): Promise<boolean> => {
			if (signal?.aborted || typeof confirm !== "function") return false;
			try {
				const approved = await confirm(message, signal ?? new AbortController().signal);
				return approved === true && !signal?.aborted;
			} catch {
				return false;
			}
		};
		const notApproved = (what: string): SitesResult => ({
			error: signal?.aborted ? CANCELLED : `The user did not approve ${what}. Nothing was changed.`,
		});
		// Persist one newly approved site, or report the existing record for a re-add.
		const saveNew = (site: SiteInfo, replace?: SiteInfo): SitesResult => {
			const loaded = loadSites();
			if ("error" in loaded) return loaded;
			const existing = loaded.sites.find(saved => saved.url === site.url);
			if (replace && (!existing || existing.name !== replace.name || existing.entryUrl !== replace.entryUrl)) {
				return { error: "Saved site changed during approval. Nothing was changed." };
			}
			if (existing && !replace) return { outcome: "saved", site: existing, alreadySaved: true };
			if (!existing && loaded.sites.length >= 100) return { error: "Saved sites are full (100). Remove a site before saving another." };
			const saveError = saveSites(existing
				? loaded.sites.map(saved => saved === existing ? site : saved)
				: [...loaded.sites, site]);
			return saveError ? { error: saveError } : { outcome: "saved", site };
		};
		if (parsed.action === "list") {
			const loaded = loadSites();
			if ("error" in loaded) return loaded;
			pruneClosed();
			const openOrigins = [...new Set(
				[...managed.values()].flatMap(entry => {
					const origin = safePageOrigin(entry.page);
					return origin ? [origin] : [];
				}),
			)];
			return { outcome: "listed", sites: loaded.sites, openOrigins, cleanup: resolveCleanupMode() };
		}
		if (parsed.action === "add" && "url" in parsed) {
			const loaded = loadSites();
			if ("error" in loaded) return loaded;
			const dashboard = parseSiteUrl(parsed.url);
			if ("error" in dashboard) return dashboard;
			const existing = loaded.sites.find(site => site.url === dashboard.url);
			const checked = parseBookmark(dashboard.url, parsed.name ?? existing?.name, parsed.entryUrl ?? existing?.entryUrl);
			if ("error" in checked) return checked;
			if (existing && existing.name === checked.name && existing.entryUrl === checked.entryUrl) return saveNew(checked);
			const message = [
				existing ? "Update this saved site in pi_blink?" : "Save this site in pi_blink?",
				checked.name, `Dashboard: ${checked.url}`,
				checked.entryUrl && `Open via: ${checked.entryUrl}`,
				"Saving does not sign you in. Only approve public, reusable addresses without secrets.",
			].filter(Boolean).join("\n");
			return await ask(message) ? saveNew(checked, existing) : notApproved("saving this site");
		}
		if (parsed.action === "add") {
			// Bookmark the active page by its origin and pathname only; any query or
			// fragment on the live URL is left behind, never stored or shown as saved.
			return run(async stop => {
				const entry = activeTab();
				if (!entry || entry.page.isClosed() || !webAddress(entry.page.url())) return { error: NO_PAGE };
				let changed = false;
				function onNavigation(frame: Frame) {
					if (entry && !entry.page.isClosed() && frame === entry.page.mainFrame()) changed = true;
				}
				entry.page.on("framenavigated", onNavigation);
				try {
					const derive = (): { url: string; origin: string } | { error: string } => {
						if (managed.get(entry.id) !== entry || entry.page.isClosed()) return { error: NO_PAGE };
						const live = URL.parse(entry.page.url());
						if (!live || live.username || live.password) return { error: NO_PAGE };
						return parseSiteUrl(`${live.origin}${live.pathname || "/"}`);
					};
					const candidate = derive();
					if ("error" in candidate) return candidate;
					let approved = false;
					if (typeof confirm === "function" && !stop.aborted) {
						try {
							approved = await confirm(`Save the active page as a site in pi_blink?\n${candidate.url}\nOnly this safe origin and landing path are recorded; any query or fragment is not stored. Saving does not sign you in there, and the site is opened only when explicitly requested.`, stop) === true;
						} catch {
							approved = false;
						}
					}
					if (!approved) {
						return { error: stop.aborted ? CANCELLED : "The user did not approve saving this site. Nothing was changed." };
					}
					if (stop.aborted) return { error: CANCELLED };
					const again = derive();
					if (changed || "error" in again || again.url !== candidate.url) {
						return { error: "Page changed or closed. Nothing was changed." };
					}
					return saveNew(makeSite(candidate.url));
				} finally {
					try { entry.page.off("framenavigated", onNavigation); } catch { /* already gone */ }
				}
			}, signal);
		}
		const loaded = loadSites();
		if ("error" in loaded) return loaded;
		const site: SiteInfo | undefined = loaded.sites.find(entry => entry.id === parsed.id);
		if (!site) return { error: "Unknown saved site. List sites first." };
		if (parsed.action === "remove") {
			const approved = await ask(`Remove this saved site from pi_blink?\n${site.url}\nThis removes only the saved landing page. It does not sign you out of the site or close any open tab.`);
			if (!approved) return notApproved("removing this site");
			// Another session may have changed unrelated bookmarks during approval.
			const latest = loadSites();
			if ("error" in latest) return latest;
			const saveError = saveSites(latest.sites.filter(entry => entry.id !== site.id));
			return saveError ? { error: saveError } : { outcome: "removed", id: site.id };
		}
		// Open explicitly requested saved site in a new managed tab, reusing the tabs
		// path. The saved origin is reported as the site's origin, never as signed in.
		const opened = await tabs({ action: "open", url: site.entryUrl ?? site.url }, signal, site.entryUrl ? site.url : undefined);
		if (!("outcome" in opened)) return opened;
		if (opened.outcome !== "opened") return { error: "Saved site could not be opened." };
		const openedTab: Extract<TabsResult, { outcome: "opened" }> = {
			outcome: "opened", tabId: opened.tabId, active: true, status: opened.status,
			...(opened.origin ? { origin: opened.origin } : {}),
			...(opened.effectiveUrl ? { effectiveUrl: opened.effectiveUrl } : {}),
			...(opened.exact === false ? { exact: false } : {}),
		};
		return { ...openedTab, site };
	}

	// Start or reuse the browser without navigating.
	async function start(signal?: AbortSignal): Promise<StartResult> {
		return run(async stop => {
			const ensured = await ensureContext(stop);
			if ("error" in ensured) return ensured;
			const entry = activeTab();
			return entry
				? { outcome: "started", reused: ensured.reused, activeTabId: entry.id }
				: { outcome: "started", reused: ensured.reused };
		}, signal);
	}

	// Stop the browser for later restart, keeping the profile on disk.
	async function stop(signal?: AbortSignal): Promise<StopResult> {
		return runControl<StopResult>(async () => (
			await closeContext()
				? { outcome: "stopped" }
				: { error: "Browser could not be closed. It is still running." }
		), signal);
	}

	// Cancel pending agent work, close managed tabs only, and keep saved authentication.
	async function reset(signal?: AbortSignal): Promise<ResetResult> {
		return runControl<ResetResult>(async () => {
			let failed = false;
			for (const entry of [...managed.values()]) {
				if (await closeManagedPage(entry)) removeManaged(entry.id);
				else failed = true;
			}
			if (context?.isClosed()) forgetBrowser();
			return failed
				? { error: "Reset failed. Some managed tabs could not be closed." }
				: { outcome: "reset" };
		}, signal);
	}

	// Report connection state without launching the browser or reading any page.
	function status(): BrowserStatus {
		if (context && context.isClosed()) forgetBrowser();
		else pruneClosed();
		const running = !!context && !context.isClosed();
		const result: BrowserStatus = {
			state: running ? "running" : "stopped",
			browser: launchedMode ?? resolveBrowserMode(),
			headless: running ? launchedHeadless : getBlinkConfig().headless,
			busy: !!active,
			authPending: authActive,
			...(manualChromePending ? { manualChrome: true } : {}),
			managedTabs: managed.size,
		};
		if (activeTabId) result.activeTabId = activeTabId;
		return result;
	}

	// Give SSO redirects a short grace period. Retry only verification, never navigation.
	async function verifyLanding(page: Page, expectedOrigin: string, signal: AbortSignal): Promise<ManualAuthResult> {
		const deadline = Date.now() + 5_000;
		do {
			const previous = page.url();
			await delay(250, undefined, { signal }).catch(() => undefined);
			const result = await verifyAuthPage(page, expectedOrigin, signal);
			if (signal.aborted || page.isClosed() || Date.now() >= deadline && "error" in result) return result;
			if ("error" in result || previous !== page.url()) continue;
			const live = URL.parse(previous);
			if (!live || live.username || live.password || live.origin !== expectedOrigin) return result;
			const dashboard = parseSiteUrl(live.origin + live.pathname);
			return "error" in dashboard ? result : { ...result, dashboardUrl: dashboard.url };
		} while (Date.now() < deadline);
		return { error: "Sign-in redirects did not settle. No access was verified." };
	}

	// Blank a sign-in tab after failed handback so an unfinished login is never exposed to the agent.
	async function failClosedAuth(entry: ManagedTab, message: string): Promise<ManualAuthResult> {
		entry.targets.clear();
		for (const tab of managed.values()) tab.targets.clear();
		try {
			if (context && !context.isClosed() && !entry.page.isClosed()) {
				await entry.page.goto("about:blank", { timeout: 5_000 }).catch(() => undefined);
				if (!entry.page.isClosed() && !isBlankPage(entry.page)) {
					removeManaged(entry.id);
					await entry.page.close().catch(() => undefined);
				}
				// Count all pages, not just managed tabs: never close a user's other windows.
				if (!launchedHeadless && context?.pages().length === 0) await closeContext();
			} else if (context?.isClosed()) {
				forgetBrowser();
			}
		} catch {
			if (context?.isClosed()) forgetBrowser();
		}
		return { error: message };
	}

	// Chrome-mode sign-in, phase 1: open the dedicated profile in a regular visible Chrome
	// window (plain spawn: no Playwright, no debugging flags, sandbox intact), hand control
	// to the user, and resume only after that window is manually quit. Phase 2 relaunches
	// through ensureContext (channel "chrome", same profile), navigates to the requested
	// site, and runs the same verification as the Chromium path. Never kills the window:
	// a still-open Chrome makes later launches fail locked instead of being forced closed.
	async function manualChromeAuth(url: string, handback: ManualAuthHandback, stop: AbortSignal): Promise<ManualAuthResult> {
		const expectedOrigin = safeOrigin(url);
		if (!expectedOrigin) return { error: "Use /blink auth with a full HTTP(S) URL without embedded credentials." };
		if (context && !context.isClosed()) {
			return { error: "Stop the managed browser first with /blink stop so the dedicated Blink Chrome profile is free for manual sign-in. Nothing was switched or closed." };
		}
		if (!await closeContext()) return { error: "Browser could not be closed. It is still running; nothing was switched." };
		const executable = findChromeExecutable();
		if (!executable) return { error: CHROME_NOT_FOUND };
		ensureChromeDirs();
		const profileDir = profileDirectoryFor("chrome");
		let releaseManual: (() => Promise<void>) | undefined;
		manualChromePending = true;
		// shortcut: on Windows the spawned chrome.exe launcher may exit while the real
		// Chrome window lives on, so quit is confirmed by the handback plus Chrome's own
		// profile singleton disappearing (tracked from spawn), never by the stub alone.
		let sawSingleton = false;
		let childExited = false;
		let child: ReturnType<typeof spawn> | undefined;
		const watchSingleton = setInterval(() => {
			if (chromeSingletonPresent(profileDir)) sawSingleton = true;
		}, 200);
		try {
			try {
				releaseManual = await prepareProfile(profileDir, stop);
			} catch (error) {
				return { error: stop.aborted ? CANCELLED : error instanceof Error && error.message ? error.message : CHROME_UNAVAILABLE };
			}
			if (stop.aborted) return { error: CANCELLED };
			try {
				child = spawn(executable, [
					`--user-data-dir=${profileDir}`,
					"--disable-background-mode",
					"--no-first-run",
					url,
				], { detached: true, stdio: "ignore" });
			} catch {
				return { error: CHROME_UNAVAILABLE };
			}
			child.once("exit", () => { childExited = true; });
			child.once("error", () => { childExited = true; });
			child.unref();
			// Race the explicit handback against cancellation, like waitForHandback for pages.
			let onAbort: (() => void) | undefined;
			const stopped = new Promise<false>(resolve => {
				onAbort = () => resolve(false);
				if (stop.aborted) resolve(false);
				else stop.addEventListener("abort", onAbort, { once: true });
			});
			let handed = false;
			try {
				handed = await Promise.race([
					Promise.resolve().then(() => handback(stop)).then(value => value === true).catch(() => false),
					stopped,
				]) === true;
			} finally {
				if (onAbort) stop.removeEventListener("abort", onAbort);
			}
			if (!handed) {
				return { error: stop.aborted
					? "Sign-in cancelled. No access was verified. If the dedicated Blink Chrome window is still open, quit it fully before trying again."
					: "Sign-in was not confirmed by the user. No access was verified. If the dedicated Blink Chrome window is still open, quit it fully before trying again." };
			}
			// The user confirmed having quit Chrome; verify the profile is actually free
			// before automatically resuming on it, waiting briefly for a late quit.
			clearInterval(watchSingleton);
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline) {
				if (stop.aborted) return { error: "Sign-in cancelled. No access was verified." };
				if (chromeSingletonPresent(profileDir)) sawSingleton = true;
				else if (sawSingleton || childExited) break;
				await new Promise(resolve => setTimeout(resolve, 200));
			}
			if (chromeSingletonPresent(profileDir) || (!sawSingleton && !childExited)) {
				return { error: "Dedicated Blink Chrome is still running. Quit that Chrome window completely, then run /blink auth with the same URL again to verify your session. No access was verified." };
			}
			await releaseManual();
			releaseManual = undefined;
			manualChromePending = false;
			// Phase 2: resume on the same dedicated profile through Playwright.
			const ensured = await ensureContext(stop);
			if ("error" in ensured) return ensured;
			for (const tab of managed.values()) tab.targets.clear();
			const entry = activeTab() ?? await createTab();
			if (!entry) return { error: CHROME_UNAVAILABLE };
			activeTabId = entry.id;
			try {
				const response = await entry.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000, signal: stop });
				if (response && response.status() >= 400) throw new Error("http status");
			} catch {
				return failClosedAuth(entry, stop.aborted ? "Sign-in cancelled. No access was verified." : "Sign-in page could not be loaded. No access was verified.");
			}
			if (stop.aborted) return failClosedAuth(entry, "Sign-in cancelled. No access was verified.");
			if (!safePageOrigin(entry.page)) return failClosedAuth(entry, "Sign-in page is not a web page. No access was verified.");
			const verified = await verifyLanding(entry.page, expectedOrigin, stop);
			if ("error" in verified) return failClosedAuth(entry, verified.error);
			for (const tab of managed.values()) tab.targets.clear();
			return verified;
		} finally {
			clearInterval(watchSingleton);
			manualChromePending = false;
			if (releaseManual && child && !childExited) {
				// Cancellation must not let logout erase a profile still used by manual Chrome.
				const unlock = releaseManual;
				child.once("close", () => { void unlock().catch(() => undefined); });
			} else if (releaseManual) await releaseManual();
		}
	}

	// Hold exclusive control for a human sign-in, then verify origin, usability and no login form.
	async function manualAuth(
		request: ManualAuthRequest,
		handback: ManualAuthHandback,
		signal?: AbortSignal,
		confirm?: Confirm,
	): Promise<ManualAuthResult> {
		if (
			!request || typeof request !== "object" || Array.isArray(request) ||
			Object.keys(request).some(key => key !== "url") ||
			(request.url !== undefined && typeof request.url !== "string")
		) {
			return { error: "Use /blink auth with an optional full HTTP(S) URL without embedded credentials." };
		}
		let url = request.url === undefined ? undefined : webAddress(request.url);
		if (request.url !== undefined && !url) {
			return { error: "Use a full HTTP(S) URL without embedded credentials." };
		}
		if (typeof handback !== "function") {
			return { error: "Manual sign-in handback is unavailable. No access was verified." };
		}
		if (shuttingDown || signal?.aborted) return { error: CANCELLED };
		if (active) return { error: authActive ? "Browser busy: sign-in is already in progress." : BUSY };
		authActive = true;
		const job = (async (): Promise<ManualAuthResult> => {
			const stop = signal ? AbortSignal.any([signal, generation.signal]) : generation.signal;
			let entry: ManagedTab | undefined;
			try {
				// Chrome mode signs in manually in regular Chrome first (see manualChromeAuth);
				// it needs the requested URL so the automated phase can verify that same site.
				if (resolveBrowserMode() === "chrome") {
					if (!url) return { error: "Google Chrome sign-in needs a URL so Blink can verify the same site afterwards. Run /blink auth <url> with a full HTTP(S) URL." };
					return await manualChromeAuth(url, handback, stop);
				}
				// A live headless context cannot be made visible without closing its tabs.
				if (launchedHeadless && context && !context.isClosed()) {
					url ??= webAddress(activeTab()?.page.url() ?? "");
					if (!url) return { error: "No web page is open for sign-in. Run /blink auth <url>." };
					const message = `Restart Chromium in a visible window for sign-in at ${safeOrigin(url)}? This closes all Blink tabs and may discard unsaved edits. The window stays visible until /blink stop.`;
					if (!await confirm?.(message, stop) || stop.aborted) return { error: "Sign-in cancelled. No tabs were closed." };
					if (!await closeContext()) return { error: "Could not restart Chromium. Run /blink stop before signing in." };
				}
				const ensured = await ensureContext(stop, false);
				if ("error" in ensured) return ensured;
				// No pre-sign-in refs may survive handing the browser to the user.
				for (const tab of managed.values()) tab.targets.clear();
				let expectedOrigin: string;
				if (url) {
					entry = activeTab() ?? await createTab();
					if (!entry) return { error: BROWSER_UNAVAILABLE };
					activeTabId = entry.id;
					// Navigating this tab to sign in would discard any unsaved Blink edits
					// on it, so it needs the same explicit leave approval as blink_open.
					if (!await confirmDiscard(entry, confirm, stop)) {
						return { error: stop.aborted
							? CANCELLED
							: "Sign-in navigation blocked because the active tab may have unsaved pi_blink edits and leaving was not approved. Nothing was navigated. No access was verified." };
					}
					expectedOrigin = safeOrigin(url)!;
					try {
						const response = await entry.page.goto(url, {
							waitUntil: "domcontentloaded",
							timeout: 30_000,
							signal: stop,
						});
						if (response && response.status() >= 400) throw new Error("http status");
					} catch {
						return failClosedAuth(entry, stop.aborted
							? "Sign-in cancelled. No access was verified."
							: "Sign-in page could not be loaded. No access was verified.");
					}
					if (stop.aborted) return failClosedAuth(entry, "Sign-in cancelled. No access was verified.");
					if (!safePageOrigin(entry.page)) {
						return failClosedAuth(entry, "Sign-in page is not a web page. No access was verified.");
					}
				} else {
					entry = activeTab();
					if (!entry || entry.page.isClosed() || !webAddress(entry.page.url())) {
						return { error: "No web page is open for sign-in. Call blink_open first, or run /blink auth with a URL." };
					}
					expectedOrigin = safePageOrigin(entry.page)!;
				}
				const signInTab = entry;
				if (!signInTab) return { error: "Sign-in failed. No access was verified." };
				await signInTab.page.bringToFront().catch(() => undefined);
				const handed = await waitForHandback(signInTab.page, handback, stop);
				if (handed === "closed") {
					if (context?.isClosed()) forgetBrowser();
					return { error: SIGN_IN_CLOSED };
				}
				if (handed !== true) {
					return failClosedAuth(signInTab, stop.aborted
						? "Sign-in cancelled. No access was verified."
						: "Sign-in was not confirmed by the user. No access was verified.");
				}
				const verified = await verifyLanding(signInTab.page, expectedOrigin, stop);
				if ("error" in verified) return failClosedAuth(signInTab, verified.error);
				for (const tab of managed.values()) tab.targets.clear();
				return verified;
			} catch {
				if (entry) return failClosedAuth(entry, "Sign-in failed. No access was verified.");
				return { error: "Sign-in failed. No access was verified." };
			}
		})();
		active = job;
		activeKind = "auth";
		try {
			return await job;
		} finally {
			authActive = false;
			if (active === job) {
				active = undefined;
				activeKind = undefined;
			}
		}
	}

	// Close the browser fully, then run trusted profile cleanup for a confirmed logout.
	// Only the effective mode's dedicated profile is erased; the other mode's Blink
	// profile (and any personal Chrome profile, never used here) is left untouched.
	async function cleanupProfile(cleanup: ProfileCleanup, approvedMode: BrowserMode, signal?: AbortSignal): Promise<ProfileCleanupResult> {
		if (typeof cleanup !== "function") return { error: "Profile cleanup is unavailable." };
		return runControl<ProfileCleanupResult>(async () => {
			if ((launchedMode ?? resolveBrowserMode()) !== approvedMode) {
				return { error: "Browser mode changed during approval. Nothing was erased." };
			}
			const directory = profileDirectoryFor(approvedMode);
			if (!await closeContext()) {
				return { error: "Profile cleanup failed. The browser is still running." };
			}
			if (signal?.aborted) return { error: CANCELLED };
			try {
				await cleanup(directory, signal ?? generation.signal);
			} catch {
				return { error: "Profile cleanup failed. The browser is stopped." };
			}
			return signal?.aborted ? { error: CANCELLED } : { outcome: "cleaned" };
		}, signal);
	}

	// Stop pending work permanently, wait for it to settle, then close the managed browser.
	async function close() {
		if (closePromise) return closePromise;
		shuttingDown = true;
		closePromise = (async () => {
			generation.abort();
			const prior = active;
			if (prior) await prior.catch(() => undefined);
			await closeContext();
		})();
		return closePromise;
	}

	return { open, tabs, observe, act, extract, fetchData, batch, capture, vision, sites, start, stop, reset, status, manualAuth, cleanupProfile, close, shutdown: close };
}
