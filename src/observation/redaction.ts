/** Count masking markers in the returned content, not the original inventory. */
export function countRedacted(text: string): number {
	return text.split("[redacted]").length - 1;
}

export function withheld(reason: string) {
	return { error: `Page withheld: ${reason}.` };
}

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Match short tokens only at boundaries so a protected "85" doesn't hide "185".
export function maskPatterns(values: string[], flags: "g" | "gi") {
	const distinctive: string[] = [];
	const tokens: string[] = [];
	for (const value of values) {
		if (/^(?:[A-Za-z]{1,7}|[0-9]{1,3})$/.test(value)) {
			tokens.push("(?<![A-Za-z0-9])" + escapeRegExp(value) + "(?![A-Za-z0-9])");
		} else {
			distinctive.push(value);
		}
	}
	return { distinctive, tokenPattern: tokens.length ? new RegExp(tokens.join("|"), flags) : undefined };
}

export function observationMask(values: string[], flags: "g" | "gi") {
	const { distinctive, tokenPattern } = maskPatterns(values, flags);
	const patterns = distinctive.map(value => new RegExp(escapeRegExp(value), "gi"));
	return (text: string): string => {
		for (const pattern of patterns) text = text.replace(pattern, "[redacted]");
		return tokenPattern ? text.replace(tokenPattern, "[redacted]") : text;
	};
}
