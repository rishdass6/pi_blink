/**
 * Purpose: Detect likely login screens and check the page after manual sign-in.
 * Role: ../browser/browser.ts uses these checks to pause automation when sign-in is needed.
 * Flow: Check visible fields and frames for login prompts. After the user hands control back,
 * check that the page is usable, on the expected site and free of detected challenges.
 * The probe reports what was actually observed — a challenge, none, or inconclusive — so
 * callers stop with a short safe reason instead of guessing why a check failed. The landed-tab
 * gate below rechecks a transient inconclusive/redirected probe once on the same live page.
 */

// Load the page and sign-in types used by the checks below.
import type { Frame, Page } from "playwright";
import { abortable } from "../browser/abortable.js";
import type { ManualAuthHandback, ManualAuthResult } from "../types.js";

export const SIGN_IN_CLOSED = "Browser or tab closed before verification. Your login may have been saved. Run /blink auth <url> again with the same site address to verify your session.";

// What the login probe actually observed. "inconclusive" means the check could not complete
// (inspection failure, abort or a closed page): automation still fails closed, but no caller
// may claim a challenge was seen.
export type LoginScreen = "challenge" | "none" | "inconclusive";

// Short safe stop reasons for the browser gates, one per observed outcome. None of them
// claims the user is signed in or out beyond what the probe saw.
export const LOGIN_CHALLENGE = "Sign-in required: a sign-in or verification form is visible. Run /blink auth to sign in manually, then try again.";
export const LOGIN_UNVERIFIED = "Sign-in could not be verified: the page could not be checked for a sign-in challenge, so this request was stopped. Run /blink auth to sign in manually, then try again.";
export const LOGIN_UNSTABLE = "Sign-in could not be verified: the page redirected or kept changing during the check, so this request was stopped. Wait for the page to settle and try again, or run /blink auth.";
// A fetch answered as unauthenticated: a site response, not a form seen on the page.
export const LOGIN_UNAUTHENTICATED = "Sign-in required: the site responded as unauthenticated for this session. Run /blink auth to sign in manually, then try again.";

// Return only the safe http(s) origin of an address, never its path or query.
export function safeOrigin(input: string): string | undefined {
	const url = URL.parse(input);
	if (!url || url.username || url.password) return;
	if (url.protocol !== "http:" && url.protocol !== "https:") return;
	return url.origin;
}

// Read the current page address’s safe origin only.
export function safePageOrigin(page: Page): string | undefined {
	try {
		return safeOrigin(page.url());
	} catch {
		return undefined;
	}
}

// Detect a common visible login challenge from hints only, reporting the observed outcome.
// Any inspection failure, abort or closed page is "inconclusive", never a seen challenge.
// The signal only abandons waiting on this pure read; callers recheck the signal before
// trusting the result, and treat anything but "none" as blocked (fail closed).
export async function loginScreen(page: Page, signal?: AbortSignal): Promise<LoginScreen> {
	if (page.isClosed()) return "inconclusive";
	try {
		const results = await abortable(signal, () => Promise.all(page.frames().map(frame => frame.locator("input, iframe, form").evaluateAll(elements => {
			const visible = (element: Element): boolean => {
				const rects = element.getClientRects();
				if (!rects.length || !rects[0].width || !rects[0].height) return false;
				const style = getComputedStyle(element);
				return style.display !== "none" && style.visibility !== "hidden";
			};
			const hints = (element: Element): string =>
				["autocomplete", "name", "id", "placeholder", "aria-label"]
					.map(name => element.getAttribute(name) ?? "")
					.join(" ")
					.toLowerCase();
			// Playwright CSS locators include nested open shadow roots, unlike document selectors.
			const inputs = elements.filter(element => element.localName === "input")
				.filter(element => visible(element) && !(element as HTMLInputElement).disabled);
			if (inputs.some(element => (element as HTMLInputElement).type === "password")) return true;
			if (inputs.some(element => /one-time-code|\botp\b|one[\s_-]*time|verification[\s_-]*code|\b2fa\b|\bmfa\b|\bcaptcha\b/.test(hints(element)))) {
				return true;
			}
			const captchaFrame = elements.some(element => {
				if (element.localName !== "iframe" || !visible(element)) return false;
				const rect = element.getClientRects()[0];
				return rect.width >= 300 && rect.height >= 250 && /\b(?:recaptcha|hcaptcha|captcha)\b/i.test(
					`${element.getAttribute("src") ?? ""} ${element.getAttribute("title") ?? ""}`,
				);
			});
			if (captchaFrame) return true;
			for (const form of elements) {
				if (form.localName !== "form" || !visible(form)) continue;
				const fields = Array.from(form.querySelectorAll("input")).filter(visible);
				const user = fields.some(element => {
					const type = (element as HTMLInputElement).type;
					return ["", "text", "search", "email", "tel"].includes(type) && /user|email|login|account/.test(hints(element));
				});
				const submit = Array.from(form.querySelectorAll("button, input")).filter(visible)
					.some(element => {
						const input = element as HTMLInputElement;
						const value = input.type === "submit" || input.type === "button"
							? input.getAttribute("value") ?? ""
							: "";
						return /sign\s*in|log\s*in|login/i.test(
							`${value} ${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""}`,
						);
					});
				if (user && submit) return true;
			}
			return false;
		}))));
		return results.some(Boolean) ? "challenge" : "none";
	} catch {
		return "inconclusive";
	}
}

// Gate for a tab that has just landed from navigation: one read-only recheck on the same
// live page when the first probe is inconclusive or a main-frame redirect lands during it.
// A visible challenge stops at once (never rechecked), a clean first probe passes with no
// extra wait, and a second inconclusive/redirected probe fails closed as unstable or
// unverified. This never navigates again; callers keep their own abort/origin handling.
export async function landedLoginBlock(page: Page, signal: AbortSignal): Promise<string | undefined> {
	if (page.isClosed()) return LOGIN_UNVERIFIED;
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame()) changed = true;
	}
	page.on("framenavigated", onNavigation);
	try {
		let screen = await loginScreen(page, signal);
		if (screen === "challenge") return LOGIN_CHALLENGE;
		if (screen === "none" && !changed) return undefined;
		if (signal.aborted || page.isClosed()) return changed ? LOGIN_UNSTABLE : LOGIN_UNVERIFIED;
		changed = false;
		screen = await loginScreen(page, signal);
		if (screen === "challenge") return LOGIN_CHALLENGE;
		if (screen === "none" && !changed) return undefined;
		return changed ? LOGIN_UNSTABLE : LOGIN_UNVERIFIED;
	} finally {
		try {
			page.off("framenavigated", onNavigation);
		} catch { /* already gone */ }
	}
}

// Fail-closed boolean form of loginScreen for callers that only need the gate.
export async function hasLoginChallenge(page: Page, signal?: AbortSignal): Promise<boolean> {
	return (await loginScreen(page, signal)) !== "none";
}

// Wait for explicit handback, cancellation, or the sign-in tab closing. Closing the tab aborts the prompt.
export async function waitForHandback(
	page: Page,
	handback: ManualAuthHandback,
	signal: AbortSignal,
): Promise<boolean | "closed"> {
	if (page.isClosed()) return "closed";
	if (signal.aborted) return false;
	const linked = new AbortController();
	let resolveStopped!: (value: false) => void;
	const stopped = new Promise<false>(resolve => {
		resolveStopped = resolve;
	});
	const onAbort = () => {
		linked.abort();
		resolveStopped(false);
	};
	signal.addEventListener("abort", onAbort, { once: true });
	let resolveClosed!: (value: "closed") => void;
	const closed = new Promise<"closed">(resolve => {
		resolveClosed = resolve;
	});
	const onClose = () => {
		resolveClosed("closed");
		linked.abort();
	};
	page.once("close", onClose);
	try {
		return await Promise.race([
			Promise.resolve().then(() => handback(linked.signal)).then(value => value === true).catch(() => false),
			stopped,
			closed,
		]);
	} finally {
		signal.removeEventListener("abort", onAbort);
		try {
			page.off("close", onClose);
		} catch { /* already gone */ }
		linked.abort();
	}
}

// Verify the page stayed on the expected origin, is usable, and shows no login challenge.
export async function verifyAuthPage(
	page: Page,
	expectedOrigin: string,
	signal: AbortSignal,
): Promise<ManualAuthResult> {
	const cancelled = "Sign-in cancelled. No access was verified.";
	const notUsable = "Sign-in page is not usable. No access was verified.";
	const wrongSite = "Sign-in page is not on the requested site. No access was verified.";
	const unstable = "Sign-in could not be verified: the page redirected or kept changing during the check. No access was verified. Run /blink auth again when the page has settled.";
	const unchecked = "Sign-in could not be verified: the page could not be checked for a sign-in challenge. No access was verified. Run /blink auth again.";
	if (signal.aborted) return { error: cancelled };
	if (page.isClosed()) return { error: SIGN_IN_CLOSED };
	let changed = false;
	function onNavigation(frame: Frame) {
		if (frame === page.mainFrame()) changed = true;
	}
	page.on("framenavigated", onNavigation);
	try {
		if (safePageOrigin(page) !== expectedOrigin) return { error: wrongSite };
		let usable = false;
		try {
			// Pure read only: abandon waiting on abort, then the signal check below reports cancellation.
			usable = await abortable(signal, () => page.evaluate(() => document.readyState !== "loading" && document.body !== null));
		} catch {
			usable = false;
		}
		if (signal.aborted) return { error: cancelled };
		if (page.isClosed()) return { error: SIGN_IN_CLOSED };
		if (changed) return { error: unstable };
		if (!usable) return { error: notUsable };
		const screen = await loginScreen(page, signal);
		if (signal.aborted) return { error: cancelled };
		if (page.isClosed()) return { error: SIGN_IN_CLOSED };
		if (screen === "inconclusive") return { error: unchecked };
		if (screen === "challenge") {
			return { error: "A sign-in form is still visible. No access was verified." };
		}
		if (changed) return { error: unstable };
		if (safePageOrigin(page) !== expectedOrigin) return { error: wrongSite };
		return { outcome: "access-confirmed", origin: expectedOrigin };
	} finally {
		try {
			page.off("framenavigated", onNavigation);
		} catch { /* already gone */ }
	}
}
