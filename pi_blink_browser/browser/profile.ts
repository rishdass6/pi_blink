/**
 * Purpose: Protect the two dedicated Blink profiles that store sign-ins between sessions.
 * Role: ./browser.ts uses this file when starting bundled Chromium or installed Chrome, or
 * carrying out a confirmed logout. The profiles are fixed allow-listed directories under
 * ~/.pi/blink/profiles/ ("default" for Chromium, "chrome" for Google Chrome) and are never
 * shared with each other or with any personal browser profile.
 * Flow: Check the profile path, lock it and disable password saving before launch. Release the lock
 * when the browser closes. Confirmed logout checks and locks the same profile again before erasing it.
 */

// Load the Node helpers used for UUIDs, files, the home directory and paths.
import { randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readFile,
	readdir,
	rename,
	rm,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Error messages and small helpers.
const OUTSIDE_PROFILE_MESSAGE =
	"Refusing to use a profile outside the fixed pi_blink location.";
const UNSAFE_PATH_MESSAGE =
	"Refusing to use the pi_blink profile with an unsafe path.";
const PROFILE_IN_USE_MESSAGE =
	"The pi_blink profile is in use by another session.";
const NOT_BROWSER_PROFILE_MESSAGE =
	"Refusing to clear a directory that is not a pi_blink browser profile.";
const BAD_PREFERENCES_MESSAGE =
	"The pi_blink profile Preferences cannot be updated safely.";
const OPERATION_CANCELLED_MESSAGE = "Profile operation cancelled.";

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function throwIfAborted(signal: AbortSignal): void {
	if (signal?.aborted) {
		throw new Error(OPERATION_CANCELLED_MESSAGE);
	}
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

// Fixed profile paths and directory chains. Only these two names may ever be used.
type ProfileName = "default" | "chrome";
const PROFILE_NAMES: readonly ProfileName[] = ["default", "chrome"];

function fixedProfileDirectory(name: ProfileName): string {
	return join(homedir(), ".pi", "blink", "profiles", name);
}

function profileNameFor(directory: string): ProfileName | undefined {
	if (typeof directory !== "string" || !directory) return undefined;
	const candidate = resolve(directory);
	for (const name of PROFILE_NAMES) {
		const expected = resolve(fixedProfileDirectory(name));
		const same = process.platform === "win32"
			? candidate.toLowerCase() === expected.toLowerCase()
			: candidate === expected;
		if (same) return name;
	}
	return undefined;
}

function chainPaths(name: ProfileName): string[] {
	const paths: string[] = [];
	let current = homedir();
	for (const part of [".pi", "blink", "profiles", name]) {
		current = join(current, part);
		paths.push(current);
	}
	return paths;
}

// True when the whole .pi..profiles/<name> chain exists as real directories.
// False only when some part is missing; anything unsafe throws.
async function assertSafeChain(name: ProfileName): Promise<boolean> {
	for (const path of chainPaths(name)) {
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(path);
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return false;
			}
			throw new Error(UNSAFE_PATH_MESSAGE);
		}
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(UNSAFE_PATH_MESSAGE);
		}
	}
	return true;
}

// Create one real directory if it is missing (tolerating a race that
// creates it first), then verify it is a real directory, not a link.
async function ensureRealDirectory(path: string, tighten: boolean): Promise<void> {
	let info: Awaited<ReturnType<typeof lstat>> | undefined;
	try {
		info = await lstat(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw new Error(UNSAFE_PATH_MESSAGE);
		}
	}
	if (!info) {
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") {
				throw new Error(UNSAFE_PATH_MESSAGE);
			}
		}
		info = await lstat(path).catch(() => undefined);
	}
	if (!info || info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error(UNSAFE_PATH_MESSAGE);
	}
	// shortcut: stdlib cannot set Windows ACLs, so this tightening is POSIX-only.
	if (tighten && process.platform !== "win32") {
		try {
			await chmod(path, 0o700);
		} catch {
			throw new Error(UNSAFE_PATH_MESSAGE);
		}
	}
}

// Exclusive lock: a sibling directory holding one unique owner file.
function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) !== "ESRCH";
	}
}

function holderPid(name: string): number | undefined {
	const match = /^(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(name);
	const pid = match ? Number(match[1]) : 0;
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid >= 2 ** 31) {
		return undefined;
	}
	return pid;
}

// Reclaim only a dead holder's single unique file, then remove the lock
// directory without recursion. Any ambiguity fails closed as "in use".
async function reclaimStale(lockDir: string): Promise<void> {
	const info = await lstat(lockDir).catch(() => undefined);
	if (!info) {
		throw new Error(PROFILE_IN_USE_MESSAGE);
	}
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error(UNSAFE_PATH_MESSAGE);
	}
	const names = await readdir(lockDir).catch(() => {
		throw new Error(PROFILE_IN_USE_MESSAGE);
	});
	const hasSingleHolder = names.length === 1;
	const pid = hasSingleHolder ? holderPid(names[0]) : undefined;
	const holderPath = hasSingleHolder ? join(lockDir, names[0]) : "";
	const holder = holderPath ? await lstat(holderPath).catch(() => undefined) : undefined;
	if (
		!holder ||
		pid === undefined ||
		pid === process.pid ||
		isProcessAlive(pid) ||
		holder.isSymbolicLink() ||
		!holder.isFile()
	) {
		throw new Error(PROFILE_IN_USE_MESSAGE);
	}
	await unlink(holderPath).catch(() => {
		throw new Error(PROFILE_IN_USE_MESSAGE);
	});
	await rmdir(lockDir).catch(() => {
		throw new Error(PROFILE_IN_USE_MESSAGE);
	});
}

async function acquireLock(profileDir: string, signal: AbortSignal): Promise<() => Promise<void>> {
	const lockDir = `${profileDir}.lock.d`;
	const mine = `${process.pid}-${randomUUID()}`;
	const myFile = join(lockDir, mine);
	for (let attempt = 0; attempt < 3; attempt++) {
		throwIfAborted(signal);
		try {
			await mkdir(lockDir, { mode: 0o700 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") {
				throw new Error(UNSAFE_PATH_MESSAGE);
			}
			await reclaimStale(lockDir);
			continue;
		}
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			handle = await open(myFile, "wx", 0o600);
			await handle.write(`${mine}\n`);
		} catch {
			await Promise.allSettled([
				handle?.close(),
				unlink(myFile),
				rmdir(lockDir),
			]);
			throw new Error(PROFILE_IN_USE_MESSAGE);
		}
		let released = false;
		return async () => {
			if (released) {
				return;
			}
			released = true;
			await handle.close().catch(() => undefined);
			// Only our own unique file is removed ...
			await unlink(myFile).catch(() => undefined);
			// ... and rmdir is non-recursive, so a peer's lock is never emptied.
			await rmdir(lockDir).catch(() => undefined);
		};
	}
	throw new Error(PROFILE_IN_USE_MESSAGE);
}

// Preferences: patch Default/Preferences atomically, keeping other keys.
async function patchPreferences(path: string): Promise<void> {
	let raw = "{}";
	const info = await lstat(path).catch((error) => {
		if (errorCode(error) !== "ENOENT") {
			throw new Error(BAD_PREFERENCES_MESSAGE);
		}
		return undefined;
	});
	if (info) {
		if (info.isSymbolicLink() || !info.isFile()) {
			throw new Error(BAD_PREFERENCES_MESSAGE);
		}
		raw = await readFile(path, "utf8").catch(() => {
			throw new Error(BAD_PREFERENCES_MESSAGE);
		});
	}
	let prefs: Record<string, unknown> | undefined;
	try {
		prefs = recordOf(JSON.parse(raw));
	} catch {
		throw new Error(BAD_PREFERENCES_MESSAGE);
	}
	if (!prefs) {
		throw new Error(BAD_PREFERENCES_MESSAGE);
	}
	const profile = prefs.profile === undefined ? {} : recordOf(prefs.profile);
	if (!profile) {
		throw new Error(BAD_PREFERENCES_MESSAGE);
	}
	profile.password_manager_enabled = false;
	// This key was misplaced here before; it belongs at the prefs root.
	delete profile.credentials_enable_service;
	prefs.credentials_enable_service = false;
	prefs.profile = profile;
	const tmp = `${path}.blink-${process.pid}-${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(prefs), {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		await rename(tmp, path);
	} catch {
		await unlink(tmp).catch(() => undefined);
		throw new Error(BAD_PREFERENCES_MESSAGE);
	}
}

// Browser-root check.
// A non-empty profile directory needs a Chromium marker, and is otherwise
// refused untouched so unrelated data is never seeded into or cleared.
async function assertBrowserRoot(profileDir: string): Promise<void> {
	const entries = await readdir(profileDir, { withFileTypes: true }).catch(() => {
		throw new Error(UNSAFE_PATH_MESSAGE);
	});
	if (entries.length === 0) {
		return;
	}
	const hasBrowserMarker = entries.some((entry) =>
		(entry.name === "Default" && entry.isDirectory()) ||
		(entry.name === "Local State" && entry.isFile())
	);
	if (!hasBrowserMarker) {
		throw new Error(NOT_BROWSER_PROFILE_MESSAGE);
	}
}

// Prepare for launch, holding the lock until the caller releases it.
export async function prepareProfile(
	directory: string,
	signal: AbortSignal,
): Promise<() => Promise<void>> {
	throwIfAborted(signal);
	const name = profileNameFor(directory);
	if (!name) {
		throw new Error(OUTSIDE_PROFILE_MESSAGE);
	}
	const profileDir = fixedProfileDirectory(name);
	// Create and verify the private .pi/blink/profiles/<name> chain.
	const chain = chainPaths(name);
	for (let index = 0; index < chain.length; index++) {
		await ensureRealDirectory(chain[index], index > 0);
	}
	// Take the lock before inspecting or seeding anything.
	const release = await acquireLock(profileDir, signal);
	try {
		throwIfAborted(signal);
		if (!(await assertSafeChain(name))) {
			throw new Error(UNSAFE_PATH_MESSAGE);
		}
		// Reject pre-existing non-browser data before seeding prefs,
		// so a later clear can never erase data that was already there.
		await assertBrowserRoot(profileDir);
		// Seed only Default/Preferences, not a profile-root Preferences.
		const defaultDir = join(profileDir, "Default");
		await ensureRealDirectory(defaultDir, true);
		throwIfAborted(signal);
		await patchPreferences(join(defaultDir, "Preferences"));
		throwIfAborted(signal);
		return release;
	} catch (error) {
		await release();
		throw error;
	}
}

// Clear only after a confirmed logout.
// Remove the verified fixed profile for that browser mode only; a missing profile is clear.
export async function clearProfile(directory: string, signal: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	const name = profileNameFor(directory);
	if (!name) {
		throw new Error(OUTSIDE_PROFILE_MESSAGE);
	}
	const profileDir = fixedProfileDirectory(name);
	if (!(await assertSafeChain(name))) {
		return;
	}
	const release = await acquireLock(profileDir, signal);
	try {
		throwIfAborted(signal);
		if (!(await assertSafeChain(name))) {
			return;
		}
		await assertBrowserRoot(profileDir);
		throwIfAborted(signal);
		await rm(profileDir, { recursive: true, force: false });
	} finally {
		await release();
	}
}
