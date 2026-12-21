/**
 * Purpose: Check action requests and prepare readable approval prompts.
 * Role: ./execute.ts uses these checks before sending an interaction to the page.
 * Flow: Reject invalid arguments, inspect the control without reading its typed value,
 * then build any required prompt from the site, target and proposed action. A standalone
 * wait may instead carry milliseconds alone (1-5000, no ref or conditions): a bounded
 * pause only, never combined with a conditional wait. A ref-less scroll may instead
 * carry nonzero signed pixels alone (bounded below): wheel the viewport, never a control.
 * A fill value may carry CRLF/LF line breaks only; ./execute.ts allows those solely on a
 * textarea or verified contenteditable editor, never on a single-line input. An omitted
 * value clears only an explicit fill. Region/minRows content waits are shape-checked here and probed
 * in the page by ./execute.ts (see ./document probe). For a native select, inspectSelect
 * resolves only an exact value or label match so ./execute.ts can dispatch
 * by index and verify the selection without ever returning option values. Grouped
 * fill/select (blink_act fields only, never a batch step) reuses the same per-field
 * rules: 1-8 distinct refs, fill/select only, an omitted value clears only explicit fill,
 * preflighted under one approval prompt built by groupConfirmationMessage (origin, safe
 * labels, JSON-escaped values; sensitive values are hidden in full interaction mode).
 */
import type { Locator } from "playwright";
import { resolveInteractMode } from "../config.js";
import type { ActionRequest, Target } from "../types.js";

// Check what the model sent before looking up a control or asking for approval.
// Reject unexpected arguments and characters that could disguise the prompt.
const actions = new Set(["click", "fill", "select", "scroll", "hover", "press", "wait"]);
const fields = new Set(["action", "ref", "value", "expectText", "region", "minRows", "minItems", "milliseconds", "pixels"]);
// Standalone delay bound (blink_act/blink_batch wait form): a pause, never a readiness proof.
export const MAX_DELAY_MS = 5_000;
// Ref-less scroll bound (blink_act/blink_batch scroll form): signed vertical wheel pixels.
export const MAX_SCROLL_PIXELS = 5_000;
const keys = new Set(["Enter", "Escape", "Space", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

export function validateRequest(request: ActionRequest): string | undefined {
	if (!request || !actions.has(request.action) || Object.keys(request).some(key => !fields.has(key))) {
		return "Unsupported action or arguments.";
	}
	const { action, ref, value, expectText, region, minRows, minItems, milliseconds, pixels } = request;
	for (const text of [ref, expectText, region]) {
		if (text !== undefined && (typeof text !== "string" || unsafeText.test(text))) {
			return "Use plain text without line breaks or hidden characters.";
		}
	}
	if (value !== undefined) {
		if (typeof value !== "string") return "Use plain text without line breaks or hidden characters.";
		// Fill is the one place line breaks may appear, and only as CRLF/LF: stripping those
		// pairs first leaves any lone CR, tab or other control to fail below.
		const checked = action === "fill" ? value.replace(/\r\n|\n/g, "") : value;
		if (unsafeText.test(checked)) {
			return action === "fill"
				? "Fill may use CRLF/LF line breaks only, without other hidden characters."
				: "Use plain text without line breaks or hidden characters.";
		}
	}
	if (expectText !== undefined && !expectText.trim()) return "Expected text cannot be blank.";
	if (region !== undefined && (!region.trim() || region.length > 160)) return "Region must be plain text up to 160 chars.";
	if (minRows !== undefined && (typeof minRows !== "number" || !Number.isInteger(minRows) || minRows < 1 || minRows > 500)) {
		return "minRows must be a whole number from 1 to 500.";
	}
	if (minItems !== undefined) {
		if (action !== "wait") return "minItems is only for wait.";
		if (!Number.isInteger(minItems) || minItems < 1 || minItems > 500) return "minItems must be a whole number from 1 to 500.";
	}
	if (milliseconds !== undefined) {
		if (action !== "wait") return "milliseconds is only for wait.";
		if (typeof milliseconds !== "number" || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > MAX_DELAY_MS) {
			return `milliseconds must be a whole number from 1 to ${MAX_DELAY_MS}.`;
		}
	}
	if (pixels !== undefined) {
		if (action !== "scroll") return "pixels is only for scroll.";
		if (typeof pixels !== "number" || !Number.isInteger(pixels) || pixels === 0 || Math.abs(pixels) > MAX_SCROLL_PIXELS) {
			return `pixels must be a nonzero whole number from -${MAX_SCROLL_PIXELS} to ${MAX_SCROLL_PIXELS}.`;
		}
	}
	const noCondition = expectText === undefined && minRows === undefined && minItems === undefined;
	if (region !== undefined && noCondition) {
		return "Region scopes expectText or a wait.";
	}
	if (action === "wait") {
		if (milliseconds !== undefined) {
			// Standalone delay form: milliseconds alone, never mixed with a ref or a condition.
			if (ref !== undefined || value !== undefined || region !== undefined || !noCondition) {
				return "Wait with milliseconds takes milliseconds alone, without a ref or conditions.";
			}
			return;
		}
		if (ref !== undefined || value !== undefined || noCondition) {
			return "Wait takes expectText, minRows and/or minItems, optionally scoped by region.";
		}
		return;
	}
	if (minRows !== undefined) return "minRows is only for wait.";
	if (action === "scroll" && pixels !== undefined) {
		// Ref-less pixel scroll wheels the viewport itself; combining it with a ref or a
		// value would disguise which of the two scroll forms runs, so reject both.
		if (ref !== undefined) return "Pixel scroll takes no ref. Omit the ref, or omit pixels to bring a control into view.";
		if (value !== undefined) return "This action does not take a value.";
		return;
	}
	if (action === "scroll" && ref === undefined) return "Scroll needs a ref or nonzero pixels.";
	if (!ref || !/^e\d+$/.test(ref)) return "Use a ref like e3 from blink_observe.";
	// An omitted value clears only an explicit fill; execute.ts normalizes it to "".
	if (action === "select") {
		if (!value?.trim()) return "Select requires an option value or label.";
	} else if (action === "press") {
		if (!value || !keys.has(value)) return "Use Enter, Escape, Space, Tab or an arrow key.";
	} else if (action !== "fill" && value !== undefined) {
		return "This action does not take a value.";
	}
}

// Balanced mode trusts only ordinary same-origin links and non-submitting tabs.
// Keep the destination internal so a changed href invalidates the decision.
export async function routineNavigation(locator: Locator, label: string, signal: AbortSignal) {
	if (!/^(link|tab)\s/.test(label) || unsafeText.test(label) || label.includes("[redacted]")) return;
	return locator.evaluate((element, observedLabel) => {
		const role = element.getAttribute("role");
		const risky = /delete|remove|logout|log[\s_-]*out|sign[\s_-]*out|unsubscribe|revoke|confirm|accept|approve|submit|send|purchase|buy|checkout|pay|enroll|withdraw|drop|cancel|reset|disconnect|authorize|grant|download/i;
		if (window !== window.top || element.matches('[download],[ping],[onclick],[aria-haspopup],[data-method],[data-turbo-method]')) return;
		if (risky.test(`${observedLabel} ${element.textContent} ${element.getAttribute("aria-label")} ${element.getAttribute("title")}`)) return;
		if (element instanceof HTMLAnchorElement && element.hasAttribute("href")) {
			if (role && role !== "link" && role !== "tab") return;
			const url = URL.parse(element.href);
			if (!url || url.origin !== location.origin || !/^https?:$/.test(url.protocol) || url.username || url.password) return;
			if (element.target && element.target !== "_self") return;
			let route: string;
			try { route = decodeURIComponent(url.pathname + url.search + url.hash); } catch { return; }
			if (risky.test(route) || route.includes("%") || url.href === location.href) return;
			return url.href;
		}
		if (role === "tab" && element.matches('button[type="button"],div,span,li') && element.closest('[role="tablist"]')) {
			return "tab";
		}
	}, label, { timeout: 5_000, signal });
}

// Check the actual element, not just its displayed label. Never read the typed value.
export async function inspectTarget(locator: Locator, signal: AbortSignal) {
	return locator.evaluate((element, full) => {
		const type = element.getAttribute("type")?.toLowerCase() ?? "";
		const hints = ["autocomplete", "name", "id", "aria-label", "placeholder"]
			.map(name => element.getAttribute(name) ?? "")
			.join(" ");
		// Associated label text can mark a field sensitive when its own attributes do not;
		// it stays inside this check and is never returned.
		const labelText = [
			(element as HTMLInputElement).labels?.[0]?.textContent ?? "",
			...((element.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
				.map(id => (element.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? "")),
		].join(" ");
		const sensitive = type === "password" || type === "file" ||
			/password|passcode|one[\s_-]*time|otp|cvv|cvc|cc-|credit[\s_-]*card|card[\s_-]*number/i.test(`${hints} ${labelText}`);
		const textInput = element.localName === "input" &&
			["", "text", "search", "email", "url", "tel", "number"].includes(type);
		// Verify the editing host itself, not just the role advertised to assistive technology.
		const editableRoot = (element as HTMLElement).isContentEditable &&
			!(element.parentElement?.isContentEditable ?? false);
		const editorValue = (element.getAttribute("contenteditable") ?? "").trim().toLowerCase();
		const role = (element.getAttribute("role") ?? "").trim().toLowerCase();
		const richEditor = editableRoot && role !== "" && role !== "textbox";
		const editor = editableRoot && ["", "true", "plaintext-only"].includes(editorValue) &&
			element.getRootNode() === element.ownerDocument && !element.querySelector("input, textarea, select") &&
			(!richEditor || !element.closest('[aria-readonly="true" i], [aria-disabled="true" i], [inert]'));
		return {
			origin: element.ownerDocument.location.origin,
			sensitive,
			editor: editableRoot,
			fillable: textInput || element.localName === "textarea" || editor || (full && element.matches('input[type="password" i]')),
			multiline: element.localName === "textarea" || editor,
			richEditor,
			focused: element.ownerDocument.activeElement === element,
			selectable: element.localName === "select",
		};
	}, resolveInteractMode() === "full", { timeout: 5_000, signal });
}

// Resolve one native-select option by exact value or exact (whitespace-normalized) label.
// A single enabled match is ready even if a disabled duplicate also matches; several enabled
// matches are ambiguous, no match is missing, and only disabled matches are disabled. The
// matched value stays internal to ./execute.ts; callers may show only the bounded label.
export type SelectInspection =
	| { state: "ready"; index: number; label: string; value: string }
	| { state: "missing" | "disabled" | "ambiguous" | "not-select" };

export async function inspectSelect(locator: Locator, wanted: string, signal: AbortSignal): Promise<SelectInspection> {
	return locator.evaluate((element, request) => {
		if (element.localName !== "select") return { state: "not-select" as const };
		const select = element as HTMLSelectElement;
		const norm = (text: string) => text.replace(/\s+/g, " ").trim();
		const wantedLabel = norm(request);
		const matches = Array.from(select.options).flatMap((option, index) => {
			const byValue = option.value === request;
			const byLabel = norm(option.label || option.textContent || "") === wantedLabel;
			if (!byValue && !byLabel) return [];
			const disabled = select.matches(":disabled") || option.disabled || (option.closest("optgroup")?.disabled ?? false);
			return [{ index, value: option.value, label: option.label, disabled }];
		});
		if (!matches.length) return { state: "missing" as const };
		const enabled = matches.filter(match => !match.disabled);
		if (!enabled.length) return { state: "disabled" as const };
		if (enabled.length > 1) return { state: "ambiguous" as const };
		return { state: "ready" as const, index: enabled[0].index, value: enabled[0].value, label: enabled[0].label };
	}, wanted, { timeout: 1_000, signal });

}

// Show the site, observed control and proposed value. Never include the page's
// path or query string, and refuse to display a misleading control label. The value is
// JSON-escaped, so a multiline fill stays on one prompt line and cannot disguise the
// prompt; the control's existing text is never read into the prompt (labels are redacted
// at observation time in ../observation/observe.ts).
// Only an http(s) origin is displayable in an approval prompt.
function safeSite(origin: string): string | undefined {
	const site = URL.parse(origin);
	return site && ["http:", "https:"].includes(site.protocol) ? site.origin : undefined;
}

function approvalLabel(label: string): string | undefined {
	if (!unsafeText.test(label)) return label;
	if (resolveInteractMode() !== "strict") return "[label omitted: unsafe characters]";
}

export function confirmationMessage(origin: string, request: ActionRequest, target: Target, pageUrl: string, sensitive: boolean): string | undefined {
	let site = safeSite(origin);
	// about:blank/srcdoc editor frames may report a null location origin. Never attribute it to the parent.
	if (!site && origin === "null" && resolveInteractMode() !== "strict") {
		const parent = safeSite(pageUrl);
		if (parent) site = `an unidentified frame on ${parent}`;
	}
	const label = approvalLabel(target.label);
	if (!site || !label) return;
	const lines = [
		`Allow ${request.action} on ${site}?`,
		`Target [${request.ref}]: ${JSON.stringify(label)}`,
	];
	if (sensitive) lines.push("Sensitive target. Value hidden.");
	else if (request.value !== undefined) lines.push(`Value: ${JSON.stringify(request.value)}`);
	return lines.join("\n");
}

// Hard cap for one grouped write: a short form, approved and dispatched field by field.
export const MAX_GROUP_FIELDS = 8;

// Validate grouped fields before any lookup or prompt: 1-8 distinct current refs, plain
// objects carrying only ref/value/optional fill|select action, each value passing the
// single-action rules for its stated action (or fill when unstated; only explicit fill may
// omit value, and ./execute.ts rechecks an inferred select once the control kind is known).
// Click/press/submit have no path here.
export function validateGroupFields(fields: unknown): string | undefined {
	if (!Array.isArray(fields) || fields.length < 1 || fields.length > MAX_GROUP_FIELDS) {
		return "Grouped fill/select takes 1 to 8 distinct fields.";
	}
	const seen = new Set<string>();
	for (const field of fields) {
		if (!field || typeof field !== "object" || Array.isArray(field)) {
			return "Each grouped field must be an object with a ref.";
		}
		if (Object.keys(field).some(key => key !== "ref" && key !== "value" && key !== "action")) {
			return "Grouped fields take only ref, value and an optional fill or select action.";
		}
		const { ref, value, action } = field as { ref?: unknown; value?: unknown; action?: unknown };
		if (typeof ref !== "string" || !/^e\d+$/.test(ref)) return "Use a ref like e3 from blink_observe for each grouped field.";
		if (seen.has(ref)) return "Grouped fields need distinct refs.";
		seen.add(ref);
		if (action !== undefined && action !== "fill" && action !== "select") return "Grouped writes allow only fill and select.";
		if (typeof value !== "string" && !(action === "fill" && value === undefined)) {
			return "Each grouped field needs a plain-text value.";
		}
		const invalid = validateRequest({ action: action ?? "fill", ref, value });
		if (invalid) return invalid;
	}
}

// One approval for the whole group: origin plus each safe label and JSON-escaped
// proposed value on its own line, so no value can disguise itself as a prompt line.
export function groupConfirmationMessage(
	origin: string,
	rows: { ref: string; label: string; action: "fill" | "select"; value: string }[],
): string | undefined {
	const site = safeSite(origin);
	if (!site || !rows.length || rows.some(row => !approvalLabel(row.label))) return;
	return [
		`Allow grouped fill/select on ${site}?`,
		...rows.map(row => `[${row.ref}] ${row.action}: ${JSON.stringify(approvalLabel(row.label))} = ${JSON.stringify(row.value)}`),
	].join("\n");
}
