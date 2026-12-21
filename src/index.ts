/**
 * Purpose: Register pi_blink with Pi without starting Chromium on load.
 * Role: This is the extension entry point. It creates the one shared browser handle
 * from ./browser/browser.ts and hands it to the tools and commands in ./tools/.
 * Flow: Create the handle, register tools, commands and run metrics, then close the
 * browser on Pi shutdown. Chromium launches lazily on the first browser request.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBrowser } from "./browser/browser.js";
import { registerMetrics } from "./metrics.js";
import { registerCommands } from "./tools/commands.js";
import { registerTools } from "./tools/tools.js";

// Pi gives us its API. Create one shared browser handle; nothing launches Chromium yet.
export default function (pi: ExtensionAPI) {
	let setBrowserStatus: ((connected: boolean) => void) | undefined;
	const browser = createBrowser(connected => setBrowserStatus?.(connected));

	pi.on("session_start", (_event, ctx) => {
		setBrowserStatus = ctx.hasUI && ctx.ui?.setStatus
			? connected => {
				try {
					ctx.ui.setStatus("pi_blink", connected ? "Browser connected" : "Browser disconnected");
				} catch { /* Footer UI must not affect browser operations. */ }
			}
			: undefined;
		setBrowserStatus?.(browser.status().state === "running");
	});

	// Register the model tools and the /blink menu on the same handle,
	// so every tool and command works on one browser session.
	registerTools(pi, browser);
	const runSummary = registerMetrics(pi);
	registerCommands(pi, browser, runSummary);

	// Close the managed window when Pi exits or reloads, keeping the profile on disk.
	pi.on("session_shutdown", async () => {
		await browser.close();
	});
}
