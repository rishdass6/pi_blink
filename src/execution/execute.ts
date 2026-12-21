/**
 * Purpose: Perform one browser action and optionally check its result.
 * Role: ../browser/browser.ts supplies the page and target. ./safety.ts and ../observation/observe.ts help check them.
 * Flow: Validate the request. For interactions, get any required approval and recheck the target
 * before acting once. Hover and scroll skip approval but keep the same identity/origin recheck,
 * so a preserved sibling ref can never silently land on a replaced control. If text was requested,
 * wait for it inside its region scope (main by default, so nav/header/footer shell text never
 * verifies) and report whether it appeared. A wait may instead require a populated table
 * (minRows data rows in scope), or carry milliseconds alone for a bounded abortable
 * pause that proves nothing about readiness. A ref-less scroll (pixels, no ref) instead
 * wheels the viewport itself once, by the same bounded signed amount on ordinary pages
 * and on Chromium's PDF viewer, and can verify expectText afterwards like any scroll.
 * A fill is also checked internally against the control's actual
 * value and a native select against its selected option (see below); neither the typed value
 * nor an option value is ever returned. Identity is rechecked after approval: ordinary
 * controls are proven cheaply on the live ref (native role+exact name intersected with
 * the ref, plus its own flags/kind), with the full snapshot kept for selects and
 * sensitive/redacted/uncertain labels. A successful standalone click/press/select
 * with no expectText then takes one bounded event-driven wait (load plus 500ms DOM-quiet,
 * waiting out visible loading indicators where detected, capped at 5s; cancel still reports
 * performed, ref consumed);
 * explicit verification, hover/scroll, fill, grouped fields and waits get no extra
 * wait, and the browser layer reuses that single wait before an after read.
 * Content probes are the fixed probeContent in
 * ../observation/document.ts, polled here until the shared wait timeout. A grouped
 * fill/select (executeGroupAction) preflights every field, asks once, then revalidates
 * identity, sensitivity, option identity and origin per step before dispatching each
 * field once; any navigation, cancellation, stale target, uncertainty or failure stops
 * the group and reports only the fields already completed, without values or replay.
 * Standalone native select is verified after its single dispatch; if that dispatch
 * replaced the control (leaving the snapshot locator stale), verification falls back
 * to a read-only fresh read of the same unique select by the DOM id, origin and label
 * captured before dispatch, checking the resolved selection there. Grouped selects
 * get no such fallback.
 */
import type { Frame, Locator, Page } from "playwright";
import { resolveInteractMode, resolvePermissionMode } from "../config.js";
import { abortable } from "../browser/abortable.js";
import { probeContent } from "../observation/document.js";
import type { ContentProbe, ContentProbeArg } from "../observation/document.js";
import { observePage } from "../observation/observe.js";
import { confirmationMessage, groupConfirmationMessage, inspectSelect, inspectTarget, routineNavigation, validateGroupFields, validateRequest } from "./safety.js";
import type { SelectInspection } from "./safety.js";
import type { ActionRequest, ActionResult, Confirm, GroupActionResult, GroupField, GroupFieldResult, Target } from "../types.js";

export const stale = "The target is missing or changed. Call blink_observe again.";
const cancelled = "Action cancelled before dispatch.";
const timeout = 5_000;
// Bounded internal checks after dispatch, and for a dependent select option to enable.
const verifyTimeout = 2_000;
// Bounded adaptive post-action wait (see waitPostAction): load + 500ms DOM-quiet, ≤5s.
const postActionCapMs = 5_000;
const postActionQuietMs = 500;
const selectWaitMs = 3_000;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Bounded standalone delay: resolves true after the full pause, false promptly on abort
// (caller signal or batch deadline); the timer is cleared either way so nothing lingers.
function delay(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise(resolve => {
		const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(true); }, ms);
		const onAbort = () => { clearTimeout(timer); resolve(false); };
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// One scoped content probe: exact visible text and/or populated rows inside the region.
// A probe that fails to run (detached frame mid-navigation) reads as "not yet".
async function probeOnce(page: Page, spec: ContentProbeArg, signal: AbortSignal): Promise<ContentProbe | undefined> {
	try {
		const probe = await abortable(signal, () => page.evaluate(probeContent, spec));
		if (probe && typeof probe.found === "boolean") {
			return {
				found: probe.found,
				rows: typeof probe.rows === "number" && Number.isFinite(probe.rows) ? probe.rows : 0,
				scopeFound: probe.scopeFound !== false,
			};
		}
	} catch {
		return undefined;
	}
	return undefined;
}

// Poll the scoped probe until it matches, the caller cancels, the page closes, or the
// wait timeout passes. The last probe is kept so a never-found region stays distinct
// from text that simply never appeared.
async function pollContent(page: Page, spec: ContentProbeArg, signal: AbortSignal): Promise<ContentProbe> {
	let last: ContentProbe = { found: false, rows: 0, scopeFound: true };
	const deadline = Date.now() + timeout;
	for (;;) {
		if (signal.aborted || page.isClosed()) return last;
		const probe = await probeOnce(page, spec, signal);
		if (probe) {
			last = probe;
			if (probe.found) return probe;
		}
		if (signal.aborted || page.isClosed() || Date.now() >= deadline) return last;
		await pause(100);
	}
}

// Use the same scoped probe for a standalone wait and for verifying an
// action. A match before an action can't prove the action changed the page.
async function verify(page: Page, request: ActionRequest, signal: AbortSignal, performed: boolean, selection?: string): Promise<ActionResult> {
	const probe = await pollContent(page, {
		text: request.expectText,
		region: request.region,
		minRows: request.minRows,
		minItems: request.minItems,
	}, signal);
	if (probe.found) {
		return {
			outcome: "verified",
			...(selection ? { selection } : {}),
			...(request.minRows !== undefined ? { rows: probe.rows } : {}),
		};
	}
	if (performed) return { error: "Action performed but not verified. Observe again before retrying." };
	if (signal.aborted) return { error: "Wait cancelled." };
	if (request.region && request.region.toLowerCase() !== "main" && !probe.scopeFound) {
		return { error: "Region not found. Observe again and use a named region from the page." };
	}
	if (request.minItems !== undefined) return { error: "Could not verify the requested content and visible item count. Use blink_observe to check the active page and scope, then adjust the text, region, or minItems condition and rerun the wait." };
	if (request.minRows !== undefined && !request.expectText) return { error: "Could not verify the expected table rows. Use blink_observe to check the active page and region, then adjust minRows and rerun the wait." };
	return { error: "Could not verify the expected text. Use blink_observe to check the active page and scope, then adjust expectText, region, or any row/item threshold and rerun the wait." };
}

// DOM-quiet from inside the page: content and loading/visibility attribute mutations reset the timer.
// If that settles while a visible loading signal remains, poll until it disappears or the hard
// cap; hidden, transparent and off-viewport candidates do not delay the read.
function domQuiet({ quiet, cap }: { quiet: number; cap: number }): Promise<boolean> {
	return new Promise(resolve => {
		let timer: ReturnType<typeof setTimeout>, hard: ReturnType<typeof setTimeout>;
		const selector = '[aria-busy="true"], [role="progressbar"], [role="status"], [data-loading="true"], [data-testid*="spinner" i], [data-testid*="loading" i], [aria-label*="loading" i], [aria-label*="please wait" i], [class*="spinner" i], [class*="loader" i], [class*="loading" i]';
		const loadingText = /\b(?:loading|please\s+wait)\b/i;
		function visibleLoading() {
			for (const element of Array.from(document.querySelectorAll(selector))) {
				const role = element.getAttribute("role")?.toLowerCase();
				const className = element.getAttribute("class") ?? "";
				const explicit = element.getAttribute("aria-busy") === "true" ||
					(role === "progressbar" && !element.hasAttribute("aria-valuenow")) ||
					element.getAttribute("data-loading") === "true" || /(?:spinner|loading)/i.test(element.getAttribute("data-testid") ?? "") ||
					loadingText.test(element.getAttribute("aria-label") ?? "") ||
					/(?:^|[^a-z0-9])(?:spinner|loader|loading)(?:$|[^a-z0-9])/i.test(className) ||
					(role === "status" && loadingText.test(element.textContent ?? ""));
				if (!explicit) continue;
				let visible = true;
				for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
					const style = getComputedStyle(ancestor);
					if (ancestor.hasAttribute("hidden") || ancestor.getAttribute("aria-hidden") === "true" ||
						style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) <= 0.01) {
						visible = false;
						break;
					}
				}
				if (!visible || !element.getClientRects().length) continue;
				const rect = element.getBoundingClientRect();
				if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth) return true;
			}
			return false;
		}
		function check() {
			if (visibleLoading()) timer = setTimeout(check, 100);
			else finish();
		}
		const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(check, quiet); });
		function finish() { observer.disconnect(); clearTimeout(timer); clearTimeout(hard); resolve(true); }
		timer = setTimeout(check, Math.min(quiet, cap));
		hard = setTimeout(finish, cap);
		observer.observe(document.documentElement, {
			childList: true, characterData: true, subtree: true, attributes: true,
			attributeFilter: ["aria-busy", "aria-hidden", "aria-label", "aria-valuenow", "class", "data-loading", "data-testid", "hidden", "role", "style"],
		});
	});
}

// Load and DOM quiet share one deadline, even if navigation replaces the document.
export async function waitPostAction(page: Page, signal: AbortSignal): Promise<void> {
	const deadline = Date.now() + postActionCapMs;
	const stop = AbortSignal.any([signal, AbortSignal.timeout(postActionCapMs)]);
	while (!stop.aborted && !page.isClosed()) {
		try {
			await page.waitForLoadState("load", { signal: stop });
			const cap = deadline - Date.now();
			if (cap <= 0) return;
			await abortable(stop, () => page.evaluate(domQuiet, { quiet: postActionQuietMs, cap }));
			return;
		} catch {
			// A redirect may destroy the execution context. Retry only the readiness check.
			if (page.isClosed() || !await delay(75, stop)) return;
		}
	}
}

// Recheck after approval: ordinary controls are proven on the live ref by role+exact-name
// intersected with the ref (no snapshot, so siblings stay valid) plus one flags/kind
// evaluate; selects, passwords, redacted/truncated labels and mismatches fall back fully.
async function stillCurrent(page: Page, target: Target, signal: AbortSignal, option?: string) {
	const snapshotCurrent = async (): Promise<{ selection?: string } | undefined> => {
		let match: { selection?: string } | undefined;
		const result = await observePage(page, signal, (current, safeLabel) => {
			if (current.ref === target.ref && current.label === target.label) {
				match = { selection: option ? safeLabel(option) : undefined };
			}
			return current.ref;
		}, undefined, { focusRef: target.ref });
		return "outcome" in result ? match : undefined;
	};
	if (option !== undefined || !/^(?:f\d+)?e\d+$/.test(target.ref) || target.label.includes("[redacted]") || target.label.includes("\u2026")) return snapshotCurrent();
	// Stored labels join role, flags, name, kind with single spaces (empty names leave a
	// double space); collapse, read leading flags and trailing field kind back. Misreads fall back.
	const words = target.label.replace(/\s+/g, " ").trim().split(" ");
	const role = words.shift() ?? "";
	const fieldRoles = new Set(["textbox", "searchbox", "spinbutton", "combobox", "slider"]);
	if (!/^(button|link|checkbox|radio|switch|listbox|option|tab|menuitem|menuitemcheckbox|menuitemradio|treeitem|gridcell|textbox|searchbox|spinbutton|combobox|slider)$/.test(role)) return snapshotCurrent();
	const flags: string[] = [];
	while (words.length && /^(disabled|checked|selected|pressed|expanded|required|invalid)=(true|mixed)$/.test(words[0])) flags.push(words.shift()!);
	const rest = words.join(" ");
	let name = rest, kind = "";
	const suffix = fieldRoles.has(role) ? rest.match(/^(?:(.*) )?\((input(?: type=[a-z]+)?|textarea|select|contenteditable)\)$/) : undefined;
	if (suffix) { name = suffix[1] ?? ""; kind = suffix[2]; }
	if (kind === "input type=password") return snapshotCurrent();
	const locator = page.getByRef(target.ref);
	try {
		if (await abortable(signal, () => locator.and(page.getByRole(role as "button", { name, exact: true })).count()) !== 1) return snapshotCurrent();
		const probe = await abortable(signal, () => locator.evaluate(element => {
			const state = (attrName: string, mixed = false) => { const value = element.getAttribute(attrName); return value === "true" ? true : value === "mixed" && mixed ? "mixed" : value === null || value === "false" ? undefined : "odd"; };
			const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : "", invalid = element.getAttribute("aria-invalid");
			const found: string[] = [], add = (key: string, value: unknown) => { if (value !== undefined) found.push(`${key}=${value}`); };
			add("disabled", (element as HTMLButtonElement).disabled === true ? true : state("aria-disabled"));
			add("checked", element instanceof HTMLInputElement && (type === "checkbox" || type === "radio") && element.checked ? true : state("aria-checked", true));
			add("selected", state("aria-selected"));
			add("pressed", state("aria-pressed", true));
			add("expanded", state("aria-expanded"));
			add("required", (element as HTMLInputElement).required === true ? true : state("aria-required"));
			add("invalid", invalid === "true" ? true : invalid === null || invalid === "false" || invalid === "" ? undefined : "odd");
			const html = element as HTMLElement;
			const elementKind = html.isContentEditable && !html.parentElement?.isContentEditable ? "contenteditable"
				: element.localName === "textarea" ? "textarea" : element.localName === "select" ? "select"
				: element.localName === "input" ? (type && type !== "text" ? `input type=${type}` : "input") : "";
			return { flags: found, kind: elementKind };
		}, undefined, { timeout: 5_000 }));
		if (!probe || probe.flags.join(" ") !== flags.join(" ") || (fieldRoles.has(role) && probe.kind !== kind)) return snapshotCurrent();
		return {};
	} catch {
		return signal.aborted ? undefined : snapshotCurrent();
	}
}

// Wait for a dependent native option to appear and enable, keeping the last distinct
// state (missing/disabled/ambiguous) so a pre-dispatch failure never poses as uncertainty.
async function resolveSelect(locator: Locator, wanted: string, signal: AbortSignal): Promise<SelectInspection> {
	let last: SelectInspection = { state: "missing" };
	const deadline = Date.now() + selectWaitMs;
	for (;;) {
		try {
			last = await inspectSelect(locator, wanted, signal);
			if (last.state === "ready" || last.state === "not-select") return last;
		} catch {
			if (signal.aborted) return last;
		}
		if (signal.aborted || Date.now() >= deadline) return last;
		await pause(100);
	}
}

function selectError(state: SelectInspection["state"]): string {
	switch (state) {
		case "disabled": return "Select option is disabled. It may depend on another control; enable it first, observe again, and retry. No action taken.";
		case "ambiguous": return "Select option is ambiguous: more than one enabled option matches exactly. No action taken. Observe again.";
		case "not-select": return "Select needs a native dropdown.";
		default: return "Select option not found after waiting for an exact label/value match. Observe again and use an option label from the latest snapshot. No action taken.";
	}
}

// Compare the fill against the control's actual value inside the page; only a boolean
// comes back, so no typed value reaches a result. Editors get one deliberate relaxation:
// paragraph boundaries surface as blank innerText lines, so empty lines are dropped on
// both sides (shortcut: blank-line counts in an editor are not verified exactly).
async function fillMatches(locator: Locator, value: string, signal: AbortSignal): Promise<boolean> {
	const deadline = Date.now() + verifyTimeout;
	for (;;) {
		try {
			const ok = await locator.evaluate((element, expected) => {
				const normText = (text: string) => text.replace(/\r\n?/g, "\n");
				const normEditor = (text: string) => normText(text).split("\n").map(line => line.trimEnd()).filter(line => line.trim()).join("\n");
				const html = element as HTMLElement;
				if (html.isContentEditable && !html.parentElement?.isContentEditable) {
					return normEditor(html.innerText ?? html.textContent ?? "") === normEditor(expected);
				}
				return normText((element as HTMLInputElement).value ?? "") === normText(expected);
			}, value, { timeout: 1_000, signal });
			if (ok) return true;
		} catch {
			if (signal.aborted) return false;
		}
		if (signal.aborted || Date.now() >= deadline) return false;
		await pause(50);
	}
}

// Confirm the selected option is the resolved one, again by boolean only. The internal
// value stays in this module; only its bounded label may reach a result.
async function selectedMatches(locator: Locator, match: Extract<SelectInspection, { state: "ready" }>, signal: AbortSignal): Promise<boolean> {
	const deadline = Date.now() + verifyTimeout;
	for (;;) {
		try {
			const ok = await locator.evaluate((element, wanted) => {
				const select = element as HTMLSelectElement;
				const chosen = select.selectedOptions[0];
				if (!chosen) return false;
				return chosen.value === wanted.value && chosen.label === wanted.label;
			}, { value: match.value, label: match.label }, { timeout: 1_000, signal });
			if (ok) return true;
		} catch {
			if (signal.aborted) return false;
		}
		if (signal.aborted || Date.now() >= deadline) return false;
		await pause(50);
	}
}

// Stable identity of one native select, captured before dispatch so a control replaced
// by its own change handler can be re-read afterwards. Only boolean verdicts leave this
// module; the id/label/value themselves are never returned in a result.
type SelectIdentity = { id: string; origin: string; tag: string; label: string };
type SelectRead = SelectIdentity & { value?: string; selectedLabel?: string };

// Read the unique select carrying this DOM id, wherever it now sits. Missing or
// duplicated ids read as undefined (fail closed), never as a guess. This publishes no
// ref: it is a locator by id only, used inside this module.
async function readSelectById(page: Page, id: string, signal: AbortSignal): Promise<SelectRead | undefined> {
	try {
		const locator = page.locator(`select[id=${JSON.stringify(id)}]`);
		if (await abortable(signal, () => locator.count()) !== 1) return undefined;
		return await locator.evaluate(element => {
			const norm = (text: string) => text.replace(/\s+/g, " ").trim();
			const root = element.getRootNode() as Document | ShadowRoot;
			const byIds = (attr: string) => (element.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)
				.map(refId => root.getElementById(refId)?.textContent ?? "").join(" ");
			const label = norm(
				element.getAttribute("aria-label") || byIds("aria-labelledby")
				|| (element as HTMLInputElement).labels?.[0]?.textContent || "",
			);
			const chosen = (element as HTMLSelectElement).selectedOptions?.[0];
			return {
				id: (element as HTMLElement).id, origin: element.ownerDocument.location.origin,
				tag: element.localName, label, value: chosen?.value, selectedLabel: chosen?.label,
			};
		}, undefined, { timeout: 1_000, signal });
	} catch {
		return undefined;
	}
}

// Capture id/origin/tag/label from the live control (already proven current and
// same-origin by the post-approval check). No unique id means no fallback later.
async function captureSelect(page: Page, locator: Locator, origin: string, signal: AbortSignal): Promise<SelectIdentity | undefined> {
	let id = "";
	try {
		id = await locator.evaluate(element => (element as HTMLElement).id ?? "", undefined, { timeout: 1_000, signal });
	} catch {
		return undefined;
	}
	if (!id) return undefined;
	const found = await readSelectById(page, id, signal);
	if (!found || found.id !== id || found.tag !== "select" || found.origin !== origin) return undefined;
	return { id, origin: found.origin, tag: found.tag, label: found.label };
}

// The original ref has already polled. Check its replacement once without replaying the action.
async function freshSelectedMatches(page: Page, identity: SelectIdentity, match: Extract<SelectInspection, { state: "ready" }>, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted || page.isClosed()) return false;
	const found = await readSelectById(page, identity.id, signal);
	return !signal.aborted && !page.isClosed() && found?.id === identity.id
		&& found.origin === identity.origin && found.tag === identity.tag && found.label === identity.label
		&& found.value === match.value && found.selectedLabel === match.label;
}

// Check the field before prompting and again after approval, since a site can
// change the type of an input while the user is deciding.
async function checkTarget(
	locator: Locator, request: ActionRequest, signal: AbortSignal,
): Promise<{ origin: string; sensitive: boolean; richEditor?: boolean; select?: Extract<SelectInspection, { state: "ready" }> } | { error: string }> {
	const field = await inspectTarget(locator, signal);
	const mode = resolveInteractMode();
	if (field.sensitive && mode !== "full") return { error: "Sensitive field blocked." };
	if (mode === "strict" && (field.editor || !/^https?:\/\//.test(field.origin))) {
		return { error: "Strict interaction blocks editors and unidentified origins." };
	}
	if (mode === "balanced" && field.origin === "null" && !field.editor && !field.fillable) {
		return { error: "Unidentified target origin." };
	}
	if (request.action === "fill" && !field.fillable) return { error: "Fill needs a text field." };
	// validateRequest already limited line breaks to CRLF/LF in a fill value; the actual
	// control decides whether those breaks are allowed here.
	if (request.action === "fill" && !field.multiline && /[\r\n]/.test(request.value ?? "")) {
		return { error: "Multiline fill needs a textarea or contenteditable editor." };
	}
	if (request.action === "select") {
		if (!field.selectable) {
			return { error: "Select needs a native dropdown. A custom combobox is not supported by select: click it to open, observe again, then click the matching option ref." };
		}
		const resolved = await resolveSelect(locator, request.value!, signal);
		if (signal.aborted) return { error: cancelled };
		if (resolved.state !== "ready") return { error: selectError(resolved.state) };
		return { origin: field.origin, sensitive: field.sensitive, select: resolved };
	}
	return { origin: field.origin, sensitive: field.sensitive, richEditor: field.richEditor };
}

// Playwright waits for the target to be usable, then sends the requested
// interaction once. Never repeat an action whose result is uncertain.
async function dispatch(locator: Locator, request: ActionRequest, signal: AbortSignal, option?: Extract<SelectInspection, { state: "ready" }>, richEditor = false) {
	const options = { timeout, signal };
	switch (request.action) {
		case "click": return locator.click(options);
		case "fill":
			if (richEditor) {
				await locator.focus(options);
				const target = await inspectTarget(locator, signal);
				if (!target.focused || !target.richEditor || !target.fillable || (target.sensitive && resolveInteractMode() !== "full")) throw new Error("Editor focus changed.");
			}
			// Playwright selects the editable root and uses keyboard.insertText (Delete for an empty value).
			return locator.fill(request.value!, options);
		case "select":
			if (!option) throw new Error("Missing resolved option.");
			return locator.selectOption({ index: option.index, value: option.value, label: option.label }, options);
		case "press": return locator.press(request.value!, options);
		case "scroll": return locator.scrollIntoViewIfNeeded(options);
		case "hover": return locator.hover(options);
		default: throw new Error("Unsupported interaction.");
	}
}

// Wheel the viewport once at its centre by the signed pixel amount. A mouse wheel (not
// window.scrollBy, which cannot move Chromium's PDF viewer) scrolls ordinary pages and
// the PDF viewer alike, landing wherever continuous scrolling stops: it steps through
// PDF pages without claiming an exact page number or a page-top landing. Moving the
// pointer never clicks, so nothing under the centre is activated.
async function dispatchViewportScroll(page: Page, pixels: number) {
	const size = page.viewportSize() ?? { width: 1280, height: 720 };
	await page.mouse.move(size.width / 2, size.height / 2);
	await page.mouse.wheel(0, pixels);
}

// Validate the request first. A wait just checks the page; all other actions
// need a control from the last successful public observation.
export async function executeAction(
	page: Page,
	request: ActionRequest,
	target: Target | undefined,
	confirm: Confirm,
	signal: AbortSignal,
	onDispatch: () => void,
): Promise<ActionResult> {
	const invalid = validateRequest(request);
	if (invalid) return { error: invalid };
	if (request.action === "fill" && request.value === undefined) request = { ...request, value: "" };
	if (signal.aborted) return { error: cancelled };
	if (request.action === "wait") {
		if (request.milliseconds !== undefined) {
			return (await delay(request.milliseconds, signal)) ? { outcome: "performed" } : { error: "Wait cancelled." };
		}
		return verify(page, request, signal, false);
	}
	if (request.action === "scroll" && request.pixels !== undefined) {
		// Ref-less viewport scroll: no target to approve or recheck and no ref consumed,
		// but the same expectText precheck (already visible never dispatches) and one
		// unrepeated wheel dispatch, with cancellation honoured before dispatch only.
		if (request.expectText) {
			const before = await probeOnce(page, { text: request.expectText, region: request.region }, signal);
			if (!before) return { error: signal.aborted ? cancelled : "Could not check expected text. No action taken. Use blink_observe to check the active page and region, then retry the scroll if still needed." };
			if (before.found) return { error: "Expected text is already visible. No action taken." };
		}
		if (signal.aborted) return { error: cancelled };
		if (page.isClosed()) return { error: stale };
		try {
			onDispatch();
			await dispatchViewportScroll(page, request.pixels);
		} catch {
			return { error: "Action may have run. Observe again before deciding whether to retry." };
		}
		if (!request.expectText) return { outcome: "performed" };
		return verify(page, request, signal, true);
	}
	if (!target) return { error: stale };

	// Watch for navigation during approval. A reload can replace a control
	// even if the URL and the words on the button stay the same.
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame()) changed = true;
	}
	page.on("framenavigated", onNavigation);
	let selection: string | undefined;
	let selectMatch: Extract<SelectInspection, { state: "ready" }> | undefined;
	let selectIdentity: SelectIdentity | undefined;
	let richEditor = false;
	try {
		const locator = page.getByRef(target.ref);
		// Pure precheck only: abort abandons waiting on the count, so dispatch can never follow a late result.
		if (await abortable(signal, () => locator.count()) !== 1) return { error: stale };
		if (request.action !== "hover" && request.action !== "scroll") {
			const field = await checkTarget(locator, request, signal);
			if ("error" in field) return field;
			const mode = resolvePermissionMode();
			const navigation = mode === "balanced" && request.action === "click"
				? await routineNavigation(locator, target.label, signal) : undefined;
			if (!navigation && (mode !== "full" || resolveInteractMode() === "strict")) {
				const message = confirmationMessage(field.origin, request, target, page.url(), field.sensitive);
				if (!message) return { error: "Cannot safely show this target for approval." };
				if (mode !== "full" && !await confirm(message, signal)) return { error: "Approval denied or unavailable. No action taken." };
			}
			if (signal.aborted) return { error: cancelled };
			// Post-approval proof, read-only and exactly once.
			const match = await stillCurrent(page, target, signal, field.select?.label);
			if (!match || changed) return { error: stale };
			const current = await checkTarget(locator, request, signal);
			// A select option that vanished or disabled during approval keeps its distinct
			// reason; anything else changed under the prompt reads as stale.
			if ("error" in current) return request.action === "select" ? current : { error: stale };
			const navNow = navigation ? await routineNavigation(locator, target.label, signal) : undefined;
			const drifted = current.origin !== field.origin || current.sensitive !== field.sensitive
				|| (navigation !== undefined && navigation !== navNow)
				|| (field.select !== undefined && (!current.select || field.select.value !== current.select.value || field.select.label !== current.select.label));
			if (drifted || changed) return { error: stale };
			selection = match.selection;
			selectMatch = current.select;
			richEditor = current.richEditor ?? false;
			// Before the single dispatch, capture the select's stable identity for the
			// post-dispatch fresh read in case dispatch itself replaces the control.
			if (selectMatch) selectIdentity = await captureSelect(page, locator, current.origin, signal);
		} else {
			// Hover/scroll need no approval, but a sibling ref preserved from an earlier
			// observation must prove it still names the same control on the same origin
			// before dispatch, exactly as an approved action rechecks after its prompt.
			const field = await inspectTarget(locator, signal);
			if (changed || !await stillCurrent(page, target, signal)) return { error: stale };
			const current = await inspectTarget(locator, signal);
			if (current.origin !== field.origin) return { error: stale };
		}

		// Check for pre-existing scoped text before dispatch, then wait for new text
		// only when the caller requested verification. Shell (nav/header/footer) text
		// outside the scope never counts on either side of the action.
		if (request.expectText) {
			const before = await probeOnce(page, { text: request.expectText, region: request.region }, signal);
			if (!before) return { error: signal.aborted ? cancelled : "Could not check expected text. No action taken. Use blink_observe to check the active page and region, then retry the action if still needed." };
			if (before.found) return { error: "Expected text is already visible. No action taken." };
		}
		if (signal.aborted) return { error: cancelled };
		if (changed || page.isClosed()) return { error: stale };
		try {
			onDispatch();
			await dispatch(locator, request, signal, selectMatch, richEditor);
		} catch {
			return { error: "Action may have run. Observe again before deciding whether to retry." };
		}
		// Internal verification never returns the filled text or an option value.
		if (request.action === "fill" && !await fillMatches(locator, request.value!, signal)) {
			return { error: "Fill performed but its value did not verify. Observe again before retrying." };
		}
		if (request.action === "select") {
			// Direct check first (the happy path, no extra delay). Only when the snapshot
			// locator can no longer verify — e.g. dispatch replaced the control — fall
			// back to the fresh read of the same captured identity. Never re-dispatch.
			const verified = selectMatch !== undefined && (await selectedMatches(locator, selectMatch, signal)
				|| (selectIdentity !== undefined && await freshSelectedMatches(page, selectIdentity, selectMatch, signal)));
			if (!verified) {
				return { error: "Select performed but its selection did not verify. Observe again before retrying." };
			}
		}
		if (!request.expectText) {
			if (request.action === "click" || request.action === "press" || request.action === "select") {
				await waitPostAction(page, signal);
			}
			return selection ? { outcome: "performed", selection } : { outcome: "performed" };
		}
		return verify(page, request, signal, true, selection);
	} catch {
		return { error: signal.aborted ? cancelled : "Could not check or approve the target. Use blink_observe to confirm the page state before deciding whether to retry; do not replay an uncertain action." };
	} finally {
		page.off("framenavigated", onNavigation);
	}
}

// --- Grouped fill/select -----------------------------------------------------
// One preflighted field: its resolved action, live target and locator, shared origin,
// and (for a select) the option identity proven before the single approval prompt.
type PreparedField = {
	ref: string; action: "fill" | "select"; value: string; target: Target; locator: Locator;
	origin: string; sensitive: boolean; select?: Extract<SelectInspection, { state: "ready" }>;
};

// Run a grouped fill/select under one approval. Preflight resolves every field
// (lookup, kind, sensitivity, multiline/select rules, option identity, one origin)
// before prompting; after approval each step revalidates identity, sensitivity,
// option identity and origin, dispatches once (consuming only its own ref via
// onDispatch) and verifies by actual value/selection without returning either.
// The first failure, navigation, cancellation or uncertainty stops the group:
// completed fields are reported by ref/action only, later fields never run, and
// nothing is replayed. A dependent select enabled only by an earlier grouped field
// therefore fails preflight; run it in a later group after observing again.
export async function executeGroupAction(
	page: Page,
	fields: GroupField[],
	lookup: (ref: string) => Target | undefined,
	confirm: Confirm,
	signal: AbortSignal,
	onDispatch: (ref: string) => void,
): Promise<GroupActionResult> {
	const done: GroupFieldResult[] = [];
	const fail = (error: string): GroupActionResult => ({ error, results: done });
	const invalid = validateGroupFields(fields);
	if (invalid) return fail(invalid);
	if (signal.aborted) return fail("Grouped fill/select cancelled before dispatch. No fields were run.");
	const groupStale = (ref: string) => `Grouped field [${ref}] is missing or changed. Observe again.`;
	// Watch for navigation from preflight to the last dispatch, as in a single action.
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame()) changed = true;
	}
	page.on("framenavigated", onNavigation);
	try {
		// Preflight the entire list before approval: no prompt and no dispatch until
		// every field is a current, permitted fillable/native-select on one origin.
		const prepared: PreparedField[] = [];
		let origin: string | undefined;
		for (const field of fields) {
			if (signal.aborted) return fail("Grouped fill/select cancelled before dispatch. No fields were run.");
			const target = lookup(field.ref);
			if (!target) return fail(groupStale(field.ref));
			const locator = page.getByRef(target.ref);
			if (await abortable(signal, () => locator.count()) !== 1) return fail(groupStale(field.ref));
			const kind = await inspectTarget(locator, signal);
			let action = field.action;
			if (!action) {
				if (kind.selectable && !kind.fillable) action = "select";
				else if (kind.fillable && !kind.selectable) action = "fill";
				else return fail(`Grouped field [${field.ref}] is neither a fillable text field nor a native dropdown. No action taken.`);
			}
			const value = field.value ?? "";
			const request: ActionRequest = { action, ref: field.ref, value };
			const shape = validateRequest(request);
			if (shape) return fail(shape);
			const checked = await checkTarget(locator, request, signal);
			if ("error" in checked) return fail(checked.error);
			if (origin === undefined) origin = checked.origin;
			else if (checked.origin !== origin) return fail("Grouped fields must all be on the same origin. No action taken.");
			prepared.push({ ref: field.ref, action, value, target, locator, origin: checked.origin, sensitive: checked.sensitive, select: checked.select });
		}
		if (changed || page.isClosed() || origin === undefined) return fail("Grouped fields changed before approval. No action taken. Observe again.");
		const message = groupConfirmationMessage(origin, prepared.map(step => ({ ref: step.ref, label: step.target.label, action: step.action, value: step.sensitive ? "[sensitive value hidden]" : step.value })));
		if (!message) return fail("Cannot safely show these targets for approval. No action taken.");
		if (resolvePermissionMode() !== "full" && !await confirm(message, signal)) {
			return fail(signal.aborted
				? "Grouped fill/select cancelled before dispatch. No fields were run."
				: "Approval denied or unavailable. No action taken.");
		}
		if (signal.aborted) return fail("Grouped fill/select cancelled before dispatch. No fields were run.");
		// Dispatch in order, revalidating per step. An earlier dispatch consuming its
		// own ref leaves later prepared fields to prove themselves again here.
		for (const step of prepared) {
			const where = ` Completed ${done.length} of ${prepared.length} fields.`;
			if (signal.aborted) return fail(`Grouped fill/select cancelled.${where} Observe again before deciding whether to retry.`);
			if (changed || page.isClosed()) return fail(`${groupStale(step.ref)}${where}`);
			const currentTarget = lookup(step.ref);
			if (!currentTarget || currentTarget.ref !== step.target.ref || currentTarget.label !== step.target.label) {
				return fail(`${groupStale(step.ref)}${where}`);
			}
			const request: ActionRequest = { action: step.action, ref: step.ref, value: step.value };
			const match = await stillCurrent(page, step.target, signal, step.select?.label);
			if (changed || !match) return fail(`${groupStale(step.ref)}${where}`);
			const current = await checkTarget(step.locator, request, signal);
			if ("error" in current) {
				return fail(step.action === "select" ? `${current.error}${where} No further fields were run.` : `${groupStale(step.ref)}${where}`);
			}
			if (current.origin !== step.origin || current.sensitive !== step.sensitive) return fail(`${groupStale(step.ref)}${where}`);
			if (step.select && (!current.select || current.select.value !== step.select.value || current.select.label !== step.select.label)) {
				return fail(`${groupStale(step.ref)}${where}`);
			}
			// A dependent select can wait for options after the identity check.
			if (signal.aborted) return fail(`Grouped fill/select cancelled.${where}`);
			if (changed || page.isClosed() || lookup(step.ref) !== step.target) {
				return fail(`${groupStale(step.ref)}${where}`);
			}
			try {
				onDispatch(step.ref);
				await dispatch(step.locator, request, signal, current.select, current.richEditor);
			} catch {
				return fail(`Grouped field [${step.ref}] may have run.${where} Observe again before deciding whether to retry. No further fields were run.`);
			}
			if (step.action === "fill" && !await fillMatches(step.locator, step.value, signal)) {
				return fail(`Fill at grouped field [${step.ref}] was performed but its value did not verify.${where} Observe again before retrying.`);
			}
			if (step.action === "select" && (!current.select || !await selectedMatches(step.locator, current.select, signal))) {
				return fail(`Select at grouped field [${step.ref}] was performed but its selection did not verify.${where} Observe again before retrying.`);
			}
			done.push({
				ref: step.ref, action: step.action, outcome: "performed",
				...(step.action === "select" && match.selection ? { selection: match.selection } : {}),
			});
		}
		return { outcome: "grouped", results: done };
	} catch {
		return fail(signal.aborted
			? "Grouped fill/select cancelled. Observe again before deciding whether to retry."
			: "Could not check or approve the grouped fields. Observe again.");
	} finally {
		page.off("framenavigated", onNavigation);
	}
}
