/**
 * Purpose: Show the cost and observed outcomes of the current or last Blink run.
 * Role: The extension entry point registers passive listeners for /blink metrics.
 * Flow: Start a clock, count responses and browser work, then retain only numeric summaries.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const tools = new Set(["blink_ping", "blink_open", "blink_tabs", "blink_observe", "blink_act", "blink_extract", "blink_fetch", "blink_batch", "blink_sites", "blink_capture", "blink_vision"]);

// Each assistant turn can request multiple tools. Batch steps count as operations, not tool calls.
function startRun() {
	return {
		start: performance.now(), end: 0, turns: 0, responses: 0,
		input: 0, output: 0, responseMs: 0, calls: 0, nested: 0,
		byTool: new Map<string, number>(), pending: new Set<string>(), busySince: 0, busyMs: 0,
		verified: 0, unverified: 0, failed: 0, denied: 0, blocked: 0, skipped: 0,
		batches: 0, retries: 0, cancelled: false, issues: new Map<string, number>(),
	};
}
type Run = ReturnType<typeof startRun>;

// Missing usage on even one response makes its total unknown, not a misleading partial sum.
function add(total: number, value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? total + value : NaN;
}

// Only fixed categories survive classification, never site names, errors or page data.
function diagnose(run: Run, error: unknown, availability: unknown) {
	const message = typeof error === "string" ? error : "";
	let category: string;
	if (/sign-in|login|dashboard not reached/i.test(message)) category = "access";
	else if (/withheld|sensitive/i.test(message)) category = "privacy";
	else if (/missing or changed|page changed|stale/i.test(message)) category = "stale";
	else if (/not found|could not verify|timed out/i.test(message)) category = "readiness";
	else if (availability === "partial") category = "truncated";
	else if (availability === "empty" || availability === "no-match") category = "empty/filtered";
	else return;
	run.issues.set(category, (run.issues.get(category) ?? 0) + 1);
}

// Parse the registered tools' public results only long enough to classify them. Never store page content.
function countResult(run: Run, name: string, result: unknown, isError: boolean) {
	const reply = result as { content?: { text?: string }[]; details?: { retries?: number } } | undefined;
	if (name === "blink_batch") {
		run.batches++;
		run.retries = add(run.retries, reply?.details?.retries);
	}
	if (name === "blink_ping" && !isError) {
		run.unverified++;
		return;
	}
	try {
		const data = JSON.parse(reply?.content?.[0]?.text ?? "");
		diagnose(run, data.error, data.data?.availability);
		if (isError || data.error) {
			if (/approval denied|did not approve/i.test(data.error)) run.denied++;
			else run.failed++;
		} else if (name === "blink_batch" && Array.isArray(data.steps)) {
			if (data.outcome === "cancelled") run.cancelled = true;
			for (const step of data.steps) {
				// Compact extract steps flatten availability onto the step instead of under data.
				diagnose(run, step.cause, step.data?.availability ?? step.availability);
				if (step.status === "skipped") run.skipped++;
				else if (step.status === "approval-required") run.blocked++;
				else if (step.status !== "ok") run.failed++;
				else if (step.outcome === "verified") run.verified++;
				else run.unverified++;
			}
		} else if (data.outcome === "verified") run.verified++;
		else run.unverified++;
	} catch {
		if (isError) run.failed++;
		else run.unverified++;
	}
}

function outcome(run: Run) {
	if (run.cancelled) return "cancelled";
	if (run.pending.size) return "running";
	if (run.failed || run.denied || run.blocked || run.skipped) {
		if (run.verified || run.unverified) return "partial";
		if (run.failed) return "failed";
		return run.blocked ? "approval required" : "denied";
	}
	return run.verified && !run.unverified ? "verified" : "unverified";
}

// Pi reports response duration, not isolated model compute time. Keep the two distinct.
function report(run: Run) {
	const end = run.end || performance.now();
	const busy = run.busyMs + (run.pending.size ? end - run.busySince : 0);
	const usage = (value: number) => run.responses && Number.isFinite(value) ? Math.round(value) : "unknown";
	const counts = [...run.byTool].map(([name, calls]) => `${name}: ${calls}`);
	return [
		`${run.end ? "Last" : "Current"} Blink run — ${outcome(run)} (operations only)`,
		`Wall: ${Math.round(end - run.start)} ms | Blink tools: ${Math.round(busy)} ms (includes approval waits)`,
		`Model turns: ${run.turns} | Blink calls: ${run.calls} (${run.nested} nested)`,
		counts.join(", "),
		`Operations: verified=${run.verified} unverified=${run.unverified} failed=${run.failed} denied=${run.denied}`,
		`Batch: approval-required=${run.blocked} skipped=${run.skipped} retries=${run.batches && Number.isFinite(run.retries) ? run.retries : "unknown"}`,
		`Tokens: input=${usage(run.input)} output=${usage(run.output)}`,
		`Model response time (ms): ${usage(run.responseMs)} | Inference only: unknown`,
	].join("\n");
}

export function registerMetrics(pi: ExtensionAPI) {
	let current: Run | undefined;
	let last: Run | undefined;
	function clear() {
		current = undefined;
		last = undefined;
	}
	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);

	// A retry can restart the agent before it settles. Keep all segments in one run.
	pi.on("agent_start", () => { current ??= startRun(); });
	pi.on("turn_start", () => { if (current) current.turns++; });
	pi.on("message_end", ({ message }) => {
		if (!current || message.role !== "assistant") return;
		current.responses++;
		current.input = add(current.input, message.usage?.input);
		current.output = add(current.output, message.usage?.output);
		current.responseMs = add(current.responseMs, message.durationMs);
	});

	// Start the timer on the first overlapping call and stop it only when the last finishes.
	pi.on("tool_execution_start", ({ toolName, toolCallId, parentToolCallId }) => {
		if (!current || !tools.has(toolName) || current.pending.has(toolCallId)) return;
		if (!current.pending.size) current.busySince = performance.now();
		current.pending.add(toolCallId);
		current.calls++;
		if (parentToolCallId) current.nested++;
		current.byTool.set(toolName, (current.byTool.get(toolName) ?? 0) + 1);
	});
	pi.on("tool_execution_end", ({ toolCallId, toolName, result, isError }) => {
		if (!current || !current.pending.delete(toolCallId)) return;
		if (!current.pending.size) current.busyMs += performance.now() - current.busySince;
		countResult(current, toolName, result, isError);
	});
	pi.on("agent_settled", ({ aborted }) => {
		if (current?.calls) {
			current.end = performance.now();
			if (current.pending.size) current.busyMs += current.end - current.busySince;
			current.cancelled ||= aborted || current.pending.size > 0;
			current.pending.clear();
			last = current;
		}
		current = undefined;
	});

	// Unrelated prompts never displace the most recent Blink report.
	return (view: "metrics" | "diagnostics") => {
		const run = current?.calls ? current : last;
		if (!run) return "No Blink run recorded this session.";
		if (view === "metrics") return report(run);
		const issues = [...run.issues].map(([name, count]) => `${name}=${count}`);
		return [
			`${run.end ? "Last" : "Current"} run: ${outcome(run)} | calls=${run.calls} failed=${run.failed} denied=${run.denied} skipped=${run.skipped}`,
			`Signals: ${issues.join(", ") || "none detected"}`,
			"Access: check sign-in. Privacy: use a safe view. Stale: observe again. Readiness: wait for content. Empty/truncated: check scope.",
		].join("\n");
	};
}
