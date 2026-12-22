/**
 * Purpose: Register the /blink command for session control and manual sign-in.
 * Role: ../index.ts connects these user commands to the shared browser in ../browser/browser.ts;
 * ./tools.ts registers the model tools on the same handle.
 * Flow: Check the arguments, then call the matching browser method (or, for /blink config,
 * the settings in ../config.ts — refused while the browser is busy, reset included; typing
 * `permissions full` is itself the explicit opt-in, while `interact full` requires confirmation).
 * Ask the user to confirm sign-in or profile erasure when needed, and report the result in Pi.
 */

// Load Pi types, the browser handle type and the profile cleanup from ../browser/profile.ts.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { createBrowser } from "../browser/browser.js";
import { loadSites, parseBookmark } from "../browser/sites.js";
import { clearProfile } from "../browser/profile.js";
import {
	BLINK_CONFIG_KEYS, BLINK_CONFIG_SPECS, CLEANUP_MODES, INTERACT_MODES, PERMISSION_MODES, REDACTION_MODES, blinkConfigPath, getBlinkConfig, getBlinkConfigLoadError, getRedaction,
	resetBlinkConfig, setBlinkConfigValue,
} from "../config.js";
import type { BlinkConfig } from "../config.js";
import { firstRun, settings } from "./settings.js";

// Use the browser handle created in ../index.ts.
type Browser = ReturnType<typeof createBrowser>;

// Route menu choices through the same validation and confirmations as typed commands.
async function chooseCommand({ ui }: ExtensionCommandContext): Promise<string | undefined> {
	const choices: Record<string, string> = {
		"Session status": "status", "Sign in": "auth", "Saved sites": "sites",
		"Start browser": "start", "Stop browser": "stop", "Reset tabs": "reset",
		Settings: "config", "Run metrics": "metrics", Diagnostics: "status diagnostics", "Log out and erase profile": "logout",
	};
	const choice = await ui.select("Blink", Object.keys(choices));
	if (!choice) return;
	const command = choices[choice];
	if (command === "auth") {
		const url = await ui.input("Sign in — URL (blank for current page)", "https://…");
		if (url !== undefined) return "auth " + url.trim();
		return;
	}
	if (command === "sites") {
		const action = await ui.select("Saved sites", ["List", "Open", "Add", "Remove"]);
		if (!action) return;
		if (action === "List") return "sites";
		if (action === "Add") {
			const url = await ui.input("Save URL (blank for current page)", "https://…");
			if (url !== undefined) return "sites add " + url.trim();
			return;
		}
		const saved = loadSites();
		if ("error" in saved || !saved.sites.length) return "sites";
		const sites = new Map(saved.sites.map(site => [`${site.url} · ${site.id}`, site.id]));
		const label = await ui.select(action + " saved site", [...sites.keys()]);
		if (label) return `sites ${action.toLowerCase()} ${sites.get(label)}`;
		return;
	}
	return command;
}

export function registerCommands(pi: ExtensionAPI, browser: Browser, runSummary: (view: "metrics" | "diagnostics") => string) {
	// Report wrong arguments for commands that take none and skip the command.
	const usageError = (args: string, ctx: ExtensionCommandContext, usage: string): boolean => {
		if (!args.trim()) return false;
		ctx.ui.notify(usage, "error");
		return true;
	};

	const redactionWarning = "\x1b[91mWARNING: Unredacted reads can expose passwords, authentication tokens, session cookies and MFA codes to the model and provider.\x1b[39m";

	// Managed tabs (listed without launching) whose Blink edits may be unsaved, or
	// undefined when the tab list could not be read.
	const dirtyTabs = async (ctx: ExtensionCommandContext) => {
		const listed = await browser.tabs({ action: "list" }, ctx.signal);
		if (!("outcome" in listed) || listed.outcome !== "listed") return undefined;
		return listed.tabs.filter(tab => tab.unsavedEdits);
	};

	// Warn before a command closes tabs that may hold unsaved Blink edits. Without
	// interactive approval the command is blocked rather than silently discarding
	// work pi_blink cannot confirm the page saved.
	const confirmUnsavedDiscard = async (ctx: ExtensionCommandContext, action: string, cancelled: string): Promise<boolean> => {
		const dirty = await dirtyTabs(ctx);
		if (!dirty) {
			ctx.ui.notify(cancelled, "error");
			return false;
		}
		if (!dirty.length) return true;
		if (!ctx.hasUI) {
			ctx.ui.notify("Interactive confirmation is unavailable, so potentially unsaved pi_blink edits would not be discarded silently. Nothing was changed.", "error");
			return false;
		}
		const where = dirty.map(tab => `${tab.tabId}${tab.origin ? ` (${tab.origin})` : ""}`).join(", ");
		const confirmed = await ctx.ui.confirm(
			"pi_blink: unsaved edits",
			`${action} These managed tabs may contain edits made through pi_blink that have not been confirmed saved or submitted, and discarding them may lose that work: ${where}. Continue anyway?`,
			{ signal: ctx.signal },
		).catch(() => false);
		if (confirmed !== true || ctx.signal?.aborted) {
			ctx.ui.notify(cancelled, "info");
			return false;
		}
		return true;
	};

	const commands = {
		async start(args, ctx) {
			if (usageError(args, ctx, "Usage: /blink start")) return;
			const result = await browser.start(ctx.signal);
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else ctx.ui.notify(result.reused ? "pi_blink browser is already running." : "pi_blink browser started.", "info");
		},

		// Close the managed browser cleanly, keeping the profile on disk for later.
		async stop(args, ctx) {
			if (usageError(args, ctx, "Usage: /blink stop")) return;
			if (!await confirmUnsavedDiscard(ctx, "Stopping the browser closes all managed tabs.", "Stop cancelled. The browser is still running and nothing was closed.")) return;
			const result = await browser.stop(ctx.signal);
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else ctx.ui.notify("pi_blink browser stopped. Profile preserved. Some sites may require sign-in again.", "info");
		},

		// Cancel pending work and close managed tabs, keeping the browser profile.
		async reset(args, ctx) {
			if (usageError(args, ctx, "Usage: /blink reset")) return;
			if (!await confirmUnsavedDiscard(ctx, "Reset closes all managed tabs.", "Reset cancelled. Managed tabs are still open.")) return;
			const result = await browser.reset(ctx.signal);
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else ctx.ui.notify("pi_blink reset. Managed tabs are closed; profile preserved. Some sites may require sign-in again.", "info");
		},

		async metrics(args, ctx) {
			if (usageError(args, ctx, "Usage: /blink metrics")) return;
			ctx.ui.notify(runSummary("metrics"), "info");
		},

		// Show connection state only, never page content or credentials.
		async status(args, ctx) {
			const detailed = args.trim() === "diagnostics";
			if (!detailed && usageError(args, ctx, "Usage: /blink status [diagnostics]")) return;
			const status = browser.status();
			const config = getBlinkConfig();
			const lines = [
				`Browser: ${status.state}`,
				`Browser mode: ${status.browser}`,
				`Headless: ${status.headless}${status.headless !== config.headless ? " (visible for sign-in until /blink stop)" : ""}`,
				`Permissions: ${config.permissions}`,
				`Interact: ${config.interact}`,
				`Redaction: ${config.redaction}`,
				...(config.redaction === "none" ? [redactionWarning] : []),
				`Cleanup: ${config.cleanup}`,
				status.browser === "chrome"
					? "Profile: dedicated pi_blink Chrome profile (separate from your personal Chrome profile)"
					: "Profile: dedicated pi_blink default profile",
				`Busy: ${status.busy}`,
				`Sign-in pending: ${status.authPending}`,
				...(status.manualChrome ? ["Manual Blink Chrome: sign-in window open — quit it fully before confirming in Pi"] : []),
				`Managed tabs: ${status.managedTabs}`,
			];
			if (status.activeTabId) lines.push(`Active tab: ${status.activeTabId}`);
			const saved = loadSites();
			lines.push("error" in saved ? "Saved sites: unavailable; check sites.json" : `Saved sites: ${saved.sites.length} (not proof of sign-in)`);
			if (getBlinkConfigLoadError()) lines.push("Settings unavailable; check /blink config.");
			if (detailed) lines.push(runSummary("diagnostics"));
			ctx.ui.notify(lines.join("\n"), "info");
		},

		// List, save, remove or open explicit user-approved saved sites. Typing add/remove/
		// open here is the approval, except bare add (active page), whose derived URL the
		// user has not seen yet and which therefore asks first. Saved never means signed in.
		async sites(args, ctx) {
			const usage = "Usage: /blink sites [add [url]|remove id|open id]";
			const trimmed = args.trim();
			const parts = trimmed ? trimmed.split(/\s+/) : [];
			// The typed command is the explicit approval for these forms.
			const typedApproval = async () => true;
			const currentApproval = async (message: string, stop: AbortSignal) => {
				if (!ctx.hasUI || stop.aborted) return false;
				return (
					await ctx.ui.confirm("pi_blink: save active page as site?", message, {
						signal: stop,
						timeout: 60_000,
					})
				) === true;
			};
			let pending: Promise<import("../types.js").SitesResult> | undefined;
			if (!trimmed) pending = browser.sites({ action: "list" }, typedApproval, ctx.signal);
			else if (parts[0] === "add" && parts.length === 1) pending = browser.sites({ action: "add", current: true }, currentApproval, ctx.signal);
			else if (parts[0] === "add" && parts.length === 2) pending = browser.sites({ action: "add", url: parts[1] }, typedApproval, ctx.signal);
			else if (parts[0] === "remove" && parts.length === 2) pending = browser.sites({ action: "remove", id: parts[1] }, typedApproval, ctx.signal);
			else if (parts[0] === "open" && parts.length === 2) pending = browser.sites({ action: "open", id: parts[1] }, typedApproval, ctx.signal);
			else {
				ctx.ui.notify(usage, "error");
				return;
			}
			const result = await pending;
			if ("error" in result) {
				ctx.ui.notify(result.error, "error");
				return;
			}
			if (result.outcome === "listed") {
				const lines = [
					"Saved sites (saved does not mean signed in; nothing auto-opens):",
					...(result.sites.length ? result.sites.map(site => [site.id, site.name, site.url, site.entryUrl && `via ${site.entryUrl}`].filter(Boolean).join(" ")) : ["(none)"]),
					"",
					"Already open in managed tabs (open does not mean signed in):",
					...(result.openOrigins.length ? result.openOrigins : ["(none)"]),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			} else if (result.outcome === "saved") {
				ctx.ui.notify(result.alreadySaved
					? `Site already saved: ${result.site.url}. Saving does not sign you in there.`
					: `Saved site: ${result.site.url}. Saving does not sign you in there.`, "info");
			} else if (result.outcome === "removed") {
				ctx.ui.notify(`Removed saved site ${result.id}.`, "info");
			} else {
				ctx.ui.notify(`Opened ${result.site.url} in managed tab ${result.tabId}.`, "info");
			}
		},

		// Show or change the bounded non-secret preferences in ~/.pi/blink/config.json (see ../config.ts).
		// Saving is refused over a malformed or unsafe file; the error surfaced here never includes file content.
		// Changing browser or headless mode is never silent: while a browser is running, busy or signing
		// in, the change is refused and the user must /blink stop first (which itself warns
		// before discarding possibly unsaved edits). No setting changes while busy — reset
		// included, since reset would rewrite permissions mid-operation. Typing
		// `permissions full` is the explicit opt-in, so it saves with no extra prompt but
		// warns clearly that purchases and submits may proceed without asking. `interact full`
		// requires confirmation because it permits ambiguous or sensitive targets. Redaction is
		// independent of permissions and interaction; switching it to none requires confirmation.
		// The `cleanup` policy (dashboard|close|keep) is guidance surfaced to the model in
		// tab/site list results; saving it closes nothing by itself.
		async config(args, ctx) {
			const usage = "Usage: /blink config [key value|reset] — keys: concurrency (1-3), batchTimeoutMs (1-120000), outputLimit (1000-8000), browser (chromium|chrome), headless (true|false), permissions (strict|balanced|full), interact (strict|balanced|full), redaction (none|balanced|strict), cleanup (dashboard|close|keep).";
			const show = (config: BlinkConfig) => [
				`pi_blink config (${blinkConfigPath()}):`,
				...BLINK_CONFIG_KEYS.map(key => `${key}: ${config[key]} (${BLINK_CONFIG_SPECS[key].min}-${BLINK_CONFIG_SPECS[key].max})`),
				`browser: ${config.browser} (chromium|chrome)`,
				`headless: ${config.headless} (true|false)`,
				`permissions: ${config.permissions} (strict|balanced|full)`,
				`interact: ${config.interact} (strict|balanced|full)`,
				`redaction: ${config.redaction} (none|balanced|strict)`,
				...(config.redaction === "none" ? [redactionWarning] : []),
				`cleanup: ${config.cleanup} (dashboard|close|keep)`,
			].join("\n");
			// Refuse browser/headless mode changes that would not match a live browser.
			const switchBlocked = (target: string | boolean) => {
				const current = browser.status();
				const headless = typeof target === "boolean";
				if (target === (headless ? getBlinkConfig().headless : current.browser)) return false;
				if (current.authPending) {
					ctx.ui.notify(headless
						? "Finish or cancel sign-in first, then change the headless setting. Nothing was changed."
						: "Finish or cancel sign-in first, then change the browser mode. Nothing was switched.", "error");
					return true;
				}
				if (current.state === "running" || current.busy) {
					ctx.ui.notify(headless
						? "Stop the pi_blink browser with /blink stop first, then change the headless setting. The running browser was not changed."
						: "Stop the pi_blink browser with /blink stop first, then change the browser mode. The running browser and its profile were not switched.", "error");
					return true;
				}
				return false;
			};
			// No setting changes mid-operation: a busy browser keeps the gates it started with.
			const busyBlocked = (): boolean => {
				const current = browser.status();
				if (!current.busy && !current.authPending) return false;
				ctx.ui.notify("Browser is busy. Wait for the current operation to finish, then change settings. Nothing was changed.", "error");
				return true;
			};
			const trimmed = args.trim();
			// A malformed saved file already falls back to defaults; say so, without echoing its content.
			if (!trimmed) {
				const loadError = getBlinkConfigLoadError();
				if (loadError) ctx.ui.notify(loadError, "error");
				ctx.ui.notify(show(getBlinkConfig()), "info");
				return;
			}
			const parts = trimmed.split(/\s+/);
			if (parts.length === 1 && parts[0] === "reset") {
				if (busyBlocked()) return;
				if (switchBlocked("chromium")) return;
				if (switchBlocked(true)) return;
				const result = resetBlinkConfig();
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else ctx.ui.notify(`pi_blink config reset to defaults.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "browser") {
				if (parts[1] !== "chromium" && parts[1] !== "chrome") {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				if (switchBlocked(parts[1])) return;
				const result = setBlinkConfigValue("browser", parts[1]);
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else ctx.ui.notify(`Saved browser. Runs from now on use ${parts[1] === "chrome" ? "installed Google Chrome on its dedicated Blink profile" : "bundled Chromium on its dedicated profile"}; the other Blink profile is untouched and your personal Chrome profile is never used.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "headless") {
				if (parts[1] !== "true" && parts[1] !== "false") {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				if (switchBlocked(parts[1] === "true")) return;
				const result = setBlinkConfigValue("headless", parts[1] === "true");
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else ctx.ui.notify(`Saved headless: ${parts[1]}.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "permissions") {
				if (!PERMISSION_MODES.some(mode => mode === parts[1])) {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				const result = setBlinkConfigValue("permissions", parts[1]);
				if ("error" in result) ctx.ui.notify(result.error, "error");
				// The typed command is the opt-in: no extra prompt, but warn clearly.
				else if (parts[1] === "full") ctx.ui.notify(`Saved permissions: full. WARNING: full permissions mean pi_blink may act without asking for confirmation first — including purchases and submits (placing orders or submitting forms). Choose strict or balanced to restore confirmation gates.\n${show(result.config)}`, "warning");
				else ctx.ui.notify(`Saved permissions: ${parts[1]}.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "interact") {
				if (!INTERACT_MODES.some(mode => mode === parts[1])) {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				if (parts[1] === "full") {
					if (!ctx.hasUI) {
						ctx.ui.notify("Interactive confirmation is unavailable, so full interaction mode was not enabled.", "error");
						return;
					}
					const confirmed = await ctx.ui.confirm(
						"Enable full interaction mode?",
						"WARNING: Full interaction mode permits acting on ambiguous or sensitive targets, including credential fields. Permission checks and read-result redaction still apply independently. Enable it?",
						{ signal: ctx.signal },
					).catch(() => false);
					if (confirmed !== true || ctx.signal?.aborted) {
						ctx.ui.notify("Full interaction mode remains disabled. Nothing was changed.", "info");
						return;
					}
					if (busyBlocked()) return;
				}
				const result = setBlinkConfigValue("interact", parts[1]);
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else if (parts[1] === "full") ctx.ui.notify(`Saved interact: full. WARNING: Full interaction mode permits acting on ambiguous or sensitive targets, including credential fields. Permission checks and read-result redaction still apply independently. Choose strict or balanced for more restrictive target selection.\n${show(result.config)}`, "warning");
				else ctx.ui.notify(`Saved interact: ${parts[1]}.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "redaction") {
				if (!REDACTION_MODES.some(mode => mode === parts[1])) {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				if (parts[1] === "none" && getRedaction() !== "none") {
					if (!ctx.hasUI) {
						ctx.ui.notify("Interactive confirmation is unavailable, so read-result redaction remains enabled.", "error");
						return;
					}
					const confirmed = await ctx.ui.confirm(
						"Disable read redaction?",
						`${redactionWarning} Switch to none?`,
						{ signal: ctx.signal },
					).catch(() => false);
					if (confirmed !== true || ctx.signal?.aborted) {
						ctx.ui.notify("Redaction remains enabled. Nothing was changed.", "info");
						return;
					}
					if (busyBlocked()) return;
				}
				const result = setBlinkConfigValue("redaction", parts[1]);
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else ctx.ui.notify(`Saved redaction: ${parts[1]}.\n${show(result.config)}`, parts[1] === "none" ? "warning" : "info");
				return;
			}
			if (parts.length === 2 && parts[0] === "cleanup") {
				if (!CLEANUP_MODES.some(mode => mode === parts[1])) {
					ctx.ui.notify(usage, "error");
					return;
				}
				if (busyBlocked()) return;
				const result = setBlinkConfigValue("cleanup", parts[1]);
				if ("error" in result) ctx.ui.notify(result.error, "error");
				else ctx.ui.notify(`Saved cleanup: ${parts[1]}. ${parts[1] === "dashboard"
					? "At task end the model keeps one task-opened dashboard tab per site for reuse and closes temporary task tabs."
					: parts[1] === "close"
						? "At task end the model closes the tabs it opened for the task."
						: "At task end the model leaves task-opened tabs open."} Pre-existing or unrelated tabs and tabs with possibly unsaved edits are never closed automatically, and an explicit user instruction overrides this setting.\n${show(result.config)}`, "info");
				return;
			}
			if (parts.length !== 2 || !(BLINK_CONFIG_KEYS as readonly string[]).includes(parts[0]) || !/^-?\d+$/.test(parts[1])) {
				ctx.ui.notify(usage, "error");
				return;
			}
			if (busyBlocked()) return;
			const result = setBlinkConfigValue(parts[0], Number(parts[1]));
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else ctx.ui.notify(`Saved ${parts[0]}.\n${show(result.config)}`, "info");
		},

		// Hand the browser to the user for manual sign-in, with no time limit for MFA.
		async auth(args, ctx) {
			const url = args.trim();
			if (/\s/.test(url)) {
				ctx.ui.notify("Usage: /blink auth [url] — pass at most one full HTTP(S) URL.", "error");
				return;
			}
			// Reject before any launch or navigation: without a UI there is
			// nobody who could confirm the sign-in handback.
			if (!ctx.hasUI) {
				ctx.ui.notify("Interactive sign-in confirmation is unavailable, so sign-in was not started and the browser was not navigated.", "error");
				return;
			}
			const result = await browser.manualAuth(url ? { url } : {}, async signal => {
				// No timeout: sign-in with MFA or CAPTCHA may take as long as the user needs.
				if (!ctx.hasUI || signal.aborted) return false;
				return (
					await ctx.ui.confirm(
						"pi_blink: finished signing in?",
						getBlinkConfig().browser === "chrome"
							? "Finish signing in and complete any MFA in the separate dedicated Blink Chrome window (never your personal Chrome profile), then quit that Chrome window completely, then return here and select Yes only if you signed in. Pi will then reopen the same dedicated Blink profile for automation and verify the page. The agent is paused until you confirm."
							: "Keep Chromium open until Pi confirms verification. Finish signing in and complete any MFA, then return here and select Yes only if you can access the intended page. The agent is paused until you confirm and may then read and use the page.",
						{ signal },
					)
				) === true;
			}, ctx.signal, async (message, stop) => {
				// A headless restart closes all tabs; ordinary sign-in navigation risks only the active tab.
				if (!ctx.hasUI || stop.aborted) return false;
				return (
					await ctx.ui.confirm("pi_blink: continue to manual sign-in?", message, {
						signal: stop,
						timeout: 60_000,
					})
				) === true;
			});
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else {
				ctx.ui.notify(`Access checked for ${result.origin} in ${getBlinkConfig().browser}. Future sign-in may be required.`, "info");
				if (!result.dashboardUrl || ctx.signal?.aborted) return;
				const dashboard = new URL(result.dashboardUrl);
				const name = dashboard.hostname;
				// Never infer an entry URL from redirects. Only offer the user's own validated URL.
				const candidate = url && url !== dashboard.href ? parseBookmark(dashboard.href, name, url) : undefined;
				const entryUrl = candidate && !("error" in candidate) ? candidate.entryUrl : undefined;
				const listed = await browser.sites({ action: "list" }, async () => false, ctx.signal);
				if ("error" in listed) {
					ctx.ui.notify(listed.error, "warning");
					return;
				}
				if (listed.outcome !== "listed") return;
				const existing = listed.sites.find(site => site.url === dashboard.href);
				if (existing && (!entryUrl || entryUrl === existing.entryUrl)) return;
				let declined = false;
				const saved = await browser.sites({
					action: "add", url: dashboard.href, name: existing?.name ?? name, ...(entryUrl && { entryUrl }),
				}, async (message, signal) => {
					const approved = await ctx.ui.confirm("pi_blink: remember this site?", message, { signal });
					declined = !approved;
					return approved;
				}, ctx.signal);
				if (declined) return;
				if ("error" in saved) ctx.ui.notify(saved.error, "warning");
				else if (saved.outcome === "saved") ctx.ui.notify(`Saved site: ${saved.site.url}`, "info");
			}
		},

		// Erase the whole dedicated profile, but only after explicit interactive confirmation.
		async logout(args, ctx) {
			if (usageError(args, ctx, "Usage: /blink logout")) return;
			if (!ctx.hasUI) {
				ctx.ui.notify("Interactive confirmation is unavailable. The pi_blink profile was not erased.", "error");
				return;
			}
			if (browser.status().authPending) {
				ctx.ui.notify("Finish or cancel sign-in first.", "error");
				return;
			}
			const dirty = await dirtyTabs(ctx);
			const unsaved = dirty && dirty.length
				? " Managed tabs with potentially unsaved pi_blink edits will also close and that work may be lost; pi_blink cannot confirm the pages saved it."
				: "";
			const mode = browser.status().browser;
			const profileName = mode === "chrome" ? "dedicated pi_blink Chrome profile" : "dedicated pi_blink default profile";
			const confirmed = await ctx.ui.confirm(
				"pi_blink: erase profile?",
				`Permanently remove the entire ${profileName}, including sign-ins for all sites and all saved local data? Only this ${mode} Blink profile is erased; the other Blink browser's profile is untouched, and your personal Chrome profile is never used by pi_blink, so it is not erased. The entire managed browser window will close. This does not sign you out elsewhere or revoke sessions on other devices or browsers.${unsaved} This cannot be undone.`,
				{ signal: ctx.signal },
			).catch(() => false);
			if (confirmed !== true || ctx.signal?.aborted) {
				ctx.ui.notify("Logout cancelled. Nothing was erased.", "info");
				return;
			}
			const result = await browser.cleanupProfile(clearProfile, mode, ctx.signal);
			if ("error" in result) ctx.ui.notify(result.error, "error");
			else ctx.ui.notify("pi_blink profile erased. The next start will create a fresh profile.", "info");
		},
	} satisfies Record<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>;

	pi.registerCommand("blink", {
		description: "Open Blink or run: " + Object.keys(commands).join(", "),
		handler: async (args, ctx) => {
			let input = args.trim();
			if (!input && ctx.hasUI) {
				await firstRun(ctx, commands.config);
				if (ctx.signal?.aborted) return;
				while (!ctx.signal?.aborted) {
					const selected = await chooseCommand(ctx);
					if (!selected) return;
					if (selected !== "config") {
						input = selected.trim();
						break;
					}
					await settings(ctx, commands.config);
					if (ctx.mode !== "tui") return;
				}
				if (!input) return;
			}
			const name = input.split(/\s+/, 1)[0];
			if (!Object.hasOwn(commands, name)) {
				ctx.ui.notify("Usage: /blink " + Object.keys(commands).join("|"), "error");
				return;
			}
			await commands[name as keyof typeof commands](input.slice(name.length).trim(), ctx);
		},
	});
}
