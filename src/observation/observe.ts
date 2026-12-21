/**
 * Purpose: Turn one page into a short snapshot with references to its controls.
 * Read masks follow user settings; control kinds and ref checks are independent of masking.
 * Role: ../browser/browser.ts uses the snapshot for the model. ../execution/execute.ts uses it to recheck a target.
 * Flow: Inventory protected fields around capture, isolate identifiable controls and mask
 * echoes before shortening text or issuing refs. All views share the same checks.
 * Protection is source-aware: only sensitive fields, fields differing from their default
 * (actually entered/edited), editor contents and disguised fields are masked; untouched
 * defaults are page content (their own values are never printed) and cannot exhaust the
 * inventory. Editor subtrees are isolated; only capture failures can retry. Candidates
 * past the verify cap are omitted without refs (never guessed) and counted in `omitted`;
 * a snapshot capture timeout or an oversized protected inventory falls back to bounded
 * text extraction with refs: 0 and an explicit partial reason.
 */
// Use the shared types for the tab, the observation and each control we identify.
import type { Frame, Page } from "playwright";
import { abortable } from "../browser/abortable.js";
import { getRedaction, resolveOutputLimit } from "../config.js";
import type { ObserveResult, Target, FrameInfo } from "../types.js";
import { displayNumber, extractMainDocument } from "./document.js";
import { countRedacted, observationMask, withheld } from "./redaction.js";
import { sanitizeUrl, scrubVisibleUrls } from "./urls.js";

// A misleading role can put an input's value in ordinary page text. Isolate it
// only if the same field is accounted for in the accessibility tree.
const disguisedSelector = ':is(input, textarea)[role]' +
	':not(input[type="checkbox" i],input[type="radio" i],input[type="button" i],input[type="submit" i],input[type="hidden" i])' +
	':not([role="textbox" i],[role="searchbox" i],[role="spinbutton" i],[role="combobox" i],[role="slider" i])';

type Inventory = { editors: number; editorRoles: string[]; populated: number; protectedValues: string[]; disguised: { role: string; value: string }[] };

function inventoryOptions() {
	const level = getRedaction();
	return { selector: disguisedSelector, numberFormat: level === "balanced" ? displayNumber : undefined, unmasked: level === "none", balanced: level === "balanced" };
}

async function inventory(page: Page, signal: AbortSignal, controlsOnly = false): Promise<Inventory | { error: string }> {
	const result: Inventory = { editors: 0, editorRoles: [], populated: 0, protectedValues: [], disguised: [] };
	const frames = await abortable(signal, () => Promise.all(page.frames().map(frame =>
		frame.locator('input, textarea, select, [contenteditable]:not([contenteditable="false" i])').evaluateAll((elements, { selector, numberFormat, unmasked, balanced, controlsOnly }) => {
			// A narrower read can afford more short values under the same character cap.
			const maxValues = balanced && controlsOnly ? 1024 : 256;
			const found: Inventory = { editors: 0, editorRoles: [], populated: 0, protectedValues: [], disguised: [] };
			let chars = 0;
			// Source-aware protection (same rule as ./document.ts): a native field's value is
			// collected only when sensitive (password type, credential autocomplete, sensitive
			// name/id/aria-label context), actually edited (value differs from defaultValue;
			// a select's selection differs from its defaultSelected options), or an unnamed
			// hidden text value. Untouched defaults and ordinary hidden numeric/date metadata
			// in any root are skipped, so they cannot exhaust the cap or mask coincidental
			// visible text; their contents are never printed anyway.
			const sensitiveTokens = new Set([
				"apikey", "auth", "authentication", "card", "cc", "credential", "credentials", "csrf", "cvc", "cvv",
				"bearer", "cookie", "cookies", "jwt", "mfa", "passcode", "totp", "authorization",
				"hash", "hmac", "key", "nonce", "otp", "passwd", "password", "pin", "private", "pwd", "salt",
				"secret", "secrets", "session", "signature", "ssn", "token", "tokens", "xsrf",
			]);
			const isSensitiveField = (el: Element): boolean => {
				if (el.tagName.toUpperCase() === "INPUT" && ((el as HTMLInputElement).type || "text").toLowerCase() === "password") return true;
				const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
				if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/.test(autocomplete)) return true;
				const context = [el.getAttribute("name") ?? "", el.id, el.getAttribute("aria-label") ?? "", autocomplete, ...el.getAttributeNames()]
					.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
				return context.split(/[^a-z0-9]+/).some(token => sensitiveTokens.has(token));
			};
			const isEditedField = (el: Element): boolean => {
				const tag = el.tagName.toUpperCase();
				if (tag === "INPUT" || tag === "TEXTAREA") return (el as HTMLInputElement).value !== (el as HTMLInputElement).defaultValue;
				if (tag === "SELECT") return Array.from((el as HTMLSelectElement).options).some(option => option.selected !== option.defaultSelected);
				return false;
			};
			const isHiddenTextField = (el: Element): boolean => {
				if (el.tagName.toUpperCase() !== "INPUT" || ((el as HTMLInputElement).type || "").toLowerCase() !== "hidden") return false;
				const value = ((el as HTMLInputElement).value ?? "").trim();
				return value.length >= 3
					&& !/^[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
					&& !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value);
			};
			const skippedTypes = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color"]);
			for (const element of elements) {
				const role = (element.getAttribute("role") ?? "").trim().toLowerCase();
				if (element.matches(selector)) {
					found.disguised.push({ role, value: (element as HTMLInputElement).value });
					continue;
				}
				// Protected values in any root (light or open shadow): echoes in visible text
				// must be masked even when the field itself has no snapshot line.
				if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
					const tag = element.tagName.toUpperCase();
					if (tag === "INPUT" && skippedTypes.has(((element as HTMLInputElement).type || "text").toLowerCase())) continue;
					if (unmasked) continue;
					if (!isSensitiveField(element)) {
						if (!isEditedField(element) && !isHiddenTextField(element)) continue;
						if (balanced && element.type === "hidden" && /^(?:true|false|yes|no|asc|desc|[a-z]{2}-[a-z]{2})$/i.test(element.value)) continue;
						if (element.matches('input[type=hidden], [readonly], :disabled') && numberFormat?.test(element.value.trim())) continue;
					}
					const collected = tag === "SELECT"
						? Array.from((element as HTMLSelectElement).selectedOptions).map(option => option.value)
						: [(element as HTMLInputElement).value];
					for (const value of collected) {
						if (!value) continue;
						chars += value.length;
						if (chars > 64_000 || found.protectedValues.length >= maxValues) return { error: "protected field inventory too large" };
						found.protectedValues.push(value);
						if (tag === "TEXTAREA") for (const line of value.split(/\r\n|\n|\r/)) {
							if (line && line !== value) found.protectedValues.push(line);
						}
					}
					continue;
				}
				if (element.parentElement?.isContentEditable) continue;
				const custom = role && role !== "textbox";
				if (custom) found.editorRoles.push(role);
				if (unmasked) continue;
				if (!balanced) {
					if (element.getRootNode() !== element.ownerDocument) return { error: "editor inside a shadow root" };
					if (element.querySelector("input, textarea, select")) return { error: "editor contains nested fields" };
				}
				found.editors++;
				const value = element.textContent?.trim();
				if (!value) continue;
				found.populated++;
				// Flattened editor text can appear outside its accessible subtree.
				if (custom || balanced) {
					chars += value.length;
					if (chars > 64_000 || found.protectedValues.length >= maxValues) return { error: "protected field inventory too large" };
					found.protectedValues.push(value);
				}
			}
			return found;
		}, { ...inventoryOptions(), controlsOnly })
	)));
	for (const frame of frames) {
		if ("error" in frame) return frame;
		result.editors += frame.editors;
		result.editorRoles.push(...frame.editorRoles);
		result.populated += frame.populated;
		result.disguised.push(...frame.disguised);
		result.protectedValues.push(...frame.protectedValues);
	}
	return result;
}

// Extraction cannot use snapshot refs to isolate a disguised field.
export async function hasUnsafeFields(page: Page, signal: AbortSignal): Promise<boolean> {
	const fields = await inventory(page, signal);
	return "error" in fields || fields.disguised.length > 0;
}

// Guard for blink_extract: the document reader prunes every field's contents and
// inventories sensitive/edited values itself (including disguised fields), so those
// do not withhold an extraction. Strict still blocks shadow and nested editors.
// An oversized protected
// inventory proceeds because the reader drop-checks overflow values itself.
export async function extractFieldGuard(page: Page, signal: AbortSignal): Promise<{ withhold?: string; disguised: number }> {
	const fields = await inventory(page, signal);
	if ("error" in fields) {
		if (fields.error === "protected field inventory too large") return { disguised: 0 };
		return { withhold: fields.error, disguised: 0 };
	}
	return { disguised: fields.disguised.length };
}

// Internal result: only a snapshot-capture failure on a live, unchanged document is transient.
// Privacy, navigation, closed-page and cancellation failures never carry this mark.
type Register = (target: Target, safeLabel: (value: string) => string) => string;

export type DetailedObserveResult = ObserveResult | { error: string; transientSnapshot: true };

// Snapshot view: controlsOnly drops non-control lines; focusRef (a native ref) emits
// only that control; query emits only controls whose sanitized label contains it.
export type ObserveView = { controlsOnly?: boolean; focusRef?: string; query?: string };

// Query lookups return at most this many matched controls (each a short line with its
// own fresh ref); further matches are reported as partial, never silently dropped.
const MAX_QUERY_MATCHES = 32;

// Check the page before and after capture. Discard the result if the main document changed.
export async function observePageDetailed(
	page: Page, signal: AbortSignal, register: Register, outputLimit?: unknown, view?: ObserveView,
): Promise<DetailedObserveResult> {
	const changedError = { error: "Page changed or closed. Observe again." };
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame()) changed = true;
	}
	page.on("framenavigated", onNavigation);
	try {
		const controlsOnly = Boolean(view?.controlsOnly || view?.focusRef || view?.query);
		const before = await inventory(page, signal, controlsOnly);
		if ("error" in before) {
			// An oversized protected inventory cannot be masked for a snapshot, but the
			// extraction reader drop-checks overflow values itself: fall back to it
			// (full view only) instead of withholding a readable page.
			if (before.error === "protected field inventory too large" && !controlsOnly) {
				const fb = await extractionFallback(page, signal, [], "snapshot skipped: protected field inventory too large", outputLimit, () => changed);
				if (fb) return fb;
			}
			return withheld(before.error);
		}
		let raw: unknown;
		try {
			raw = await page.ariaSnapshotJSON({ mode: "ai", timeout: 10_000, signal });
		} catch {
			if (signal.aborted) return { error: "Observation cancelled." };
			if (changed || page.isClosed()) return changedError;
			// Bounded extraction fallback on a snapshot timeout (full view only):
			// visible text/tables with no refs, explicitly partial. If the fallback
			// cannot read safely either, keep the transient error so callers can retry.
			if (!view?.controlsOnly && !view?.focusRef && !view?.query) {
				const fb = await extractionFallback(page, signal, before.protectedValues.concat(before.disguised.map(field => field.value)), "accessibility snapshot timed out", outputLimit, () => changed);
				if (fb) return fb;
			}
			return { error: "Observation failed or timed out. Observe again.", transientSnapshot: true };
		}
		const after = await inventory(page, signal, controlsOnly);
		if ("error" in after) return withheld(after.error);
		if (JSON.stringify(before) !== JSON.stringify(after)) return withheld("field inventory changed during capture; observe again");
		if (signal.aborted) return { error: "Observation cancelled." };
		if (changed || page.isClosed()) return changedError;
		// Resolve each candidate control's real kind from the live page. Candidates past
		// the verify cap are omitted, never annotated by a guessed aria role: that could
		// offer a multiline fill to a single-line input or miss an editor.
		const resolved = await controlKinds(page, raw, signal, after);
		if (signal.aborted) return { error: "Observation cancelled." };
		if (changed || page.isClosed()) return changedError;
		if ("error" in resolved) return withheld(resolved.error);
		try {
			const safeView = resolved.controlsOnly ? { ...view, controlsOnly: true } : view;
			const snapshot = compactSnapshot(page, raw, register, resolveOutputLimit(outputLimit), resolved.kinds, resolved.hints, safeView, after.protectedValues.concat(after.disguised.map(field => field.value)), resolved.protectRefs);
			// Embedded-frame diagnostics ride beside the snapshot, never inside it as merged
			// content; redacted counts the masking markers the model can actually see.
			const redacted = countRedacted(snapshot.snapshot);
			if (redacted) snapshot.redacted = redacted;
			if (resolved.controlsOnly) {
				snapshot.truncated = true;
				snapshot.omitted = [snapshot.omitted, "unverified editor or field text omitted; controls only"].filter(Boolean).join("; ");
			}
			if (resolved.omitted > 0) {
				snapshot.truncated = true;
				const unverified = `${resolved.omitted} field(s) omitted without verification`;
				snapshot.omitted = snapshot.omitted ? `${snapshot.omitted}; ${unverified}` : unverified;
			}
			// A PDF in the built-in viewer exposes no readable document controls: say so and
			// point at the rendered view instead of presenting an empty snapshot as a blank page.
			if (!snapshot.refs && !snapshot.omitted && isPdfViewerUrl(page.url())) {
				snapshot.omitted = "PDF viewer: no readable document controls here; use blink_vision for the rendered page and scroll or zoom to step through pages";
			}
			return snapshot;
		} catch {
			if (signal.aborted) return { error: "Observation cancelled." };
			if (changed || page.isClosed()) return changedError;
			return { error: "Observation failed or timed out. Observe again." };
		}
	} catch {
		if (signal.aborted) return { error: "Observation cancelled." };
		return { error: "Observation failed or timed out. Observe again." };
	} finally {
		page.off("framenavigated", onNavigation);
	}
}

// Bounded extraction fallback for a full snapshot that could not be captured or
// verified safely: read visible text/tables once with the fixed document reader
// (field contents pruned, protected values masked in-page and drop-checked),
// mask again with the caller's inventory pool, and return plain text with refs: 0
// and truncated: true. No refs are invented for content they do not cover. Returns
// undefined when the read cannot complete on an unchanged, live page (the caller
// then keeps its transient/retry error); a reader withholding surfaces its reason.
async function extractionFallback(
	page: Page, signal: AbortSignal, maskValues: string[], reason: string, outputLimit: unknown, isChanged: () => boolean,
): Promise<ObserveResult | undefined> {
	try {
		if (signal.aborted || page.isClosed() || isChanged()) return undefined;
		const startUrl = page.url();
		const raw = await abortable(signal, () => page.evaluate(extractMainDocument, {
			mode: "text" as const, unmasked: getRedaction() === "none", displayNumber: inventoryOptions().numberFormat,
		}));
		if (signal.aborted || page.isClosed() || isChanged() || page.url() !== startUrl) return undefined;
		if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) return undefined;
		if (raw.withheld) {
			return Array.isArray(raw.omissions) && raw.omissions.length
				? { error: `Page withheld: ${raw.omissions[0]}.` }
				: undefined;
		}
		const pool = getRedaction() === "none" ? [] : [...new Set(maskValues.map(value => clean(value)).filter(value => value.length >= 3))]
			.sort((a, b) => b.length - a.length);
		const mask = observationMask(pool, "gi");
		const protect = (text: string) => scrubVisibleUrls(mask(text));
		const lines: string[] = [];
		for (const item of raw.items) {
			if (item.kind === "heading") lines.push(protect(`${"#".repeat(Math.min(6, Math.max(1, item.level)))} ${clean(item.text)}`));
			else if (item.kind === "text") lines.push(protect(clean(item.text)));
			else if (item.kind === "table") {
				if (item.table.caption) lines.push(protect(clean(item.table.caption)));
				if (item.table.headings.length) lines.push(protect(item.table.headings.map(clean).join(" | ")));
				for (const row of item.table.rows) lines.push(protect(row.map(clean).join(" | ")));
			}
		}
		const limit = resolveOutputLimit(outputLimit);
		let text = "";
		for (const line of lines) {
			if (!line) continue;
			const next = text ? `${text}\n${line}` : line;
			if (next.length > limit) break;
			text = next;
		}
		const redacted = countRedacted(text);
		const frames = frameDiagnostics(page, protect);
		let located: { url: string; exact: boolean } | undefined;
		try { located = sanitizeUrl(page.url()); } catch { /* closed page: omit the address */ }
		const omitted = [...new Set([reason, ...(Array.isArray(raw.omissions) ? raw.omissions : [])])].join("; ").slice(0, 300);
		return {
			outcome: "observed", snapshot: text, refs: 0, truncated: true, omitted,
			...(redacted ? { redacted } : {}),
			...(located ? { effectiveUrl: located.url } : {}),
			...(located && !located.exact ? { exact: false } : {}),
			...(frames.length ? { frames } : {}),
		};
	} catch {
		return undefined;
	}
}

// Public snapshot: the same result as before, with no transient mark exposed.
export async function observePage(page: Page, signal: AbortSignal, register: Register, outputLimit?: unknown, view?: ObserveView): Promise<ObserveResult> {
	const result = await observePageDetailed(page, signal, register, outputLimit, view);
	return "transientSnapshot" in result ? { error: result.error } : result;
}

// A PDF opened in Chromium's built-in viewer keeps the .pdf path as the page address,
// while the viewer document itself exposes no readable page text or controls to the
// snapshot or the extraction reader: reads there cover viewer chrome at most.
export function isPdfViewerUrl(url: string): boolean {
	try { return new URL(url).pathname.toLowerCase().endsWith(".pdf"); } catch { return false; }
}

// --- Embedded-frame diagnostics ----------------------------------------------
// Origin-and-name inventory of every non-main frame (capped), for ../observation/extract.ts
// explicit frame selection and for the model. Only http(s) origins with a host and no
// credentials survive; `accessible` means same-origin as the main page (about:blank
// inherits it), never a claim that cross-origin content was read.
function frameOrigin(url: string): string | undefined {
	if (!/^https?:\/\//i.test(url)) return;
	try {
		const parsed = new URL(url);
		return parsed.username || parsed.password ? undefined : parsed.origin;
	} catch {
		return;
	}
}

export function frameDiagnostics(page: Page, mask: (text: string) => string): FrameInfo[] {
	const main = page.mainFrame();
	const mainOrigin = frameOrigin(main.url());
	return page.frames()
		.filter(frame => frame !== main)
		.slice(0, 16)
		.map((frame, index) => {
			let url = "";
			try { url = frame.url(); } catch { /* detached frame: no origin, not accessible */ }
			const origin = frameOrigin(url);
			let name = "";
			try { name = frame.name(); } catch { /* unnamed */ }
			name = scrubVisibleUrls(mask(name.replace(/\s+/g, " ").trim())).slice(0, 80);
			const accessible = !url || url === "about:blank" ? true : origin !== undefined && origin === mainOrigin;
			return {
				index: index + 1,
				...(name ? { name } : {}),
				...(origin ? { origin: mask(origin) } : {}),
				accessible,
			};
		});
}

// Keep useful controls and states, and limit how much text reaches the model.
const fields = new Set(["textbox", "searchbox", "spinbutton", "combobox", "slider"]);
const controls = new Set([
	...fields, "button", "link", "checkbox", "radio", "switch", "listbox", "option", "tab",
	"menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "gridcell",
]);
const states = ["disabled", "checked", "selected", "pressed", "expanded", "required", "invalid"];
const lineLimit = 200;

type Node = Record<string, unknown> & { role: string };

// Read the label without copying typed values. Nested controls get separate lines.
function clean(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && "role" in value && typeof value.role === "string";
}

function label(node: Node): string {
	const name = clean(node.name);
	if (name || fields.has(node.role)) return name;
	const text = clean(node.text);
	if (text || !Array.isArray(node.children)) return text;

	const parts: string[] = [];
	for (const child of node.children) {
		if (isNode(child) && controls.has(child.role)) continue;
		const part = isNode(child) ? label(child) : clean(child);
		if (part) parts.push(part);
	}
	return parts.join(" ");
}

// Without editors, generic prose needs no DOM probes and cannot exhaust the
// control budget on large dashboards.
async function controlKinds(page: Page, raw: unknown, signal: AbortSignal, inventory: Inventory):
	Promise<{ kinds: Map<string, string>; hints: Map<string, string>; protectRefs: Set<string>; omitted: number; controlsOnly: boolean } | { error: string }> {
	if (!Array.isArray(raw)) return { error: "unexpected accessibility tree" };
	const balanced = getRedaction() === "balanced";
	let populated = inventory.populated;
	const roles = new Set(inventory.disguised.map(field => field.role));
	const editorRoles = new Set(inventory.editorRoles);
	const remaining = [...inventory.disguised];
	const candidates = new Set<string>();
	// Disguised candidates must resolve to be isolated; an ordinary candidate that
	// cannot be resolved (or is past the verify cap) is omitted with its subtree
	// instead of withholding the page, and counted in the result's omitted reason.
	const disguisedRefs = new Set<string>();
	const disguisedRoleByRef = new Map<string, string>();
	const editorRefs = new Set<string>();
	let unresolvable = false;
	const visit = (items: unknown[]): void => {
		for (const item of items) {
			if (!isNode(item)) continue;
			const ref = clean(item.ref);
			const valid = /^(?:f\d+)?e\d+$/.test(ref);
			const children = Array.isArray(item.children) ? item.children : [];
			if (fields.has(item.role) || roles.has(item.role) || editorRoles.has(item.role)) {
				if (valid) {
					candidates.add(ref);
					if (editorRoles.has(item.role)) editorRefs.add(ref);
					if (roles.has(item.role)) { disguisedRefs.add(ref); disguisedRoleByRef.set(ref, item.role); }
				}
			} else if ((item.role === "dialog" || item.role === "alertdialog") && valid) {
				candidates.add(ref);
			} else if (inventory.editors && item.role === "generic") {
				const bearing = Boolean(clean(item.name) || clean(item.text)) ||
					children.some(child => isNode(child) && (child.role === "paragraph" || child.role === "generic"));
				if (bearing && valid) { candidates.add(ref); editorRefs.add(ref); }
				// A ref-less generic with printable text could be an editor the walk below
				// would echo paragraph by paragraph. Strict rejects this even for an empty editor.
				if (!valid && (clean(item.text) ||
					children.some(child => isNode(child) && (child.role === "paragraph" || clean(child.text))))) {
					unresolvable = true;
				}
			}
			if (Array.isArray(item.children)) visit(item.children);
		}
	};
	visit(raw);
	if (unresolvable && !balanced) return { error: "editor text cannot be tied to a control" };
	const kinds = new Map<string, string>();
	const hints = new Map<string, string>();
	const protectRefs = new Set<string>();
	let omitted = 0;
	let omittedEditor = false;
	const MAX_VERIFY = 256;
	const allRefs = [...candidates];
	const refs = allRefs.slice(0, MAX_VERIFY);
	const omittedDisguisedRoles = new Map<string, number>();
	for (const ref of allRefs.slice(MAX_VERIFY)) {
		kinds.set(ref, "omit");
		omitted++;
		if (editorRefs.has(ref)) omittedEditor = true;
		const role = disguisedRoleByRef.get(ref);
		if (role) omittedDisguisedRoles.set(role, (omittedDisguisedRoles.get(role) ?? 0) + 1);
	}
	for (let index = 0; index < refs.length; index += 8) {
		const batch = refs.slice(index, index + 8);
		const resolved = await Promise.all(batch.map(async ref => {
			try {
				return await abortable(signal, () => page.getByRef(ref).evaluate((element, { selector, numberFormat, balanced }) => {
					if (element.matches(selector)) {
						return { kind: "omit", protect: true, hints: [], role: element.getAttribute("role")?.trim().toLowerCase(),
							value: (element as HTMLInputElement).value };
					}
					const html = element as HTMLElement;
					// Source-aware protection per ref (same rule as inventory()): sensitive or
					// edited native fields protect their aria-tree value; editor/composite
					// widgets (no default baseline) always protect. Untouched defaults do not.
					const sensitiveTokens = new Set([
						"apikey", "auth", "authentication", "card", "cc", "credential", "credentials", "csrf", "cvc", "cvv",
						"bearer", "cookie", "cookies", "jwt", "mfa", "passcode", "totp", "authorization",
						"hash", "hmac", "key", "nonce", "otp", "passwd", "password", "pin", "private", "pwd", "salt",
						"secret", "secrets", "session", "signature", "ssn", "token", "tokens", "xsrf",
					]);
					const isSensitiveField = (el: Element): boolean => {
						if (el.tagName.toUpperCase() === "INPUT" && ((el as HTMLInputElement).type || "text").toLowerCase() === "password") return true;
						const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
						if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/.test(autocomplete)) return true;
						const context = [el.getAttribute("name") ?? "", el.id, el.getAttribute("aria-label") ?? "", autocomplete, ...el.getAttributeNames()]
							.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
						return context.split(/[^a-z0-9]+/).some(token => sensitiveTokens.has(token));
					};
					const isEditedField = (el: Element): boolean => {
						const tag = el.tagName.toUpperCase();
						if (tag === "INPUT" || tag === "TEXTAREA") return (el as HTMLInputElement).value !== (el as HTMLInputElement).defaultValue;
						if (tag === "SELECT") return Array.from((el as HTMLSelectElement).options).some(option => option.selected !== option.defaultSelected);
						return false;
					};
					const sensitive = isSensitiveField(element);
					const numericDisplay = element.matches('[readonly], :disabled') && numberFormat?.test((element as HTMLInputElement).value?.trim());
					const protect = sensitive || (isEditedField(element) && !numericDisplay);
					const bound = (value: string) => value.replace(/\s+/g, " ").trim();
					const fieldHints: string[] = [];
					const addHint = (name: string, value: string) => {
						const text = bound(value);
						if (text && fieldHints.length < 2) fieldHints.push(`${name}=${text}`);
					};
					const byIds = (attr: string) => (html.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)
						.map(id => (element.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? "").join(" ");
					addHint("placeholder", html.getAttribute("placeholder") ?? "");
					addHint("title", html.getAttribute("title") ?? "");
					addHint("label", ((element as HTMLInputElement).labels?.[0]?.textContent ?? ""));
					addHint("describedby", byIds("aria-describedby"));
					addHint("labelledby", byIds("aria-labelledby"));
					const role = (html.getAttribute("role") ?? "").toLowerCase();
					if (balanced && element.parentElement?.isContentEditable) return { kind: "unsupported", protect: true, hints: [] };
					if (html.isContentEditable && !element.parentElement?.isContentEditable) {
						if (balanced && (element.getRootNode() !== element.ownerDocument || element.querySelector("input, textarea, select"))) {
							return { kind: "unsupported", protect: true, hints: [], populated: Boolean(element.textContent?.trim()) };
						}
						return { kind: element.textContent?.trim() ? "populated" : "contenteditable", protect: true, hints: fieldHints };
					}
					if (element.localName === "dialog" || role === "dialog" || role === "alertdialog") {
						const modal = html.matches(":modal") || html.getAttribute("aria-modal") === "true";
						return { kind: modal ? "dialog-blocking" : "dialog", protect: false, hints: fieldHints };
					}
					if (element.localName === "textarea") return { kind: "textarea", protect, hints: fieldHints };
					if (element.localName === "select") return { kind: "select", protect, hints: fieldHints };
					if (element.localName === "input") {
						const type = ((element as HTMLInputElement).type || "text").toLowerCase();
						return { kind: /^[a-z]+$/.test(type) && type !== "text" ? `input type=${type}` : "input", protect, hints: fieldHints };
					}
					// Composite field widgets (spinbutton/combobox/slider/…) have no default
					// baseline: protect their aria value like an editor.
					const composite = ["textbox", "searchbox", "spinbutton", "combobox", "slider", "listbox"].includes(role);
					const display = numberFormat && !sensitive && element.matches('[role=spinbutton],[role=slider],[aria-readonly=true]')
						&& [element.textContent, element.getAttribute("aria-valuetext")].every(v => !v || numberFormat.test(v.trim()));
					return { kind: "", protect: composite && !display, hints: fieldHints };
				}, inventoryOptions(), { timeout: 5_000 }));
			} catch {
				return undefined;
			}
		}));
		for (let offset = 0; offset < resolved.length; offset++) {
			const result = resolved[offset];
			const ref = batch[offset];
			if (!result) {
				// An ordinary candidate that cannot be resolved is omitted below with
				// its subtree; Strict requires proof for disguised fields.
				if (!ref || (!balanced && disguisedRefs.has(ref))) return { error: "field reference unavailable; observe again" };
				kinds.set(ref, "omit");
				omitted++;
				if (editorRefs.has(ref)) omittedEditor = true;
				continue;
			}
			if (result.kind !== "omit") continue;
			const match = remaining.findIndex(field => field.role === result.role && field.value === result.value);
			if (match < 0) return { error: "custom field changed during inspection" };
			remaining.splice(match, 1);
		}
		batch.forEach((ref, offset) => {
			const result = resolved[offset];
			if (!result) return;
			if (result.protect) protectRefs.add(ref);
			if (result.hints[0]) hints.set(ref, result.hints[0]);
			if (result.kind === "unsupported") {
				if (result.populated) populated--;
				kinds.set(ref, "omit");
				omitted++;
			} else if (result.kind === "populated") {
				populated--;
				kinds.set(ref, "contenteditable");
			} else if (result.kind) kinds.set(ref, result.kind);
		});
	}
	// Chromium can flatten a rich editor to just its formatted child. Never print that child as page text.
	// A disguised field past the verify cap is isolated by omission (its subtree is
	// skipped and its value masked), so remaining entries it accounts for pass.
	for (const field of [...remaining]) {
		const left = omittedDisguisedRoles.get(field.role) ?? 0;
		if (left > 0) { omittedDisguisedRoles.set(field.role, left - 1); remaining.splice(remaining.indexOf(field), 1); }
	}
	if (remaining.length && !balanced) return { error: "custom field could not be isolated" };
	// An omitted editor candidate is skipped with its subtree, so a populated count
	// it explains is not flattened text. Balanced suppresses prose on any mismatch.
	if (getRedaction() === "strict" && populated !== 0 && !omittedEditor) return { error: "editor text flattened into page content" };
	const controlsOnly = balanced && (populated !== 0 || remaining.length > 0);
	return { kinds, hints, protectRefs, omitted, controlsOnly };
}

// Collect protected field values first so echoes can be hidden, even earlier in the page. Inside a
// field or editor subtree the individual text chunks count too, so a page repeating only
// part of a larger entered value is still caught; a textarea's snapshot text (already
// collapsed to one line by Playwright) contributes its longer words for the same reason.
// A native field contributes only when its ref is in protectRefs (sensitive or edited,
// resolved in controlKinds); editors (kind contenteditable) and omitted disguised fields
// always contribute, and untouched defaults contribute nothing.
function fieldValues(items: unknown[], kinds: Map<string, string>, protectRefs: Set<string>, values = new Set<string>(), inside = false): Set<string> {
	for (const item of items) {
		if (!isNode(item)) {
			if (inside) {
				const value = clean(item);
				if (value.length >= 3) values.add(value);
			}
			continue;
		}
		const kind = kinds.get(clean(item.ref));
		const mine = inside || kind === "contenteditable" || kind === "omit"
			|| (fields.has(item.role) && protectRefs.has(clean(item.ref)));
		if (mine) {
			const value = clean(item.text);
			if (value) values.add(value);
			if (kind === "textarea") {
				for (const word of value.split(" ")) if (word.length >= 4) values.add(word);
			}
		}
		if (Array.isArray(item.children)) fieldValues(item.children, kinds, protectRefs, values, mine);
	}
	return values;
}

// Build the reply one line at a time. Only assign a public ref if the line fits.
// kinds maps native refs to their resolved element kind for annotation and editor handling;
// hints maps refs of unlabeled fields to one bounded attribute hint from controlKinds.
function compactSnapshot(page: Page, raw: unknown, register: Register, snapshotLimit: number, kinds: Map<string, string>, hints: Map<string, string> = new Map(), view?: ObserveView, omitted: string[] = [], protectRefs: Set<string> = new Set()): Extract<ObserveResult, { outcome: "observed" }> {
	// Focus/query imply controls-only content: only matched controls are control lines.
	const focus = view?.focusRef;
	const queryNeedle = clean(view?.query ?? "").toLowerCase();
	const controlsOnly = Boolean(view?.controlsOnly || focus || queryNeedle);
	let matchFound = false;
	let queryCapped = false;
	let overBudget = false;
	if (!Array.isArray(raw)) throw new TypeError("Unexpected snapshot format.");
	const masks = new Set<string>();
	for (const value of omitted) {
		masks.add(clean(value));
		for (const word of value.split(/\s+/)) if (word.length >= 4) masks.add(word);
	}
	const values = getRedaction() === "none" ? [] : [...fieldValues(raw, kinds, protectRefs, masks)].sort((a, b) => b.length - a.length).filter(value => value.length > 0);
	// Keep short common words case-sensitive in control labels.
	const protect = observationMask(values, "g");
	// Query match runs on the same sanitized label the line prints (protected values
	// masked, visible URLs scrubbed), never on a field's entered value or hidden text:
	// field labels come from the accessible name only (see label()).
	const matchesQuery = (rawLabel: string): boolean =>
		queryNeedle !== "" && scrubVisibleUrls(protect(clean(rawLabel))).toLowerCase().includes(queryNeedle);
	// A query scan must reach controls past where a full snapshot stops, so its budget
	// is the bounded matches cap (short lines, plus a matched select's options) instead
	// of the full-output limit; the cap and this budget keep the reply itself bounded.
	const limit = queryNeedle ? MAX_QUERY_MATCHES * 400 : snapshotLimit;
	const lines: string[] = [];
	const boundedText = (value: unknown, max = 60) => clean(value)
		.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
		.replace(/\s+/g, " ").trim().slice(0, max);
	let length = 0;
	let refs = 0;
	let truncated = false;

	function append(line: string, nativeRef = ""): boolean {
		if (!line) return true;
		// Allow space for the public ID before registering the control.
		const reserve = nativeRef ? 19 : 0;
		// Scrub visible URLs before truncating or registering: the printed line and the
		// stored target label below are the same text, so neither can carry credentials,
		// query strings or token paths. Typed-value redaction (protect) is unchanged.
		let text = scrubVisibleUrls(line);
		if (text.length + reserve > lineLimit) {
			text = text.slice(0, lineLimit - reserve - 1) + "…";
			truncated = true;
		}
		const nextLength = length + (lines.length ? 1 : 0) + reserve + text.length;
		if (nextLength > limit) {
			truncated = true;
			overBudget = true;
			return false;
		}
		const printed = nativeRef ? `[${register({ ref: nativeRef, label: text }, safeLabel)}] ${text}` : text;
		length += printed.length + (lines.length ? 1 : 0);
		lines.push(printed);
		if (nativeRef) refs++;
		return true;
	}

	// Option labels can echo entered text too. Mask before shortening for display.
	function safeLabel(value: string): string {
		return boundedText(scrubVisibleUrls(protect(clean(value))));
	}

	function appendOptions(item: Node): boolean {
		const opts = (Array.isArray(item.children) ? item.children : [])
			.filter((child): child is Node => isNode(child) && child.role === "option");
		if (!opts.length) return true;
		const fmt = (option: Node) => {
			const name = safeLabel(label(option)) || "(blank)";
			if (option.selected === true) return name + " (selected)";
			return option.disabled === true ? name + " (disabled)" : name;
		};
		// Keep the selected label visible even when a long list must be cut.
		const selected = opts.find(option => option.selected === true);
		const shown = opts.slice(0, 12);
		if (selected && (!shown.includes(selected) || shown.map(fmt).join(" | ").length > 180)) {
			if (shown.includes(selected)) shown.splice(shown.indexOf(selected), 1);
			shown.unshift(selected);
		}
		const more = opts.length - shown.length;
		return append(`options: ${shown.map(fmt).join(" | ")}${more > 0 ? ` | +${more} more` : ""}`);
	}

	// Walk the page in order, skipping repeated labels and stopping when the reply is full.
	function walk(items: unknown[], described = false): boolean {
		for (const item of items) {
			if (!isNode(item)) {
				if (!controlsOnly && !described && !append(protect(clean(item)))) return false;
				continue;
			}
			if (kinds.get(clean(item.ref)) === "omit") continue;
			const { role, children } = item;
			const editor = kinds.get(clean(item.ref)) === "contenteditable";
			const control = !editor && controls.has(role);
			let covered = described;
			if (control) {
				const ref = clean(item.ref);
				const flags = states.filter(key => item[key] === true || item[key] === "mixed");
				const kind = kinds.get(ref);
				const named = label(item);
				const hint = named ? "" : boundedText(protect(hints.get(ref) ?? ""), 80);
				const kindText = kind ? `(${kind}${hint ? `; ${hint}` : ""})` : hint ? `(${hint})` : "";
				const parts = [role, ...flags.map(key => `${key}=${item[key]}`), protect(named), kindText];
				const nativeRef = /^(?:f\d+)?e\d+$/.test(ref) ? ref : "";
				// Focused/query capture: non-matching controls stay silent but their subtrees are
				// still walked, so a nested match is found exactly as in a full snapshot.
				const matched = focus ? nativeRef === focus
					: queryNeedle ? nativeRef !== "" && matchesQuery(named) : true;
				const focusedOut = Boolean((focus || queryNeedle) && !matched);
				const capped = Boolean(queryNeedle && matched && refs >= MAX_QUERY_MATCHES);
				if (capped) queryCapped = true;
				if (!focusedOut && !capped) {
					if (!append(parts.join(" ").trim(), nativeRef)) return false;
					matchFound = true;
				}
				if (fields.has(role)) {
					if (!focusedOut && !capped && kind === "select" && !appendOptions(item)) return false;
					continue;
				}
				covered = true;
			} else if (!editor && (role === "dialog" || role === "alertdialog")) {
				// Context only: head the dialog, list its controls in place, then close it.
				// Nothing here dismisses it or grants its background controls priority.
				const blocking = kinds.get(clean(item.ref)) === "dialog-blocking";
				const heading = [role, boundedText(protect(label(item)), 80), `(${blocking ? "blocking" : "visible"})`].filter(Boolean).join(" ");
				// Focused capture keeps a dialog heading only when the match is inside it:
				// roll the tentative heading (and any lines) back when no new match appeared.
				const start = { lines: lines.length, length, refs, truncated, found: matchFound };
				if (!append(heading)) return false;
				if (Array.isArray(children) && !walk(children, false)) return false;
				if ((focus || queryNeedle) && matchFound === start.found) {
					lines.length = start.lines; length = start.length; refs = start.refs; truncated = start.truncated;
					continue;
				}
				append(`end ${role}`);
				continue;
			} else if (editor) {
				// Outermost contenteditable root: one annotated textbox line under its
				// accessible name only. Its entered text and nested chunks never print.
				const ref = clean(item.ref);
				const flags = states.filter(key => item[key] === true || item[key] === "mixed");
				const named = clean(item.name);
				const hint = named ? "" : boundedText(protect(hints.get(ref) ?? ""), 80);
				const parts = ["textbox", ...flags.map(key => `${key}=${item[key]}`), protect(named), `(contenteditable${hint ? `; ${hint}` : ""})`];
				const nativeRef = /^(?:f\d+)?e\d+$/.test(ref) ? ref : "";
				const editableMatched = focus ? nativeRef === focus
					: queryNeedle ? nativeRef !== "" && matchesQuery(named) : true;
				if (editableMatched && queryNeedle && refs >= MAX_QUERY_MATCHES) {
					queryCapped = true;
				} else if (editableMatched) {
					if (!append(parts.join(" ").trim(), nativeRef)) return false;
					matchFound = true;
				}
				continue;
			} else if (!controlsOnly && !described && (role === "heading" || role === "img")) {
				const text = protect(label(item));
				if (text && !append(`${role} ${text}`)) return false;
				covered = true;
			} else if (!controlsOnly && !described && !append(protect(clean(item.text)))) {
				return false;
			}
			if (Array.isArray(children) && !walk(children, covered)) return false;
		}
		return true;
	}

	walk(raw);
	const frames = frameDiagnostics(page, protect);
	// Scrubbed effective origin+path of the observed page (query/fragment dropped,
	// secret-looking segments redacted); exact:false rides along only when scrubbing
	// dropped or redacted part of the address.
	let located: { url: string; exact: boolean } | undefined;
	try {
		located = sanitizeUrl(page.url());
	} catch { /* closed page: omit the address */ }
	// Query results are explicit: matches counts what was returned, and a capped,
	// over-budget or empty scan says so instead of posing as a complete list.
	const queryOmitted = !queryNeedle ? undefined
		: queryCapped ? `query matches capped at ${MAX_QUERY_MATCHES}; refine the query to see the rest`
		: overBudget ? "query results truncated; refine the query to see the rest"
		: refs === 0 ? "no control label matches the query"
		: undefined;
	if (queryCapped) truncated = true;
	return {
		outcome: "observed", snapshot: lines.join("\n"), refs, truncated,
		...(queryNeedle ? { matches: refs } : {}),
		...(queryOmitted ? { omitted: queryOmitted } : {}),
		...(located ? { effectiveUrl: located.url } : {}),
		...(located && !located.exact ? { exact: false } : {}),
		...(frames.length ? { frames } : {}),
	};
}
