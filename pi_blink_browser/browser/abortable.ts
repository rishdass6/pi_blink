/**
 * Purpose: Stop waiting on a pure Playwright read when its AbortSignal fires.
 * Role: ../auth/auth.ts, ../observation/observe.ts and ../execution/execute.ts wrap frame.evaluate
 * and locator.count probes here, because those calls take no signal of their own.
 * Flow: Race only the read against abort, discard its late result and remove the abort listener.
 * Mutating work (navigation, dispatch, launch, cleanup) never uses this helper.
 */

// Await one read-only probe, rejecting promptly on abort; its late settlement is discarded.
export async function abortable<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
	if (!signal) return read();
	if (signal.aborted) throw signal.reason;
	let onAbort: () => void = () => undefined;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	// Start the read only after the listener is in place, and swallow its late settlement.
	const reading = Promise.resolve().then(read);
	reading.catch(() => undefined);
	try {
		return await Promise.race([reading, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
