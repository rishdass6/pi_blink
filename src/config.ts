/**
 * Purpose: Hold pi_blink's bounded, non-secret preferences in ~/.pi/blink/config.json.
 * Role: /blink config updates limits shared by the batch scheduler, snapshots and extractions,
 * the explicit browser choice (bundled Chromium by default, or installed Google Chrome),
 * headless mode, the permission and interaction modes (strict, balanced or full), read-result redaction
 * (none, balanced or strict), and the end-of-task tab cleanup policy (dashboard, close or keep —
 * guidance for the model only; nothing here closes tabs automatically).
 * Flow: Load the file lazily, exactly once, on first use. A missing file means defaults and
 * creates nothing. Legacy files missing permissions, interaction mode or redaction use their balanced defaults.
 * A malformed or unsafe file means defaults in memory (permissions, interaction mode and redaction falling back to strict,
 * failing closed) and no later save overwrites it. A valid save preserves unknown keys,
 * refuses symlink paths, and renames a temp file over config.json so readers never see a
 * half-written file.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The numeric settings, their defaults, and the bounds every value must stay inside.
// The non-numeric settings are validated the same strict way and never inferred: the
// browser choice (bundled Chromium unless the user explicitly saved "chrome"), the
// permission and interaction modes (balanced unless explicitly saved; a malformed file
// fails both to strict), read-result redaction (balanced unless explicitly saved), headless mode
// (true unless explicitly saved), and the cleanup policy
// (dashboard unless explicitly saved; legacy files with no cleanup key also mean dashboard).
export type BlinkConfigKey = "concurrency" | "batchTimeoutMs" | "outputLimit";
export type BrowserMode = "chromium" | "chrome";
export type PermissionMode = "strict" | "balanced" | "full";
export type InteractMode = PermissionMode;
export type RedactionMode = "none" | "balanced" | "strict";
export type CleanupMode = "dashboard" | "close" | "keep";
export type BlinkConfig = Record<BlinkConfigKey, number> & {
	browser: BrowserMode;
	headless: boolean;
	permissions: PermissionMode;
	interact: InteractMode;
	redaction: RedactionMode;
	cleanup: CleanupMode;
};
export const BLINK_CONFIG_KEYS: readonly BlinkConfigKey[] = ["concurrency", "batchTimeoutMs", "outputLimit"];
export const BROWSER_MODES: readonly BrowserMode[] = ["chromium", "chrome"];
export const PERMISSION_MODES: readonly PermissionMode[] = ["strict", "balanced", "full"];
export const INTERACT_MODES: readonly InteractMode[] = PERMISSION_MODES;
export const REDACTION_MODES: readonly RedactionMode[] = ["none", "balanced", "strict"];
export const CLEANUP_MODES: readonly CleanupMode[] = ["dashboard", "close", "keep"];
export const BLINK_CONFIG_SPECS: Record<BlinkConfigKey, { min: number; max: number; defaultValue: number }> = {
	concurrency: { min: 1, max: 3, defaultValue: 3 },
	batchTimeoutMs: { min: 1, max: 120_000, defaultValue: 30_000 },
	outputLimit: { min: 1_000, max: 8_000, defaultValue: 8_000 },
};
const MAX_CONFIG_BYTES = 65_536;
const LOAD_ERROR =
	"Saved pi_blink config is malformed or unsafe; using defaults. Fix or remove ~/.pi/blink/config.json before saving changes.";
const SAVE_ERROR = "Could not save pi_blink config safely. The previous settings were kept.";

// Module-level state, loaded once per process. Per-extension objects can pass explicit
// values to the resolvers below instead; nothing here caches a value at import time.
let loaded = false;
let blocked = false;
let loadError: string | undefined;
let current: BlinkConfig = defaultsOf();
let extras: Record<string, unknown> = Object.create(null);

function defaultsOf(): BlinkConfig {
	return {
		concurrency: BLINK_CONFIG_SPECS.concurrency.defaultValue,
		batchTimeoutMs: BLINK_CONFIG_SPECS.batchTimeoutMs.defaultValue,
		outputLimit: BLINK_CONFIG_SPECS.outputLimit.defaultValue,
		browser: "chromium",
		headless: true,
		permissions: "balanced",
		interact: "balanced",
		redaction: "balanced",
		cleanup: "dashboard",
	};
}

// The one fixed location planned in PROJECT_GOALS_AND_DESC.md, resolved fresh from homedir()
// so a HOME set before the first use is honored.
export function blinkConfigPath(): string {
	return join(homedir(), ".pi", "blink", "config.json");
}

function configDirs(): string[] {
	const blinkDir = join(homedir(), ".pi", "blink");
	return [join(homedir(), ".pi"), blinkDir];
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function validValue(key: BlinkConfigKey, value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	const spec = BLINK_CONFIG_SPECS[key];
	return value >= spec.min && value <= spec.max ? value : undefined;
}

function validBrowser(value: unknown): BrowserMode | undefined {
	return value === "chromium" || value === "chrome" ? value : undefined;
}

function validHeadless(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function validPermissions(value: unknown): PermissionMode | undefined {
	return PERMISSION_MODES.find(mode => mode === value);
}

function validRedaction(value: unknown): RedactionMode | undefined {
	return REDACTION_MODES.find(mode => mode === value);
}

function validCleanup(value: unknown): CleanupMode | undefined {
	return CLEANUP_MODES.find(mode => mode === value);
}

// Any existing link in the .pi/blink chain or the file itself makes the path unsafe to use.
function unsafeExistingPath(path: string, mustBeDir: boolean): boolean {
	try {
		const info = lstatSync(path);
		return info.isSymbolicLink() || (mustBeDir ? !info.isDirectory() : !info.isFile());
	} catch (error) {
		return errorCode(error) !== "ENOENT";
	}
}

// Step 1 (first use only): read and validate the file, or settle on defaults.
// Step 2: mark malformed or unsafe files blocked so a later save cannot clobber them.
function loadOnce(): void {
	if (loaded) return;
	loaded = true;
	const path = blinkConfigPath();
	try {
		for (const dir of configDirs()) {
			try {
				lstatSync(dir);
			} catch (error) {
				if (errorCode(error) !== "ENOENT") throw error;
				continue;
			}
			if (unsafeExistingPath(dir, true)) throw new Error("unsafe");
		}
		let text: string;
		try {
			const info = lstatSync(path);
			if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error("unsafe");
			text = readFileSync(path, "utf8");
		} catch (error) {
			if (errorCode(error) === "ENOENT") return;
			throw error;
		}
		const parsed: unknown = JSON.parse(text);
		if (!isPlainRecord(parsed)) throw new Error("malformed");
		const next = defaultsOf();
		const kept: Record<string, unknown> = Object.create(null);
		for (const [key, value] of Object.entries(parsed)) {
			if (key === "browser") {
				const checked = validBrowser(value);
				if (checked === undefined) throw new Error("malformed");
				next.browser = checked;
			} else if (key === "headless") {
				const checked = validHeadless(value);
				if (checked === undefined) throw new Error("malformed");
				next.headless = checked;
			} else if (key === "permissions") {
				const checked = validPermissions(value);
				if (checked === undefined) throw new Error("malformed");
				next.permissions = checked;
			} else if (key === "interact") {
				const checked = validPermissions(value);
				if (checked === undefined) throw new Error("malformed");
				next.interact = checked;
			} else if (key === "redaction") {
				const checked = validRedaction(value);
				if (checked === undefined) throw new Error("malformed");
				next.redaction = checked;
			} else if (key === "cleanup") {
				const checked = validCleanup(value);
				if (checked === undefined) throw new Error("malformed");
				next.cleanup = checked;
			} else if ((BLINK_CONFIG_KEYS as readonly string[]).includes(key)) {
				const checked = validValue(key as BlinkConfigKey, value);
				if (checked === undefined) throw new Error("malformed");
				next[key as BlinkConfigKey] = checked;
			} else {
				// Unknown keys never take effect, but a save re-emits them instead of dropping them.
				kept[key] = value;
			}
		}
		current = next;
		extras = kept;
	} catch {
		// A broken file must not silently relax permissions, interaction or read masks.
		current = { ...defaultsOf(), permissions: "strict", interact: "strict", redaction: "strict" };
		extras = Object.create(null);
		blocked = true;
		loadError = LOAD_ERROR;
	}
}

// Current settings as a copy, so callers cannot mutate the shared state.
export function getBlinkConfig(): BlinkConfig {
	loadOnce();
	return { ...current };
}

// Safe, content-free note about a malformed or unsafe saved file, or undefined when it is fine.
export function getBlinkConfigLoadError(): string | undefined {
	loadOnce();
	return loadError;
}

// Resolve an explicit caller value, falling back to the saved setting when it is unusable.
export function resolveConcurrency(value?: unknown): number {
	return validValue("concurrency", value) ?? getBlinkConfig().concurrency;
}

export function resolveBatchTimeoutMs(value?: unknown): number {
	return validValue("batchTimeoutMs", value) ?? getBlinkConfig().batchTimeoutMs;
}

export function resolveOutputLimit(value?: unknown): number {
	return validValue("outputLimit", value) ?? getBlinkConfig().outputLimit;
}

// The saved browser choice. Defaults to bundled Chromium; callers must not switch a
// running browser to this mode silently (see ../browser/browser.ts).
export function resolveBrowserMode(): BrowserMode {
	return getBlinkConfig().browser;
}

// The saved permission mode: balanced by default (including legacy files with no
// permissions key), strict when the saved file is malformed or unsafe.
export function resolvePermissionMode(): PermissionMode {
	return getBlinkConfig().permissions;
}

// The saved interaction mode, balanced by default (strict if the saved file is malformed or unsafe).
export function resolveInteractMode(): InteractMode {
	return getBlinkConfig().interact;
}

// The saved read-result redaction mode, balanced by default.
export function getRedaction(): RedactionMode {
	loadOnce();
	return current.redaction;
}

// The saved end-of-task cleanup policy, surfaced to the model by the tab/site list
// results: dashboard by default (including legacy files with no cleanup key). It is
// model guidance only — no code closes tabs automatically from this value.
export function resolveCleanupMode(): CleanupMode {
	return getBlinkConfig().cleanup;
}

// Create the .pi/blink directories when a save is requested, refusing any link in the chain.
function ensureConfigDirs(): string | undefined {
	for (const dir of configDirs()) {
		try {
			lstatSync(dir);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return SAVE_ERROR;
			try {
				mkdirSync(dir, { mode: 0o700 });
			} catch (mkdirError) {
				if (errorCode(mkdirError) !== "EEXIST") return SAVE_ERROR;
			}
		}
		if (unsafeExistingPath(dir, true)) return SAVE_ERROR;
	}
	return undefined;
}

// Step 1: recheck the destination. Step 2: write a fresh temp file beside it.
// Step 3: rename over config.json. The in-memory settings change only after the rename.
function save(next: BlinkConfig): string | undefined {
	loadOnce();
	if (blocked) return LOAD_ERROR;
	const dirError = ensureConfigDirs();
	if (dirError) return dirError;
	const path = blinkConfigPath();
	if (unsafeExistingPath(path, false)) return SAVE_ERROR;
	const out: Record<string, unknown> = Object.create(null);
	for (const [key, value] of Object.entries(extras)) out[key] = value;
	for (const key of BLINK_CONFIG_KEYS) out[key] = next[key];
	out.browser = next.browser;
	out.headless = next.headless;
	out.permissions = next.permissions;
	out.interact = next.interact;
	out.redaction = next.redaction;
	out.cleanup = next.cleanup;
	const tempPath = join(homedir(), ".pi", "blink", `.config.json.${process.pid}.${randomUUID()}.tmp`);
	try {
		const text = `${JSON.stringify(out, null, 2)}\n`;
		if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) return SAVE_ERROR;
		writeFileSync(tempPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
		if (unsafeExistingPath(path, false)) {
			rmSync(tempPath, { force: true });
			return SAVE_ERROR;
		}
		renameSync(tempPath, path);
	} catch {
		try {
			rmSync(tempPath, { force: true });
		} catch { /* nothing safe left to clean up */ }
		return SAVE_ERROR;
	}
	current = { ...next };
	return undefined;
}

// Validate and save one known setting. Rejected attempts change neither disk nor memory.
export function setBlinkConfigValue(key: string, value: unknown): { config: BlinkConfig } | { error: string } {
	loadOnce();
	if (key === "browser") {
		const checkedBrowser = validBrowser(value);
		if (checkedBrowser === undefined) return { error: "browser must be chromium or chrome." };
		const browserError = save({ ...current, browser: checkedBrowser });
		return browserError ? { error: browserError } : { config: { ...current } };
	}
	if (key === "headless") {
		const checkedHeadless = validHeadless(value);
		if (checkedHeadless === undefined) return { error: "headless must be true or false." };
		const headlessError = save({ ...current, headless: checkedHeadless });
		return headlessError ? { error: headlessError } : { config: { ...current } };
	}
	if (key === "permissions") {
		const checkedPermissions = validPermissions(value);
		if (checkedPermissions === undefined) return { error: "permissions must be strict, balanced or full." };
		const permissionsError = save({ ...current, permissions: checkedPermissions });
		return permissionsError ? { error: permissionsError } : { config: { ...current } };
	}
	if (key === "interact") {
		const checkedInteract = validPermissions(value);
		if (checkedInteract === undefined) return { error: "interact must be strict, balanced or full." };
		const interactError = save({ ...current, interact: checkedInteract });
		return interactError ? { error: interactError } : { config: { ...current } };
	}
	if (key === "redaction") {
		const checkedRedaction = validRedaction(value);
		if (checkedRedaction === undefined) return { error: "redaction must be none, balanced or strict." };
		const redactionError = save({ ...current, redaction: checkedRedaction });
		return redactionError ? { error: redactionError } : { config: { ...current } };
	}
	if (key === "cleanup") {
		const checkedCleanup = validCleanup(value);
		if (checkedCleanup === undefined) return { error: "cleanup must be dashboard, close or keep." };
		const cleanupError = save({ ...current, cleanup: checkedCleanup });
		return cleanupError ? { error: cleanupError } : { config: { ...current } };
	}
	if (!(BLINK_CONFIG_KEYS as readonly string[]).includes(key)) {
		return { error: `Unknown setting. Use one of: ${[...BLINK_CONFIG_KEYS, "browser", "headless", "permissions", "interact", "redaction", "cleanup"].join(", ")}.` };
	}
	const typedKey = key as BlinkConfigKey;
	const checked = validValue(typedKey, value);
	if (checked === undefined) {
		const spec = BLINK_CONFIG_SPECS[typedKey];
		return { error: `${typedKey} must be a whole number from ${spec.min} to ${spec.max}.` };
	}
	const error = save({ ...current, [typedKey]: checked });
	return error ? { error } : { config: { ...current } };
}

// Save the defaults, still preserving unknown keys already in the file.
export function resetBlinkConfig(): { config: BlinkConfig } | { error: string } {
	const error = save(defaultsOf());
	return error ? { error } : { config: { ...current } };
}
