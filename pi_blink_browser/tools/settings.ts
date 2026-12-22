import { existsSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	BLINK_CONFIG_KEYS, BLINK_CONFIG_SPECS, BROWSER_MODES, CLEANUP_MODES, INTERACT_MODES,
	PERMISSION_MODES, REDACTION_MODES, blinkConfigPath, getBlinkConfig, getBlinkConfigLoadError,
} from "../config.js";

const modes = { browser: BROWSER_MODES, cleanup: CLEANUP_MODES, permissions: PERMISSION_MODES, interact: INTERACT_MODES, redaction: REDACTION_MODES };
const groups = new Map([["browser", "General"], ["permissions", "Safety & privacy"], ["Advanced", "More"]]);
const rows = [
	["browser", "Browser", "Use bundled Chromium or installed Chrome with a separate profile."],
	["cleanup", "Tab cleanup", "Show the dashboard, close tabs or keep tabs after a task."],
	["headless", "Browser window", "Headless runs in the background. Headed shows the browser."],
	["permissions", "Permissions", "When to ask before actions. Full skips ordinary approvals."],
	["interact", "Interaction", "Which targets are allowed. Full includes sensitive fields."],
	["redaction", "Redaction", "How much to mask in reads. None can expose credentials."],
	["Advanced", "Advanced", "Adjust concurrency, batch timeout and output size."],
	["Restore defaults", "Restore defaults", "Reset all settings, including the browser and safety modes."],
] as const;
type Save = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

async function dashboard(ctx: ExtensionCommandContext, index: number) {
	const config = getBlinkConfig();
	const display = { ...config, headless: config.headless ? "headless" : "headed" };
	return ctx.ui.custom<number | undefined>((tui, theme, keys, done) => ({
		render(width) {
			const lines = [theme.fg("accent", "Blink settings".slice(0, width))];
			rows.forEach(([key, name], i) => {
				const group = groups.get(key);
				if (group) lines.push(theme.fg("muted", group.slice(0, width)));
				const value = key === "Advanced" || key === "Restore defaults" ? "" : display[key];
				let color: "success" | "warning" | "error" | "text" = "text";
				if (value === "strict") color = "success";
				if (value === "balanced") color = "warning";
				if (value === "full" || value === "none") color = "error";
				const label = (i === index ? "> " : "  ") + name.padEnd(19);
				lines.push(theme.fg(i === index ? "accent" : "text", label.slice(0, width)) + theme.fg(color, value.slice(0, Math.max(0, width - label.length))));
			});
			lines.push("", rows[index][2].slice(0, width), theme.fg("dim", "Up/down move   Enter edit   Esc back".slice(0, width)));
			return lines;
		},
		handleInput(data) {
			if (keys.matches(data, "tui.select.confirm")) return done(index);
			if (keys.matches(data, "tui.select.cancel")) return done(undefined);
			if (keys.matches(data, "tui.select.up")) index = (index + rows.length - 1) % rows.length;
			else if (keys.matches(data, "tui.select.down")) index = (index + 1) % rows.length;
			else return;
			tui.requestRender();
		},
		invalidate() {},
	}), { blocked: { kind: "question", message: "Blink settings" } });
}

async function editSetting({ ui }: ExtensionCommandContext, key: string) {
	const config = getBlinkConfig();
	if (key === "Restore defaults") return await ui.confirm("Restore Blink defaults?", "Replace all current settings?") ? "reset" : undefined;
	if (key === "headless") {
		const mode = await ui.select("Browser window", ["Headless", "Headed (visible)"]);
		if (mode) return `headless ${mode === "Headless"}`;
		return;
	}
	if (key === "Advanced") {
		const selected = await ui.select("Advanced settings", [...BLINK_CONFIG_KEYS, "Show all settings"]);
		if (selected === "Show all settings") return "";
		const setting = BLINK_CONFIG_KEYS.find(key => key === selected);
		if (!setting) return;
		const { min, max } = BLINK_CONFIG_SPECS[setting];
		const value = await ui.input(`${setting} (${min}–${max}, current: ${config[setting]})`);
		if (value?.trim()) return `${setting} ${value.trim()}`;
		return;
	}
	const mode = key as keyof typeof modes;
	const value = await ui.select(`${mode} (current: ${config[mode]})`, [...modes[mode]]);
	if (value) return `${mode} ${value}`;
}

export async function settings(ctx: ExtensionCommandContext, save: Save) {
	let index = 0;
	do {
		let key: string | undefined;
		if (ctx.mode === "tui") {
			const selected = await dashboard(ctx, index);
			if (selected === undefined) return;
			index = selected;
			key = rows[index][0];
		} else {
			key = await ctx.ui.select("Settings", rows.map(row => row[0]));
		}
		if (!key || ctx.signal?.aborted) return;
		const args = await editSetting(ctx, key);
		if (args !== undefined && !ctx.signal?.aborted) await save(args, ctx);
	} while (ctx.mode === "tui" && !ctx.signal?.aborted);
}

// Only the interactive entry point offers setup. Loading the extension never writes a file.
export async function firstRun(ctx: ExtensionCommandContext, save: Save) {
	if (ctx.mode !== "tui" || getBlinkConfigLoadError() || existsSync(blinkConfigPath())) return;
	const browser = await ctx.ui.select("Welcome to Blink · 1/2 · Choose a dedicated browser profile", ["Bundled Chromium (recommended)", "Installed Google Chrome", "Skip for now"]);
	if (!browser || browser === "Skip for now" || ctx.signal?.aborted) return;
	const choice = await ctx.ui.select("2/2 · Balanced permissions, interaction and redaction · Dashboard cleanup", ["Save and continue", "Save and customize", "Skip for now"]);
	if (!choice || choice === "Skip for now" || ctx.signal?.aborted) return;
	await save(`browser ${browser.startsWith("Bundled") ? "chromium" : "chrome"}`, ctx);
	if (choice === "Save and customize") await settings(ctx, save);
}
