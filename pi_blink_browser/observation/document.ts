/**
 * Purpose: Read visible main-document text, tables, links, or list items for one extract mode into bounded raw shapes.
 * None skips echo inventory; balanced preserves numeric displays without exempting sensitive fields.
 * Role: pi_blink_browser/observation/extract.ts calls this fixed function through Playwright evaluate and handles URL
 * sanitizing, formatting, and output fitting on the Node side.
 * Flow: Inventory protected values for redaction, resolve any section scope from visible headings, then
 * collect only the requested mode and return the raw result. An optional named region (or "main")
 * narrows the scope element first; heading/aria-label matching stays literal and values are still
 * inventoried document-wide. Protection is source-aware: only sensitive fields, fields whose value
 * differs from their default (actually entered/edited), unnamed hidden text values, and
 * editor/composite contents are inventoried for echo-masking, and the inventory caps count only
 * those protected values. Untouched defaults and ordinary hidden numeric/date metadata are never
 * inventoried (hidden markup and field contents are already excluded from the read directly), so repeated page numbers that happen to equal a default survive
 * and irrelevant controls cannot withhold a whole table. Protected values beyond the mask-pattern
 * caps are drop-checked instead: an item, row or link echoing one is omitted with a value-free
 * reason in `omissions`, and only an inventory that cannot complete withholds the read. Short single-token values mask on token
 * boundaries only, so a typed "grad" cannot mangle "Upgraded", while distinctive values mask as
 * substrings everywhere.
 * This file also exports the wait probe and the cross-frame value inventory; both are fixed,
 * self-contained page functions like the reader. Open shadow trees are read in composed-tree
 * order throughout (a host's shadow replaces its light children; a slot shows its assigned
 * nodes, or its fallback when none are assigned), and value inventories additionally scan
 * every open tree so a typed shadow value echoing elsewhere is still masked. Closed shadow
 * roots expose nothing and are never read. Nothing here mutates the page.
 */

// Raw shapes returned by the fixed in-page reader. Nothing here reaches the model before Node-side masking.
export type RawItem =
	| { kind: "heading"; level: number; text: string }
	| { kind: "text"; text: string }
	| { kind: "table"; table: import("../types.js").ExtractTable }
	| { kind: "item"; offset: number; fields: Partial<Record<import("../types.js").ExtractField, string | null>> };
export type RawExtract = {
	found: boolean;
	regionFound: boolean;
	withheld: boolean;
	truncated: boolean;
	values: string[];
	items: RawItem[];
	nextOffset?: number;
	links: { label: string; href: string }[];
	// Concise value-free reasons part of the read was omitted or only partly masked.
	omissions: string[];
	// True when the requested scope held at least one readable item, table or link before
	// the query filter ran, so an empty result can be told apart: no-match (the scope had
	// content the query missed) versus empty (nothing readable was in scope at all).
	scoped: boolean;
};
// Playwright serializes each inventory separately; share the same numeric format rule as data.
// Only non-sensitive hidden metadata and display widgets can take this exception.
export const displayNumber = /^[+-]?(?:[$€£¥]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*%|\s*\/\s*\d+(?:\.\d+)?)?$/;

export type ExtractDocumentArg = {
	unmasked?: boolean;
	displayNumber?: RegExp;
	maxChars?: number;
	mode: "text" | "tables" | "links" | "items";
	section?: string;
	query?: string;
	region?: string;
	fields?: import("../types.js").ExtractField[];
	offset?: number;
};

// Fixed main-document reader. Playwright serializes this function alone, so every helper and bound stays inside
// and it depends only on page globals. The Node side passes the mode in and never supplies code or selectors.
export function extractMainDocument(arg: ExtractDocumentArg): RawExtract {
	const MAX_VISITED = 120_000;
	// Give extraction headroom for filtering and serialization. Observe fallback keeps its old bounds.
	const MAX_RAW = arg.maxChars ? Math.max(16_000, arg.maxChars * 2) : 16_000;
	const MAX_ITEM = arg.maxChars ?? 4_000;
	const MAX_VALUE = 8_000;
	const MAX_VALUE_TOTAL = 16_000;
	const GATHER_MAX = MAX_ITEM + MAX_VALUE;
	const MAX_PATTERN = 32_768;
	const MAX_FIELDS = 512;
	// Protected values beyond the mask-pattern caps are kept only as drop checks:
	// an item containing one is omitted instead of printed. Past these bounds the
	// read fails closed (withheld with a reason) rather than guessing.
	const MAX_OVERFLOW_VALUES = 2_048;
	const MAX_OVERFLOW_TOTAL = 128_000;
	const MAX_TABLE_ROWS = 500;
	const MAX_TABLE_COLS = 64;
	const MAX_TABLE_CELLS = 8_000;
	const section = arg.section ? arg.section.replace(/\s+/g, " ").trim().toLowerCase() : "";
	const query = arg.query ? arg.query.replace(/\s+/g, " ").trim().toLowerCase() : "";
	const norm = (text: string): string => text.replace(/\s+/g, " ").trim();
	const root = document.body;
	if (!root) return { found: false, regionFound: false, withheld: false, truncated: false, values: [], items: [], links: [], omissions: [], scoped: false };

	const values: string[] = [];
	const overflowValues: string[] = [];
	let overflowTotal = 0;
	const omissions: string[] = [];
	function omit(reason: string): void {
		if (!omissions.includes(reason)) omissions.push(reason);
		truncated = true;
	}
	// Keep one more unmaskable protected value as a drop check. False means even the
	// drop-check bounds are exceeded, so the caller must withhold the read.
	function addOverflow(value: string): boolean {
		if (value.length < 3 || overflowValues.includes(value)) return true;
		if (overflowValues.length >= MAX_OVERFLOW_VALUES || overflowTotal + value.length > MAX_OVERFLOW_TOTAL) {
			omit("protected field inventory exceeded its limit; matching items were omitted");
			return false;
		}
		overflowTotal += value.length;
		overflowValues.push(value);
		return true;
	}
	const items: RawItem[] = [];
	let nextOffset: number | undefined;
	const links: { label: string; href: string }[] = [];
	let visited = 0;
	let rawChars = 0;
	let truncated = false;
	let stopped = false;
	let matched: Element | undefined;
	let boundary: Element | undefined;
	// Scope element for this read: the body by default, the <main> for region "main", or the
	// resolved named region. Assigned after value inventory (which always scans the whole
	// document) and before any collecting; an explicit scope is exempt from its own pruning.
	let scopeEl: Element = root;
	let explicitScope = false;
	let regionFound = true;
	let sawScoped = false;

	function visitNode(): boolean {
		visited++;
		if (visited > MAX_VISITED) { stopped = true; truncated = true; }
		return stopped;
	}
	function capped(): boolean {
		if (!stopped && (visited > MAX_VISITED || rawChars >= MAX_RAW)) { stopped = true; truncated = true; }
		return stopped;
	}

	const pruneTags = new Set([
		"SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH",
		"TEXTAREA", "SELECT", "BUTTON", "INPUT", "INS", "NAV",
	]);
	const chromeRoles = new Set(["navigation", "banner", "contentinfo", "search", "complementary"]);
	const fieldRoles = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider", "listbox"]);
	const pruneRoles = new Set([...chromeRoles, ...fieldRoles]);
	const adTokens = new Set([
		"ad", "ads", "advert", "advertisement", "advertisements", "advertising",
		"sponsored", "sponsor", "promo", "promotion", "promotions", "promotional", "cookie", "consent",
	]);
	const blockTags = new Set([
		"ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIALOG", "DIV", "DL", "DT",
		"FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
		"HEADER", "HGROUP", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL",
		"SUMMARY",
	]);
	const styleCache = new WeakMap<Element, CSSStyleDeclaration>();
	function styleOf(el: Element): CSSStyleDeclaration {
		let style = styleCache.get(el);
		if (!style) { style = getComputedStyle(el); styleCache.set(el, style); }
		return style;
	}
	function roleOf(el: Element): string {
		return (el.getAttribute("role") ?? "").toLowerCase();
	}
	// Composed traversal of open shadow trees: a host's shadow replaces its light children, a slot
	// expands to its assigned nodes (its fallback only when nothing is assigned), so slotted
	// content appears once, at the slot. Closed roots expose no shadowRoot and are simply not read.
	function composedChildNodes(node: Node): Node[] {
		if (node.nodeType === 1) {
			const el = node as Element;
			if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
			if (el.tagName.toUpperCase() === "SLOT" && typeof (el as HTMLSlotElement).assignedNodes === "function") {
				const assigned = (el as HTMLSlotElement).assignedNodes();
				if (assigned.length) return assigned;
			}
		}
		return Array.from(node.childNodes);
	}
	function composedParentNode(node: Node): Node | null {
		const assigned = (node as Node & { assignedSlot?: Element | null }).assignedSlot;
		if (assigned) return assigned;
		const parent = node.parentNode;
		if (!parent) return null;
		if (parent.nodeType === 11) return (parent as ShadowRoot).host ?? null;
		return parent;
	}
	function composedParentElement(el: Element): Element | null {
		const parent = composedParentNode(el);
		return parent && parent.nodeType === 1 ? parent as Element : null;
	}
	function composedClosest(el: Element | null, selector: string): Element | null {
		let node = el;
		while (node) {
			if (node.matches(selector)) return node;
			node = composedParentElement(node);
		}
		return null;
	}
	function composedContains(ancestor: Node, node: Node): boolean {
		let current: Node | null = node;
		while (current) {
			if (current === ancestor) return true;
			current = composedParentNode(current);
		}
		return false;
	}
	// Descendant elements matching a selector, in composed order; one bounded traversal.
	function composedQueryAll(rootNode: Node, selector: string, limit = Number.POSITIVE_INFINITY): Element[] {
		const out: Element[] = [];
		const stack: Node[] = [];
		const rootKids = composedChildNodes(rootNode);
		for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push(kid); }
		while (stack.length && out.length < limit) {
			const node = stack.pop();
			if (!node || node.nodeType !== 1) continue;
			const el = node as Element;
			if (el.matches(selector)) out.push(el);
			if (out.length >= limit) break;
			const kids = composedChildNodes(el);
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return out;
	}
	// Text under a node in the composed tree, unpruned (the shadow-aware textContent), bounded:
	// a labelledby target is a label, so the scan stops at 20,000 nodes / 16,000 chars.
	function composedTextContent(node: Node): string {
		let out = "";
		let scanned = 0;
		const stack: Node[] = [];
		const rootKids = composedChildNodes(node);
		for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push(kid); }
		while (stack.length && scanned < 20_000 && out.length < 16_000) {
			scanned++;
			const current = stack.pop();
			if (!current) continue;
			if (current.nodeType === 3) { out += (current.textContent ?? "").slice(0, 16_000 - out.length); continue; }
			if (current.nodeType !== 1) continue;
			const kids = composedChildNodes(current);
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return out;
	}
	// aria-labelledby resolves only inside the candidate's own tree (its document or shadow root).
	function labelledByText(candidate: Element): string {
		const ids = (candidate.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
		const rootNode = candidate.getRootNode() as Node & { getElementById?: (id: string) => Element | null };
		return ids.map(id => {
			const target = rootNode.getElementById?.(id);
			return target ? composedTextContent(target) : "";
		}).join(" ");
	}
	// Shadow-including order for section bounds: compare composed ancestor paths level by level.
	function composedPathOf(node: Node): Node[] {
		const path: Node[] = [];
		let current: Node | null = node;
		while (current) { path.push(current); current = composedParentNode(current); }
		return path.reverse();
	}
	function composedCompare(a: Node, b: Node): number {
		if (a === b) return 0;
		const downA = composedPathOf(a);
		const downB = composedPathOf(b);
		let i = 0;
		while (i < downA.length && i < downB.length && downA[i] === downB[i]) i++;
		if (i === downA.length) return -1;
		if (i === downB.length) return 1;
		if (i === 0) return 0;
		const parent = downA[i - 1];
		const childA = downA[i];
		const childB = downB[i];
		if (!parent || !childA || !childB) return 0;
		const kids = composedChildNodes(parent);
		const indexA = kids.indexOf(childA);
		const indexB = kids.indexOf(childB);
		if (indexA < 0 || indexB < 0) return indexA === indexB ? 0 : indexA < 0 ? -1 : 1;
		return indexA < indexB ? -1 : indexA > indexB ? 1 : 0;
	}
	// Inventory scan, unlike the composed reads: every element in the document and each open
	// shadow tree, host light children included, each once, rendered or not. Overflow fails closed.
	function inventoryElements(): { elements: Element[]; overflow: boolean } {
		const elements: Element[] = [];
		const seen = new Set<Element>();
		const stack: Node[] = [document];
		let scanned = 0;
		while (stack.length) {
			const node = stack.pop();
			if (!node) continue;
			if (++scanned > 1_000_000) return { elements, overflow: true };
			if (node.nodeType === 1) {
				const el = node as Element;
				if (seen.has(el)) continue;
				seen.add(el);
				elements.push(el);
			}
			const kids = Array.from(node.childNodes);
			if (node.nodeType === 1) {
				const shadow = (node as Element).shadowRoot;
				if (shadow) kids.push(...Array.from(shadow.childNodes));
			}
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return { elements, overflow: false };
	}
	function isFieldLike(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
			|| fieldRoles.has(roleOf(el)) || (el as HTMLElement).isContentEditable;
	}
	function isPrunedSelf(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		if (pruneTags.has(tag)) return true;
		if (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/1999/xhtml") return true;
		// Header/footer/aside are chrome only at page scope; inside an article/section/main they can hold real content.
		if ((tag === "HEADER" || tag === "FOOTER") && !composedClosest(el, "article, section, main")) return true;
		if (tag === "ASIDE" && !composedClosest(el, "article")) return true;
		if (pruneRoles.has(roleOf(el))) return true;
		if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) return true;
		const html = el as HTMLElement;
		if (html.inert || html.isContentEditable) return true;
		if (el.hasAttribute("data-ad") || el.hasAttribute("data-ad-client") || el.hasAttribute("data-ad-slot")
			|| el.hasAttribute("data-adsbygoogle") || el.hasAttribute("data-sponsored")) return true;
		const haystack = [
			el.id,
			typeof el.className === "string" ? el.className : "",
			el.getAttribute("aria-label") ?? "",
			el.getAttribute("data-testid") ?? "",
		].join(" ").toLowerCase();
		if (haystack.split(/[^a-z0-9]+/).some(token => adTokens.has(token))) return true;
		const style = styleOf(el);
		if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return true;
		if (style.clipPath.includes("inset(50%")) return true;
		if (style.display === "contents") return false;
		const rects = el.getClientRects();
		if (!rects.length) return true;
		const rect = rects[0];
		if ((style.position === "absolute" || style.position === "fixed") && rect.width <= 1 && rect.height <= 1) return true;
		return false;
	}
	// Targeted scans start mid-tree, so an ancestor can still be hidden or chrome.
	function hasPrunedAncestor(el: Element): boolean {
		let node: Element | null = el;
		while (node) {
			// An explicitly named scope is read even when page-scope rules would prune it
			// (an aside preview pane); its descendants keep the normal pruning rules.
			if (node === scopeEl) return explicitScope ? false : isPrunedSelf(node);
			if (isPrunedSelf(node)) return true;
			if (node === root) break;
			node = composedParentElement(node);
		}
		return false;
	}
	function isBlockEl(el: Element): boolean {
		if (blockTags.has(el.tagName.toUpperCase())) return true;
		const display = styleOf(el).display;
		return display === "block" || display === "list-item" || display === "flow-root"
			|| display === "flex" || display === "grid" || display.startsWith("table");
	}

	// Bounded subtree text. Block boundaries (by tag or CSS display) become spaces; BR becomes a space.
	function boundedText(el: Element, excludeBlocks: boolean, limit: number, inventory = false): { text: string; overflow: boolean } {
		type Frame = { node: Node; asRoot?: boolean; exitSpace?: boolean };
		let out = "";
		let overflow = false;
		const stack: Frame[] = [{ node: el, asRoot: true }];
		while (stack.length && !overflow && !stopped) {
			const frame = stack.pop();
			if (!frame) break;
			if (frame.exitSpace) { out += " "; continue; }
			if (visitNode()) break;
			const node = frame.node;
			if (node.nodeType === 3) {
				const text = node.textContent ?? "";
				const room = limit - out.length;
				if (room > 0) out += text.slice(0, room);
				if (text.length > room) { overflow = true; truncated = true; }
				continue;
			}
			if (node.nodeType !== 1) continue;
			const child = node as Element;
			let blockSpace = false;
			if (!frame.asRoot) {
				if (excludeBlocks && isBlockEl(child)) continue;
				if (isPrunedSelf(child) && !(inventory && isFieldLike(child))) continue;
				if (child.tagName.toUpperCase() === "BR") { out += " "; continue; }
				blockSpace = !excludeBlocks && isBlockEl(child);
				if (blockSpace) out += " ";
			}
			if (blockSpace) stack.push({ node, exitSpace: true });
			const children = composedChildNodes(node);
			for (let i = children.length - 1; i >= 0; i--) {
				const grandchild = children[i];
				if (grandchild) stack.push({ node: grandchild });
			}
		}
		return { text: out, overflow };
	}

	// Source-aware protection: a native field's value is inventoried only when the field is
	// sensitive (password type, credential autocomplete, or a sensitive token in its
	// name/id/aria-label/attribute context), actually edited (value differs from
	// defaultValue; a select's selection differs from its defaultSelected options), or an
	// unnamed hidden text value. Untouched defaults and ordinary hidden numeric/date metadata
	// are not inventoried: field contents are pruned directly from every read, so only echoes
	// of protected values need masking, and repeated visible numbers equal to an unrelated
	// default are not hidden. Editors/composites below have no default baseline and are always
	// inventoried. Overflow of the protected set is drop-checked instead of pattern-masked;
	// an inventory that cannot be completed at all still withholds the page.
	const sensitiveTokens = new Set([
		"apikey", "auth", "authentication", "card", "cc", "credential", "credentials", "csrf", "cvc", "cvv",
		"bearer", "cookie", "cookies", "jwt", "mfa", "passcode", "totp", "authorization",
		"hash", "hmac", "key", "nonce", "otp", "passwd", "password", "pin", "private", "pwd", "salt",
		"secret", "secrets", "session", "signature", "ssn", "token", "tokens", "xsrf",
	]);
	function isSensitiveField(el: Element): boolean {
		if (el.tagName.toUpperCase() === "INPUT" && ((el as HTMLInputElement).type || "text").toLowerCase() === "password") return true;
		const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
		if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/.test(autocomplete)) return true;
		const context = [el.getAttribute("name") ?? "", el.id, el.getAttribute("aria-label") ?? "", autocomplete, ...el.getAttributeNames()]
			.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
		return context.split(/[^a-z0-9]+/).some(token => sensitiveTokens.has(token));
	}
	function isEditedField(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		if (tag === "INPUT" || tag === "TEXTAREA") {
			return (el as HTMLInputElement).value !== (el as HTMLInputElement).defaultValue;
		}
		if (tag === "SELECT") {
			return Array.from((el as HTMLSelectElement).options).some(option => option.selected !== option.defaultSelected);
		}
		return false;
	}
	function isHiddenTextField(el: Element): boolean {
		if (el.tagName.toUpperCase() !== "INPUT" || ((el as HTMLInputElement).type || "").toLowerCase() !== "hidden") return false;
		const value = ((el as HTMLInputElement).value ?? "").trim();
		return value.length >= 3
			&& !/^[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
			&& !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value);
	}
	function isProtectedField(el: Element): boolean {
		if (isSensitiveField(el)) return true;
		const field = el as HTMLInputElement;
		if (arg.displayNumber && field.type === "hidden" && /^(?:true|false|yes|no|asc|desc|[a-z]{2}-[a-z]{2})$/i.test(field.value)) return false;
		if ((field.type === "hidden" || field.readOnly || field.disabled) && arg.displayNumber?.test(field.value?.trim())) return false;
		return isEditedField(el) || isHiddenTextField(el);
	}

	// A disguised input/textarea (misleading role) hides its value from the accessibility
	// tree, so unlike an ordinary untouched default its value is always inventoried:
	// an echo of it in visible text must not leak just because it was never edited.
	function isDisguisedField(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
		const role = (el.getAttribute("role") ?? "").trim().toLowerCase();
		if (!role || ["textbox", "searchbox", "spinbutton", "combobox", "slider"].includes(role)) return false;
		if (tag === "INPUT") {
			const type = ((el as HTMLInputElement).type || "text").toLowerCase();
			if (["checkbox", "radio", "button", "submit", "hidden"].includes(type)) return false;
		}
		return true;
	}
	// Inventory protected values so repeats can be masked. Only sensitive/edited native
	// fields count toward the caps; untouched defaults never withhold the read. Overflow
	// within the protected set becomes drop-checked values (see addOverflow): items
	// echoing one are omitted, and only an incomplete inventory withholds the page.
	const skippedInputTypes = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color"]);
	const compositeSelector = '[contenteditable]:not([contenteditable="false" i]),[role="textbox" i],'
		+ '[role="searchbox" i],[role="spinbutton" i],[role="combobox" i],[role="slider" i],[role="listbox" i]';
	function collectValues(): boolean {
		if (arg.unmasked) return true;
		// Fields are inventoried across every open tree, so a value typed into a shadow
		// input and echoed in light text (or the reverse) is still masked.
		const scan = inventoryElements();
		if (scan.overflow) { omit("field inventory exceeded its scan limit"); return false; }
		const scannedFields = scan.elements.filter(el => el.tagName.toUpperCase() === "INPUT" || el.tagName.toUpperCase() === "TEXTAREA" || el.tagName.toUpperCase() === "SELECT");
		const fields = scannedFields.filter(el => (isProtectedField(el) || isDisguisedField(el))
			&& !(el.tagName.toUpperCase() === "INPUT" && skippedInputTypes.has(((el as HTMLInputElement).type || "text").toLowerCase())));
		if (fields.length > MAX_FIELDS) omit("protected fields beyond the masking limit are drop-checked, not pattern-masked");
		let total = 0;
		const addValue = (raw: string): boolean => {
			if (raw.length > 100_000) {
				omit("an oversized protected value was inventoried by line only");
				for (const line of raw.split(/\r\n|\n|\r/)) {
					const chunk = norm(line);
					if (chunk.length < 3) continue;
					if (chunk.length > MAX_VALUE) { if (!addOverflow(chunk)) return false; continue; }
					if (chunk !== norm(raw) && !addValue(line)) return false;
				}
				return true;
			}
			const value = norm(raw);
			if (value.length < 3 || values.includes(value)) return true;
			if (value.length > MAX_VALUE || total + value.length > MAX_VALUE_TOTAL || values.length >= MAX_FIELDS) {
				// Beyond the pattern caps this value is never printed from a field and any
				// collected item echoing it is dropped below, so the read can continue.
				if (!addOverflow(value)) return false;
				if (value.length > MAX_VALUE) {
					for (const line of value.split(/\r\n|\n|\r/)) {
						if (line && line !== value && !addValue(line)) return false;
					}
				}
				return true;
			}
			total += value.length;
			values.push(value);
			return true;
		};
		for (const field of fields) {
			if (field.tagName.toUpperCase() === "INPUT") {
				const type = ((field as HTMLInputElement).type || "text").toLowerCase();
				if (skippedInputTypes.has(type)) continue;
			}
			const fieldValue = (field as HTMLInputElement).value ?? "";
			if (!addValue(fieldValue)) return false;
			// A textarea's lines are each entered chunks too: a page echoing only the
			// first line of a multiline value must be masked, not just the whole value.
			if (field.tagName.toUpperCase() === "TEXTAREA") {
				for (const line of fieldValue.split(/\r\n|\n|\r/)) {
					if (!addValue(line)) return false;
				}
			}
		}
		for (const el of scan.elements.filter(candidate => candidate.matches(compositeSelector))) {
			const tag = el.tagName.toUpperCase();
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") continue;
			if (composedClosest(composedParentElement(el), compositeSelector)) continue;
			const got = boundedText(el, false, MAX_VALUE, true);
			if (stopped) { omit("field inventory was incomplete"); return false; }
			if (got.overflow) omit("a long editor value was masked only in part; matching items were omitted");
			if (!got.overflow && arg.displayNumber && !isSensitiveField(el) && !(el as HTMLElement).isContentEditable
				&& el.matches('[role=spinbutton],[role=slider],[aria-readonly=true]')
				&& [got.text, el.getAttribute("aria-valuetext")].every(v => !v || arg.displayNumber?.test(v.trim()))) continue;
			if (!addValue(got.text)) return false;
			// Editor chunks (per-paragraph text nodes) are masked as well as the joined
			// value, so an echo of a single paragraph cannot leak; overflow withholds.
			if ((el as HTMLElement).isContentEditable) {
				// Composed text nodes (shadow descendants and assigned nodes included), in order.
				const textStack: Node[] = [];
				const rootKids = composedChildNodes(el);
				for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) textStack.push(kid); }
				while (textStack.length) {
					const textNode = textStack.pop();
					if (!textNode) continue;
					if (textNode.nodeType === 3) {
						if (!addValue(textNode.textContent ?? "")) return false;
						continue;
					}
					if (textNode.nodeType !== 1) continue;
					const kids = composedChildNodes(textNode);
					for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) textStack.push(kid); }
				}
			}
			const ariaValue = el.getAttribute("aria-valuetext");
			if (ariaValue && !addValue(ariaValue)) return false;
		}
		return true;
	}
	if (!collectValues()) return { found: true, regionFound: true, withheld: true, truncated, values: [], items: [], links: [], omissions, scoped: false };

	const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// Distinctive values (long, multiword or carrying punctuation) mask as substrings,
	// including URL-encoded forms. Short single-token values mask only as whole tokens:
	// a typed "grad" must not mangle "Upgraded", and a numeric token only hides exact
	// token echoes. Untouched defaults and ordinary hidden metadata never reach this pool
	// (see the inventory above); every protected value follows this shape rule, never a
	// field-kind exemption.
	const distinctive = values.filter(value => !/^(?:[A-Za-z]{1,7}|[0-9]{1,3})$/.test(value));
	const shortTokens = values.filter(value => /^(?:[A-Za-z]{1,7}|[0-9]{1,3})$/.test(value));
	// Fill the pattern to its cap in length order; values that do not fit become
	// drop-checked overflow values instead of withholding the whole read.
	let patternSource = "";
	for (const value of [...new Set(distinctive)].sort((a, b) => b.length - a.length)) {
		const encoded = encodeURIComponent(value);
		const piece = [...new Set(encoded === value ? [value] : [value, encoded])].map(escapeRegExp).join("|");
		if (patternSource.length + piece.length + (patternSource ? 1 : 0) <= MAX_PATTERN) {
			patternSource += (patternSource ? "|" : "") + piece;
		} else if (!addOverflow(value)) {
			return { found: true, regionFound: true, withheld: true, truncated, values: [], items: [], links: [], omissions, scoped: false };
		}
	}
	let tokenSource = "";
	for (const value of [...new Set(shortTokens)]) {
		const piece = `(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`;
		if (tokenSource.length + piece.length + (tokenSource ? 1 : 0) <= MAX_PATTERN) {
			tokenSource += (tokenSource ? "|" : "") + piece;
		} else if (!addOverflow(value)) {
			return { found: true, regionFound: true, withheld: true, truncated, values: [], items: [], links: [], omissions, scoped: false };
		}
	}
	const redactPattern = patternSource ? new RegExp(patternSource, "gi") : null;
	const tokenPattern = tokenSource ? new RegExp(tokenSource, "gi") : null;
	const redact = (text: string): string => {
		let out = redactPattern ? text.replace(redactPattern, "[redacted]") : text;
		if (tokenPattern) out = out.replace(tokenPattern, "[redacted]");
		return out;
	};
	// Drop items echoing a protected value that did not fit the mask pattern (see
	// addOverflow): such a value is detectable but never printable, so the affected
	// item, table row or link is omitted and the reason recorded, never the value.
	const overflowDropReason = "items containing unmasked protected values were omitted";
	const overflowTokenSource = overflowValues.filter(value => /^(?:[A-Za-z]{1,7}|[0-9]{1,3})$/.test(value))
		.map(value => `(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`).join("|");
	const overflowTokenPattern = overflowTokenSource ? new RegExp(overflowTokenSource, "i") : null;
	const overflowForms = overflowValues.filter(value => !/^(?:[A-Za-z]{1,7}|[0-9]{1,3})$/.test(value))
		.flatMap(value => [value, encodeURIComponent(value)]).map(value => value.toLowerCase());
	function echoesOverflow(text: string): boolean {
		if (!overflowValues.length) return false;
		if (overflowTokenPattern?.test(text)) return true;
		const lower = text.toLowerCase();
		return overflowForms.some(form => lower.includes(form));
	}
	function dropOverflowItems(): void {
		if (!overflowValues.length) return;
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i];
			if (!item) continue;
			if (item.kind === "table") {
				const { caption, headings, rows } = item.table;
				if (echoesOverflow([caption ?? "", ...headings].join(" "))) { items.splice(i, 1); omit(overflowDropReason); continue; }
				const kept = rows.filter(row => !echoesOverflow(row.join(" ")));
				if (kept.length !== rows.length) {
					omit(overflowDropReason);
					if (!kept.length && rows.length) { items.splice(i, 1); continue; }
					item.table = { ...item.table, rows: kept };
				}
			} else if (item.kind === "item") {
				if (echoesOverflow(Object.values(item.fields).filter(Boolean).join(" "))) { items.splice(i, 1); omit(overflowDropReason); }
			} else if (echoesOverflow(item.text)) {
				items.splice(i, 1); omit(overflowDropReason);
			}
		}
		for (let i = links.length - 1; i >= 0; i--) {
			const link = links[i];
			if (link && echoesOverflow(`${link.label} ${link.href}`)) { links.splice(i, 1); omit(overflowDropReason); }
		}
	}
	// Resolve the requested region scope. "main" prefers a <main> (else the body); a named
	// region matches an aria-label/aria-labelledby exactly, else the first heading of a
	// section-like container (case-insensitive). Labels pass through redact() first, so a
	// region name cannot confirm a guessed field value (the same rule as section below).
	// An explicitly named container is read even when page-scope pruning would skip it
	// (an aside preview pane); visibility is still required.
	const regionName = arg.region ? norm(arg.region).toLowerCase() : "";
	function scopeVisible(el: Element): boolean {
		const style = styleOf(el);
		if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
		if (style.display === "contents") return true;
		return el.getClientRects().length > 0;
	}
	function findRegionScope(): Element | undefined {
		if (!regionName || regionName === "main") return composedQueryAll(document, "main", 1)[0] ?? root;
		const containerRoles = new Set(["region", "main", "article", "form", "dialog"]);
		const containerTags = new Set(["MAIN", "SECTION", "ARTICLE", "FORM", "DIALOG", "ASIDE"]);
		let headingMatch: Element | undefined;
		let examined = 0;
		for (const candidate of composedQueryAll(document, "main, section, article, form, dialog, aside, div, [role]", 20_001)) {
			if (++examined > 20_000 || capped()) break;
			if (candidate === root || !scopeVisible(candidate)) continue;
			const labelledBy = labelledByText(candidate);
			const label = redact(norm(candidate.getAttribute("aria-label") ?? "")).toLowerCase();
			const byIds = redact(norm(labelledBy)).toLowerCase();
			if ((label && label === regionName) || (byIds && byIds === regionName)) return candidate;
			if ((!headingMatch || composedContains(headingMatch, candidate)) && (containerTags.has(candidate.tagName.toUpperCase()) || containerRoles.has(roleOf(candidate)))) {
				const heading = composedQueryAll(candidate, "h1, h2, h3, h4, h5, h6", 1)[0];
				if (heading && redact(norm(boundedText(heading, false, GATHER_MAX).text)).toLowerCase() === regionName) {
					headingMatch = candidate;
				}
			}
		}
		return headingMatch;
	}
	if (regionName) {
		const foundScope = findRegionScope();
		if (!foundScope) return { found: false, regionFound: false, withheld: false, truncated, values, items: [], links: [], omissions, scoped: false };
		scopeEl = foundScope;
		explicitScope = regionName !== "main";
	}

	// Mark every item cut short, even if the overall result still fits its budget.
	function fitItem(text: string): string {
		if (text.length <= MAX_ITEM) return text;
		truncated = true;
		return text.slice(0, MAX_ITEM);
	}

	// Match only redacted content so a query can't confirm a guessed field value.
	const matchesQuery = (text: string): boolean => !query || text.toLowerCase().includes(query);

	function inScope(node: Node): boolean {
		if (!matched) return true;
		if (node === matched) return true;
		if (composedCompare(node, matched) < 0) return false;
		if (boundary && composedCompare(node, boundary) >= 0) return false;
		return true;
	}

	// Section scope runs from the first exactly matching visible heading to the next of equal or higher level.
	if (section) {
		for (const heading of composedQueryAll(scopeEl, "h1, h2, h3, h4, h5, h6")) {
			if (capped() || visitNode()) break;
			if (hasPrunedAncestor(heading)) continue;
			const text = redact(norm(boundedText(heading, false, GATHER_MAX).text)).toLowerCase();
			if (!matched) {
				if (text === section) matched = heading;
			} else if (Number(heading.tagName[1]) <= Number(matched.tagName[1])) {
				boundary = heading;
				break;
			}
		}
		if (!matched) { dropOverflowItems(); return { found: false, regionFound, withheld: false, truncated, values, items, links, omissions, scoped: false }; }
	}

	function pushText(text: string, pos: Node): void {
		if (capped()) return;
		const cleaned = redact(norm(text));
		if (!cleaned || !inScope(pos)) return;
		sawScoped = true;
		if (!matchesQuery(cleaned)) return;
		const item = fitItem(cleaned);
		items.push({ kind: "text", text: item });
		rawChars += item.length + 16;
	}

	function readTable(tableEl: HTMLTableElement): { table: import("../types.js").ExtractTable; whole: string } {
		type Cell = { text: string; header: boolean; colspan: number; rowspan: number; place: boolean };
		type RowData = { cells: Cell[]; headerRow: boolean };
		const spanOf = (cell: Element, name: string, cap: number): number => {
			const parsed = Number.parseInt(cell.getAttribute(name) ?? "1", 10);
			if (!Number.isFinite(parsed) || parsed < 1) return 1;
			if (parsed > cap) truncated = true;
			return Math.min(parsed, cap);
		};
		const rowsData: RowData[] = [];
		let mergedCells = false;
		let tableChars = 0;
		let examinedCells = 0;
		let stopReading = false;
		const captionEl = tableEl.caption;
		const captionGot = captionEl && !isPrunedSelf(captionEl) ? boundedText(captionEl, false, GATHER_MAX) : null;
		const captionRaw = captionGot ? norm(captionGot.text) : "";
		const caption = fitItem(redact(captionRaw));

		const rowNodes = composedQueryAll(tableEl, "tr");
		for (let i = 0; i < rowNodes.length && !stopReading; i++) {
			const row = rowNodes[i];
			if (!row) continue;
			if (visitNode()) break;
			if (composedClosest(row, "table") !== tableEl) continue;
			if (hasPrunedAncestor(row)) continue;
			if (rowsData.length >= MAX_TABLE_ROWS) { truncated = true; break; }
			const theadEl = composedClosest(row, "thead");
			const inThead = !!theadEl && composedClosest(theadEl, "table") === tableEl;
			const cells: Cell[] = [];
			const cellEls = composedChildNodes(row).filter(node => node.nodeType === 1) as Element[];
			for (let j = 0; j < cellEls.length; j++) {
				const cellEl = cellEls[j];
				if (!cellEl) continue;
				if (visitNode()) { stopReading = true; break; }
				const cellTag = cellEl.tagName.toUpperCase();
				if (cellTag !== "TH" && cellTag !== "TD") continue;
				examinedCells++;
				if (examinedCells > MAX_TABLE_CELLS) { truncated = true; stopReading = true; break; }
				const colspan = spanOf(cellEl, "colspan", MAX_TABLE_COLS);
				const rowspan = spanOf(cellEl, "rowspan", MAX_TABLE_ROWS);
				if (colspan > 1 || rowspan > 1) mergedCells = true;
				// Display:none cells take no grid slot; other hidden cells keep an empty slot so columns stay aligned.
				const got = isPrunedSelf(cellEl) ? null : boundedText(cellEl, false, GATHER_MAX);
				const rawText = got ? norm(got.text) : "";
				const text = fitItem(redact(rawText));
				tableChars += rawText.length + 1;
				cells.push({
					text,
					header: cellTag === "TH",
					colspan,
					rowspan,
					place: styleOf(cellEl).display !== "none",
				});
				if (tableChars > MAX_RAW || stopped) { truncated = true; stopReading = true; break; }
			}
			const headerRow = inThead
				|| (rowsData.length === 0 && cells.length > 0 && cells.every(cell => cell.header));
			rowsData.push({ cells, headerRow });
		}

		// Expanded grid: covered slots stay empty. Origin text is kept only to rebuild multirow headings per column.
		const grid: string[][] = [];
		const origin: string[][] = [];
		const occupied: boolean[][] = [];
		for (let r = 0; r < rowsData.length; r++) { grid.push([]); origin.push([]); occupied.push([]); }
		rowsData.forEach((row, r) => {
			const occupiedRow = occupied[r];
			const gridRow = grid[r];
			const originRow = origin[r];
			if (!occupiedRow || !gridRow || !originRow) return;
			let c = 0;
			for (const cell of row.cells) {
				if (!cell.place) continue;
				while (c < MAX_TABLE_COLS && occupiedRow[c]) c++;
				if (c >= MAX_TABLE_COLS) { truncated = true; continue; }
				const colspan = Math.min(cell.colspan, MAX_TABLE_COLS - c);
				const rowspan = Math.min(cell.rowspan, rowsData.length - r);
				if (colspan < cell.colspan || rowspan < cell.rowspan) truncated = true;
				for (let dr = 0; dr < rowspan; dr++) {
					const occ = occupied[r + dr];
					const dst = grid[r + dr];
					const org = origin[r + dr];
					if (!occ || !dst || !org) continue;
					for (let dc = 0; dc < colspan; dc++) {
						occ[c + dc] = true;
						dst[c + dc] = dr === 0 && dc === 0 ? cell.text : "";
						org[c + dc] = cell.text;
					}
				}
				c += colspan;
			}
		});
		let width = 0;
		for (const row of occupied) width = Math.max(width, row.length);
		for (let r = 0; r < grid.length; r++) {
			const gridRow = grid[r];
			const originRow = origin[r];
			if (!gridRow || !originRow) continue;
			while (gridRow.length < width) gridRow.push("");
			while (originRow.length < width) originRow.push("");
		}
		const headerIndexes: number[] = [];
		rowsData.forEach((row, r) => { if (row.headerRow) headerIndexes.push(r); });
		const headings: string[] = headerIndexes.length ? new Array<string>(width).fill("") : [];
		for (let c = 0; c < headings.length; c++) {
			const parts: string[] = [];
			for (const r of headerIndexes) {
				const text = origin[r]?.[c] ?? "";
				if (text && parts[parts.length - 1] !== text) parts.push(text);
			}
			headings[c] = parts.join(" ");
		}
		const bodyRows = rowsData.flatMap((row, r) => row.headerRow ? [] : [grid[r] ?? []]);
		const whole = [caption, ...headings, ...bodyRows.flat()].join("\n");
		const table: import("../types.js").ExtractTable = { ...(caption ? { caption } : {}), headings, rows: bodyRows, mergedCells };
		return { table, whole };
	}
	function pushTable(tableEl: HTMLTableElement): void {
		if (!inScope(tableEl) || capped()) return;
		const { table, whole } = readTable(tableEl);
		if (table.caption || table.headings.length || table.rows.length) sawScoped = true;
		if (!matchesQuery(whole)) return;
		items.push({ kind: "table", table });
		rawChars += JSON.stringify(table).length + 16;
	}

	function collectTables(): void {
		const tables = scopeEl.tagName.toUpperCase() === "TABLE"
			? [scopeEl, ...composedQueryAll(scopeEl, "table")]
			: composedQueryAll(scopeEl, "table");
		for (const table of tables) {
			if (capped() || visitNode()) break;
			if (composedClosest(composedParentElement(table), "table")) continue;
			if (hasPrunedAncestor(table)) continue;
			pushTable(table as HTMLTableElement);
		}
	}

	function collectLinks(): void {
		const anchors = scopeEl.tagName.toUpperCase() === "A"
			? [scopeEl, ...composedQueryAll(scopeEl, "a[href]")]
			: composedQueryAll(scopeEl, "a[href]");
		for (const anchorNode of anchors) {
			if (capped() || visitNode()) break;
			if (hasPrunedAncestor(anchorNode) || !inScope(anchorNode)) continue;
			const anchor = anchorNode as HTMLAnchorElement;
			let matchLabel = norm(boundedText(anchor, false, GATHER_MAX).text);
			if (!matchLabel) {
				matchLabel = norm(anchor.getAttribute("aria-label") ?? "")
					|| norm(anchor.getAttribute("title") ?? "")
					|| norm(composedQueryAll(anchor, "img", 1)[0]?.getAttribute("alt") ?? "");
			}
			const label = fitItem(redact(matchLabel));
			if (!label) continue;
			sawScoped = true;
			if (!matchesQuery(label)) continue;
			const href = redact(anchor.href ?? "");
			if (href.length > 2_000) { truncated = true; continue; }
			links.push({ label, href });
			rawChars += label.length + href.length + 16;
		}
	}

	// Items mode: bounded semantic li/article/card/table rows in scope. Only requested fields
	// are computed (parent passes a nonempty list, scrubs URLs, filters projected values);
	// missing fields stay null, and an article/card wins over bullets nested inside it.
	function collectItems(): void {
		type Field = import("../types.js").ExtractField;
		const requested = arg.fields ?? [];
		const words: Partial<Record<Field, RegExp>> = {
			title: /\b(title|headline|subject|name)\b/i,
			date: /\b(date|datetime|published|time|deadline|due)\b/i,
			url: /\b(url|link)\b/i,
			body: /\b(body|description|summary|excerpt|content)\b/i,
			status: /\b(status|state)\b/i,
			author: /\b(author|byline|creator|writer)\b/i,
		};
		function visibleText(el?: Element): string | null {
			if (!el) return null;
			const result = boundedText(el, false, GATHER_MAX);
			if (result.overflow) truncated = true;
			return fitItem(redact(norm(result.text))) || null;
		}

		// Map simple table headers once per table, preserving hidden column positions.
		const headers = new WeakMap<Element, string[]>();
		function rowHeaders(row: Element): string[] {
			const table = composedClosest(row, "table") as HTMLTableElement | null;
			if (!table) return [];
			const cached = headers.get(table);
			if (cached) return cached;
			const first = table.rows[0];
			const labels = first ? Array.from(first.cells, cell =>
				cell.tagName === "TH" && !hasPrunedAncestor(cell) ? visibleText(cell) ?? "" : "") : [];
			headers.set(table, labels);
			return labels;
		}

		function readItem(el: Element): Partial<Record<Field, string | null>> {
			const fields: Partial<Record<Field, string | null>> = {};
			const row = el.tagName === "TR" ? el as HTMLTableRowElement : undefined;
			const labels = row ? rowHeaders(row) : [];
			const nodes = composedQueryAll(el, "*", 10_000);
			if (nodes.length >= 10_000) truncated = true;
			const visible = nodes.filter(node => !hasPrunedAncestor(node));
			const hints = visible.map(node => ["class", "itemprop", "rel", "data-field", "role", "data-testid"]
				.map(attr => node.getAttribute(attr)).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "));
			const heading = visible.find(node => node.matches("h1,h2,h3,h4,h5,h6,[role=heading]"));
			const links = [el, ...visible].filter(node => node.matches("a[href]"));
			const link = links.find(node => heading?.contains(node)) ?? links[0];

			for (const field of requested) {
				const pattern = words[field];
				const index = pattern ? labels.findIndex(label => pattern.test(label)) : -1;
				const cell = row?.cells[index];
				if (cell && hasPrunedAncestor(cell)) { fields[field] = null; continue; }
				const semantic = pattern ? visible.find((_, i) => pattern.test(hints[i])) : undefined;
				let value: string | null = null;
				if (field === "url") {
					const anchor = cell ? links.find(node => cell.contains(node)) : link;
					const href = (anchor as HTMLAnchorElement | undefined)?.href;
					if (href && href.length <= 2000) value = redact(href);
					else if (href) truncated = true;
				} else if (cell) value = visibleText(cell);
				else if (field === "text") value = visibleText(el);
				else if (field === "title") {
					const firstCell = visible.find(node => node.matches("th,td"));
					value = visibleText(heading ?? semantic ?? link ?? firstCell);
				} else if (field === "date") {
					const time = visible.find(node => node.matches("time"));
					value = visibleText(time ?? semantic) ?? (redact(norm(time?.getAttribute("datetime") ?? "")) || null);
				} else if (field === "body") value = visibleText(semantic ?? visible.find(node => node.matches("p")));
				else value = visibleText(semantic);
				fields[field] = value;
			}
			return fields;
		}
		const baseSelector = "li, article, tr, [role=\"listitem\" i], [role=\"article\" i]";
		const isCard = (el: Element): boolean => [typeof el.className === "string" ? el.className : "", el.getAttribute("data-testid") ?? ""].join(" ").toLowerCase().split(/\s+/).some(token => token === "card" || token.endsWith("-card") || token.endsWith("_card"));
		const isCandidate = (el: Element): boolean => el.matches(baseSelector) || isCard(el);
		const selector = `${baseSelector}, [data-testid*="card" i], [class*="card" i]`;
		const inner = composedQueryAll(scopeEl, selector).filter(isCandidate);
		const candidates = scopeEl.matches(selector) && isCandidate(scopeEl) ? [scopeEl, ...inner] : inner;
		const strong = (el: Element): boolean => el.tagName.toUpperCase() === "ARTICLE" || roleOf(el) === "article" || isCard(el);
		const candidateSet = new Set(candidates);
		const dropped = new Set<Element>();
		for (const candidate of candidates) {
			for (let parent = composedParentElement(candidate); parent; parent = composedParentElement(parent)) {
				if (candidateSet.has(parent)) dropped.add(strong(parent) && !strong(candidate) ? candidate : parent);
				if (parent === scopeEl) break;
			}
		}
		let offset = 0;
		for (const candidate of candidates) {
			if (dropped.has(candidate)) continue;
			if (visitNode()) break;
			if (hasPrunedAncestor(candidate) || !inScope(candidate)) continue;
			if (candidate.matches("thead tr, tr:not(:has(> td))")) continue;
			sawScoped = true;
			if (offset < (arg.offset ?? 0)) { offset++; continue; }
			if (capped()) { nextOffset = offset; break; }
			const fields = readItem(candidate);
			items.push({ kind: "item", fields, offset: offset++ });
			rawChars += JSON.stringify(fields).length + 16;
		}
	}

	// Text mode walks containers in order. Block elements flush the pending chunk; inline elements share it,
	// so nested markup, CSS-block spans, and BR keep their words separated without joining blocks.
	let pending = "";
	let pendingPos: Node | null = null;
	function addPending(text: string, pos: Node): void {
		if (!pending) pendingPos = pos;
		if (pending.length >= GATHER_MAX) { truncated = true; return; }
		const room = GATHER_MAX - pending.length;
		if (text.length > room) { pending += text.slice(0, room); truncated = true; }
		else pending += text;
	}
	function flushPending(): void {
		const text = pending;
		const pos = pendingPos ?? scopeEl;
		pending = "";
		pendingPos = null;
		if (text) pushText(text, pos);
	}
	function walk(el: Element): void {
		if (stopped) return;
		if (visitNode()) return;
		if (el !== scopeEl && isPrunedSelf(el)) return;
		const tag = el.tagName.toUpperCase();
		if (tag === "TABLE") {
			flushPending();
			pushTable(el as HTMLTableElement);
			return;
		}
		if (/^H[1-6]$/.test(tag)) {
			flushPending();
			const foundText = norm(boundedText(el, false, GATHER_MAX).text);
			const text = fitItem(redact(foundText));
			if (text && inScope(el) && !capped()) {
				sawScoped = true;
				if (matchesQuery(text)) {
					items.push({ kind: "heading", level: Number(tag[1]), text });
					rawChars += text.length + 16;
				}
			}
			return;
		}
		const block = isBlockEl(el);
		if (block) flushPending();
		const nodes = composedChildNodes(el);
		for (let i = 0; i < nodes.length; i++) {
			if (stopped) break;
			const node = nodes[i];
			if (!node) continue;
			if (node.nodeType === 3) {
				const text = node.textContent ?? "";
				if (text) addPending(text, node);
				continue;
			}
			if (node.nodeType !== 1) continue;
			const child = node as Element;
			if (child.tagName.toUpperCase() === "BR") {
				if (!isPrunedSelf(child)) addPending(" ", child);
				continue;
			}
			walk(child);
		}
		if (block && !stopped) flushPending();
	}

	// Targeted scans keep unrelated text out of the links, tables and items budgets.
	if (arg.mode === "links") collectLinks();
	else if (arg.mode === "tables") collectTables();
	else if (arg.mode === "items") collectItems();
	else {
		walk(scopeEl);
		if (!stopped) flushPending();
	}
	dropOverflowItems();
	return { found: true, regionFound, withheld: false, truncated, values, items, links, omissions, scoped: sawScoped, nextOffset };
}

// --- Content-wait probe ------------------------------------------------------
// Fixed page probe for ./execute.ts waits: exact visible text and/or populated data rows
// inside one scope ("main"/body minus shell, or a named region/preview). Returns counts
// only; nothing about the page's values crosses back.
export type ContentProbeArg = { text?: string; region?: string; minRows?: number; minItems?: number };
export type ContentProbe = { found: boolean; rows: number; scopeFound: boolean };

export function probeContent(arg: ContentProbeArg): ContentProbe {
	const norm = (text: string): string => text.replace(/\s+/g, " ").trim();
	const expected = arg.text ? norm(arg.text) : "";
	const regionName = arg.region ? norm(arg.region).toLowerCase() : "";
	const styleCache = new WeakMap<Element, CSSStyleDeclaration>();
	function styleOf(el: Element): CSSStyleDeclaration {
		let style = styleCache.get(el);
		if (!style) { style = getComputedStyle(el); styleCache.set(el, style); }
		return style;
	}
	function visible(el: Element): boolean {
		const style = styleOf(el);
		if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
		if (style.display === "contents") return true;
		return el.getClientRects().length > 0;
	}
	// Composed traversal of open shadow trees (self-contained, like the reader): a host's shadow
	// replaces its light children, a slot expands to its assigned nodes or its fallback.
	function composedChildNodes(node: Node): Node[] {
		if (node.nodeType === 1) {
			const el = node as Element;
			if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
			if (el.tagName.toUpperCase() === "SLOT" && typeof (el as HTMLSlotElement).assignedNodes === "function") {
				const assigned = (el as HTMLSlotElement).assignedNodes();
				if (assigned.length) return assigned;
			}
		}
		return Array.from(node.childNodes);
	}
	function composedParentNode(node: Node): Node | null {
		const assigned = (node as Node & { assignedSlot?: Element | null }).assignedSlot;
		if (assigned) return assigned;
		const parent = node.parentNode;
		if (!parent) return null;
		if (parent.nodeType === 11) return (parent as ShadowRoot).host ?? null;
		return parent;
	}
	function composedParentElement(el: Element): Element | null {
		const parent = composedParentNode(el);
		return parent && parent.nodeType === 1 ? parent as Element : null;
	}
	function composedClosest(el: Element | null, selector: string): Element | null {
		let node = el;
		while (node) {
			if (node.matches(selector)) return node;
			node = composedParentElement(node);
		}
		return null;
	}
	function composedContains(ancestor: Node, node: Node): boolean {
		let current: Node | null = node;
		while (current) {
			if (current === ancestor) return true;
			current = composedParentNode(current);
		}
		return false;
	}
	// Descendant elements matching a selector, in composed order; one bounded traversal.
	function composedQueryAll(rootNode: Node, selector: string, limit = Number.POSITIVE_INFINITY): Element[] {
		const out: Element[] = [];
		const stack: Node[] = [];
		const rootKids = composedChildNodes(rootNode);
		for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push(kid); }
		while (stack.length && out.length < limit) {
			const node = stack.pop();
			if (!node || node.nodeType !== 1) continue;
			const el = node as Element;
			if (el.matches(selector)) out.push(el);
			if (out.length >= limit) break;
			const kids = composedChildNodes(el);
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return out;
	}
	// Text under a node in the composed tree, bounded (label targets are short).
	function composedTextContent(node: Node): string {
		let out = "";
		let scanned = 0;
		const stack: Node[] = [];
		const rootKids = composedChildNodes(node);
		for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push(kid); }
		while (stack.length && scanned < 20_000 && out.length < 16_000) {
			scanned++;
			const current = stack.pop();
			if (!current) continue;
			if (current.nodeType === 3) { out += (current.textContent ?? "").slice(0, 16_000 - out.length); continue; }
			if (current.nodeType !== 1) continue;
			const kids = composedChildNodes(current);
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return out;
	}
	// aria-labelledby resolves only inside the candidate's own tree (its document or shadow root).
	function labelledByText(candidate: Element): string {
		const ids = (candidate.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
		const rootNode = candidate.getRootNode() as Node & { getElementById?: (id: string) => Element | null };
		return ids.map(id => {
			const target = rootNode.getElementById?.(id);
			return target ? composedTextContent(target) : "";
		}).join(" ");
	}
	function isShell(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		if (["NAV", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH"].includes(tag)) return true;
		if ((tag === "HEADER" || tag === "FOOTER") && !composedClosest(el, "article, section, main")) return true;
		if (tag === "ASIDE" && !composedClosest(el, "article")) return true;
		const role = (el.getAttribute("role") ?? "").toLowerCase();
		if (["navigation", "banner", "contentinfo", "search", "complementary"].includes(role)) return true;
		if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) return true;
		return (el as HTMLElement).inert;
	}
	function findScope(): Element | undefined {
		if (!regionName || regionName === "main") {
			const main = composedQueryAll(document, "main", 1)[0];
			return main && visible(main) ? main : document.body ?? undefined;
		}
		const containerRoles = new Set(["region", "main", "article", "form", "dialog"]);
		const containerTags = new Set(["MAIN", "SECTION", "ARTICLE", "FORM", "DIALOG", "ASIDE"]);
		// One bounded composed traversal of the document; the first-heading lookup for
		// every candidate then comes from a single reverse pass, not a scan per candidate.
		const all = composedQueryAll(document, "*", 120_000);
		const inAll = new Set(all);
		const kidsOf = new Map<Element, Element[]>();
		for (const el of all) {
			kidsOf.set(el, composedChildNodes(el).filter(node => node.nodeType === 1 && inAll.has(node as Element)) as Element[]);
		}
		const firstHeading = new Map<Element, Element | undefined>();
		for (let i = all.length - 1; i >= 0; i--) {
			const el = all[i];
			if (!el) continue;
			let found: Element | undefined;
			for (const child of kidsOf.get(el) ?? []) {
				if (/^H[1-6]$/.test(child.tagName.toUpperCase())) { found = child; break; }
				const nested = firstHeading.get(child);
				if (nested) { found = nested; break; }
			}
			firstHeading.set(el, found);
		}
		let headingMatch: Element | undefined;
		let examined = 0;
		for (const candidate of all) {
			if (!candidate.matches("main, section, article, form, dialog, aside, div, [role]")) continue;
			if (++examined > 20_000) break;
			if (!visible(candidate)) continue;
			const labelledBy = labelledByText(candidate);
			if (norm(candidate.getAttribute("aria-label") ?? "").toLowerCase() === regionName
				|| norm(labelledBy).toLowerCase() === regionName) return candidate;
			if ((!headingMatch || composedContains(headingMatch, candidate)) && (containerTags.has(candidate.tagName.toUpperCase())
				|| containerRoles.has((candidate.getAttribute("role") ?? "").toLowerCase()))) {
				const heading = firstHeading.get(candidate);
				if (heading && norm(composedTextContent(heading)).toLowerCase() === regionName) headingMatch = candidate;
			}
		}
		return headingMatch;
	}
	const scope = findScope();
	if (!scope) return { found: false, rows: 0, scopeFound: false };
	// One bounded composed traversal of the scope feeds both scans below: child/parent
	// maps, visibility and shell flags are computed once, not per element subtree.
	function isField(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable;
	}
	const elements = [scope, ...composedQueryAll(scope, "*", 120_000)];
	const inScopeList = new Set(elements);
	const kidsOf = new Map<Element, Element[]>();
	const parentOf = new Map<Element, Element>();
	for (const el of elements) {
		const kids = composedChildNodes(el).filter(node => node.nodeType === 1 && inScopeList.has(node as Element)) as Element[];
		kidsOf.set(el, kids);
		for (const kid of kids) parentOf.set(kid, el);
	}
	const visibleCache = new Map<Element, boolean>();
	function cachedVisible(el: Element): boolean {
		let result = visibleCache.get(el);
		if (result === undefined) { result = visible(el); visibleCache.set(el, result); }
		return result;
	}
	// Shell above an element (itself included, scope excluded), propagated down the parent map.
	const shellFlag = new Map<Element, boolean>();
	for (const el of elements) {
		if (el === scope) shellFlag.set(el, false);
		else {
			const parent = parentOf.get(el);
			shellFlag.set(el, isShell(el) || (parent ? shellFlag.get(parent) ?? false : false));
		}
	}
	function inShell(el: Element): boolean {
		return shellFlag.get(el) ?? false;
	}
	function ancestorInScope(el: Element, tag: string): Element | undefined {
		let node = parentOf.get(el);
		while (node) {
			if (node.tagName.toUpperCase() === tag) return node;
			if (node === scope) return undefined;
			node = parentOf.get(node);
		}
		return undefined;
	}
	// Whether an open shadow root sits at or below an element, from one reverse pass.
	const hasShadowBelow = new Map<Element, boolean>();
	for (let i = elements.length - 1; i >= 0; i--) {
		const el = elements[i];
		if (!el) continue;
		hasShadowBelow.set(el, !!el.shadowRoot || (kidsOf.get(el) ?? []).some(kid => hasShadowBelow.get(kid) ?? false));
	}
	// Exact text: an element's own text nodes, or its aggregated text when every
	// descendant is a visible inline element (split-up inline markup still matches).
	// Own, aggregate and descendant-inline facts cover only the examined range (the
	// first 20,000 elements, as before) and are built in one reverse pass over it.
	const inlineTags = new Set(["SPAN", "B", "STRONG", "I", "EM", "A", "CODE", "SMALL", "MARK", "ABBR", "SUB", "SUP"]);
	let textFound = !expected;
	if (expected) {
		const textLimit = Math.min(elements.length, 20_001);
		const ownText = new Map<Element, string>();
		const descInlineOk = new Map<Element, boolean>();
		const aggText = new Map<Element, string | null>();
		for (let i = 0; i < textLimit; i++) {
			const el = elements[i];
			if (!el) continue;
			let own = "";
			for (const child of composedChildNodes(el)) {
				if (child.nodeType === 3) own += child.textContent ?? "";
			}
			ownText.set(el, own);
		}
		const collapse = (text: string): string => text.replace(/\s+/g, " ");
		for (let i = textLimit - 1; i >= 0; i--) {
			const el = elements[i];
			if (!el) continue;
			const kids = kidsOf.get(el) ?? [];
			descInlineOk.set(el, kids.every(kid => inlineTags.has(kid.tagName.toUpperCase()) && cachedVisible(kid) && !inShell(kid) && descInlineOk.get(kid) === true));
			let agg = collapse(ownText.get(el) ?? "");
			let over = false;
			for (const kid of kids) {
				const kidAgg = aggText.get(kid);
				if (kidAgg === undefined || kidAgg === null) { over = true; break; }
				agg += kidAgg;
				if (agg.length > expected.length + 2) { over = true; break; }
			}
			aggText.set(el, over ? null : agg);
		}
		let examined = 0;
		for (const el of elements) {
			if (++examined > 20_000) break;
			if (!cachedVisible(el) || inShell(el) || isField(el)) continue;
			if (norm(ownText.get(el) ?? "") === expected) { textFound = true; break; }
			const kids = kidsOf.get(el) ?? [];
			if (!kids.length || !kids.every(child => inlineTags.has(child.tagName))) continue;
			if (!descInlineOk.get(el)) continue;
			const agg = aggText.get(el);
			if (agg && norm(agg) === expected) { textFound = true; break; }
		}
	}
	// Populated rows: visible data rows (not thead/all-th header rows) with a visible
	// non-empty cell, summed over tables in scope. Empty skeleton rows do not count.
	let rows = 0;
	if (arg.minRows !== undefined) {
		// Rendered composed text for a cell whose subtree crosses a shadow boundary
		// (innerText alone may miss it); bounded, invisible subtrees skipped.
		function shadowCellText(cell: Element): string {
			type Frame = { node: Node; exitSpace?: boolean };
			let out = "";
			let scanned = 0;
			const stack: Frame[] = [];
			const rootKids = composedChildNodes(cell);
			for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push({ node: kid }); }
			while (stack.length && scanned < 20_000 && out.length < 16_000) {
				scanned++;
				const frame = stack.pop();
				if (!frame) break;
				if (frame.exitSpace) { out += " "; continue; }
				const node = frame.node;
				if (node.nodeType === 3) { out += (node.textContent ?? "").slice(0, 16_000 - out.length); continue; }
				if (node.nodeType !== 1) continue;
				const el = node as Element;
				if (!cachedVisible(el)) continue;
				if (el.tagName.toUpperCase() === "BR") { out += " "; continue; }
				const display = styleOf(el).display;
				const block = display === "block" || display === "list-item" || display === "flow-root" || display === "flex" || display === "grid" || display.startsWith("table");
				if (block) { out += " "; stack.push({ node, exitSpace: true }); }
				const kids = composedChildNodes(el);
				for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push({ node: kid }); }
			}
			return out;
		}
		function cellText(cell: Element): string {
			return hasShadowBelow.get(cell) ? shadowCellText(cell) : (cell as HTMLElement).innerText ?? "";
		}
		const tableOk = new Map<Element, boolean>();
		for (const row of elements) {
			if (row.tagName.toUpperCase() !== "TR") continue;
			const table = ancestorInScope(row, "TABLE");
			if (!table) continue;
			let ok = tableOk.get(table);
			if (ok === undefined) {
				ok = !composedClosest(composedParentElement(table), "table") && cachedVisible(table) && !inShell(table);
				tableOk.set(table, ok);
			}
			if (!ok) continue;
			if (ancestorInScope(row, "THEAD") || !cachedVisible(row) || inShell(row)) continue;
			const cells = (kidsOf.get(row) ?? []).filter(cell => /^TH|TD$/.test(cell.tagName.toUpperCase()));
			if (!cells.length || cells.every(cell => cell.tagName.toUpperCase() === "TH")) continue;
			if (composedClosest(row, '[aria-busy="true"]')) continue;
			const content = cells.filter(cell => cachedVisible(cell)).map(cell => norm(cellText(cell))).filter(Boolean);
			if (content.some(text => !/^(?:loading|please wait)?[. …]*$/i.test(text))) rows++;
		}
	}
	const rowsOk = arg.minRows === undefined || rows >= arg.minRows;
	// Count independent visible items, not a wrapper and its nested link twice.
	let items = 0;
	if (arg.minItems !== undefined) {
		const selector = 'li, a[href], button, [role="listitem"], [role="link"], [role="button"]';
		const skip = new Set<Element>();
		for (const el of elements) {
			const parent = parentOf.get(el);
			if ((parent && skip.has(parent)) || inShell(el) || !cachedVisible(el) || isField(el) ||
				el.matches('[aria-busy="true"], [aria-disabled="true"], :disabled, [hidden], [aria-hidden="true"]')) {
				skip.add(el);
				continue;
			}
			if (el === scope || !el.matches(selector)) continue;
			const label = norm(el.getAttribute("aria-label") || (el as HTMLElement).innerText || "");
			if (!label || /^(?:loading|please wait)?[. …]*$/i.test(label)) continue;
			skip.add(el);
			if (++items >= arg.minItems) break;
		}
	}
	return { found: textFound && rowsOk && items >= (arg.minItems ?? 0), rows, scopeFound: true };
}

// --- Cross-frame value inventory ---------------------------------------------
// Fixed page probe returning one frame's typed values for masking an explicit
// extraction from another frame. Values stay in the caller closure and are never
// returned to the model; overflow fails closed (the extraction is withheld).
export function inventoryDocumentValues(numberFormat?: RegExp): { values: string[]; overflow: boolean } {
	const norm = (text: string): string => text.replace(/\s+/g, " ").trim();
	const values: string[] = [];
	let total = 0;
	let overflow = false;
	function addValue(raw: string): void {
		if (overflow) return;
		const value = norm(raw);
		if (value.length > 8_000) { overflow = true; return; }
		if (value.length < 3 || values.includes(value)) return;
		total += value.length;
		if (total > 16_000) { overflow = true; return; }
		values.push(value);
	}
	// Composed reads (self-contained): a host's open shadow replaces its light children;
	// a slot expands to its assigned nodes or its fallback.
	function composedChildNodes(node: Node): Node[] {
		if (node.nodeType === 1) {
			const el = node as Element;
			if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
			if (el.tagName.toUpperCase() === "SLOT" && typeof (el as HTMLSlotElement).assignedNodes === "function") {
				const assigned = (el as HTMLSlotElement).assignedNodes();
				if (assigned.length) return assigned;
			}
		}
		return Array.from(node.childNodes);
	}
	function composedParentElement(el: Element): Element | null {
		const assigned = (el as Node & { assignedSlot?: Element | null }).assignedSlot;
		if (assigned) return assigned;
		const parent = el.parentNode;
		if (!parent) return null;
		if (parent.nodeType === 11) return (parent as ShadowRoot).host ?? null;
		return parent.nodeType === 1 ? parent as Element : null;
	}
	function composedClosest(el: Element | null, selector: string): Element | null {
		let node = el;
		while (node) {
			if (node.matches(selector)) return node;
			node = composedParentElement(node);
		}
		return null;
	}
	// Inventory scan, unlike composed reads: every element in the document and each open
	// shadow tree, host light children included, each once. Overflow fails closed.
	function inventoryElements(): { elements: Element[]; overflow: boolean } {
		const elements: Element[] = [];
		const seen = new Set<Element>();
		const stack: Node[] = [document];
		let scanned = 0;
		while (stack.length) {
			const node = stack.pop();
			if (!node) continue;
			if (++scanned > 1_000_000) return { elements, overflow: true };
			if (node.nodeType === 1) {
				const el = node as Element;
				if (seen.has(el)) continue;
				seen.add(el);
				elements.push(el);
			}
			const kids = Array.from(node.childNodes);
			if (node.nodeType === 1) {
				const shadow = (node as Element).shadowRoot;
				if (shadow) kids.push(...Array.from(shadow.childNodes));
			}
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return { elements, overflow: false };
	}
	// Raw composed text under a composite, bounded by the value cap: past 8,000 chars is overflow.
	function composedRawText(root: Element): { text: string; overflow: boolean } {
		let out = "";
		let scanned = 0;
		const stack: Node[] = [];
		const rootKids = composedChildNodes(root);
		for (let i = rootKids.length - 1; i >= 0; i--) { const kid = rootKids[i]; if (kid) stack.push(kid); }
		while (stack.length) {
			if (++scanned > 100_000) return { text: out, overflow: true };
			const current = stack.pop();
			if (!current) continue;
			if (current.nodeType === 3) {
				out += current.textContent ?? "";
				if (out.length > 8_000) return { text: out, overflow: true };
				continue;
			}
			if (current.nodeType !== 1) continue;
			const kids = composedChildNodes(current);
			for (let i = kids.length - 1; i >= 0; i--) { const kid = kids[i]; if (kid) stack.push(kid); }
		}
		return { text: out, overflow: false };
	}
	// Same source-aware rule as the main reader: only sensitive, actually edited, or hidden
	// text native fields are inventoried (untouched defaults and ordinary hidden numeric/date
	// metadata are excluded; their contents are never read), so they cannot exhaust the limit
	// or mask coincidental visible values in the other frame. Overflow within the protected
	// set fails closed.
	const sensitiveTokens = new Set([
		"apikey", "auth", "authentication", "card", "cc", "credential", "credentials", "csrf", "cvc", "cvv",
		"bearer", "cookie", "cookies", "jwt", "mfa", "passcode", "totp", "authorization",
		"hash", "hmac", "key", "nonce", "otp", "passwd", "password", "pin", "private", "pwd", "salt",
		"secret", "secrets", "session", "signature", "ssn", "token", "tokens", "xsrf",
	]);
	function isSensitiveField(el: Element): boolean {
		if (el.tagName.toUpperCase() === "INPUT" && ((el as HTMLInputElement).type || "text").toLowerCase() === "password") return true;
		const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
		if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/.test(autocomplete)) return true;
		const context = [el.getAttribute("name") ?? "", el.id, el.getAttribute("aria-label") ?? "", autocomplete, ...el.getAttributeNames()]
			.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
		return context.split(/[^a-z0-9]+/).some(token => sensitiveTokens.has(token));
	}
	function isEditedField(el: Element): boolean {
		const tag = el.tagName.toUpperCase();
		if (tag === "INPUT" || tag === "TEXTAREA") return (el as HTMLInputElement).value !== (el as HTMLInputElement).defaultValue;
		if (tag === "SELECT") return Array.from((el as HTMLSelectElement).options).some(option => option.selected !== option.defaultSelected);
		return false;
	}
	function isHiddenTextField(el: Element): boolean {
		if (el.tagName.toUpperCase() !== "INPUT" || ((el as HTMLInputElement).type || "").toLowerCase() !== "hidden") return false;
		const value = ((el as HTMLInputElement).value ?? "").trim();
		return value.length >= 3
			&& !/^[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
			&& !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value);
	}
	function isProtectedField(el: Element): boolean {
		if (isSensitiveField(el)) return true;
		const field = el as HTMLInputElement;
		if (numberFormat && field.type === "hidden" && /^(?:true|false|yes|no|asc|desc|[a-z]{2}-[a-z]{2})$/i.test(field.value)) return false;
		if ((field.type === "hidden" || field.readOnly || field.disabled) && numberFormat?.test(field.value?.trim())) return false;
		return isEditedField(el) || isHiddenTextField(el);
	}
	const skipped = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color"]);
	const scan = inventoryElements();
	if (scan.overflow) return { values: [], overflow: true };
	const scannedFields = scan.elements.filter(el => el.tagName.toUpperCase() === "INPUT" || el.tagName.toUpperCase() === "TEXTAREA" || el.tagName.toUpperCase() === "SELECT");
	const fields = scannedFields.filter(el => isProtectedField(el)
		&& !(el.tagName.toUpperCase() === "INPUT" && skipped.has(((el as HTMLInputElement).type || "text").toLowerCase())));
	if (fields.length > 512) return { values: [], overflow: true };
	for (const field of fields) {
		if (field.tagName.toUpperCase() === "INPUT") {
			const type = ((field as HTMLInputElement).type || "text").toLowerCase();
			if (skipped.has(type)) continue;
		}
		const value = (field as HTMLInputElement).value ?? "";
		addValue(value);
		if (field.tagName.toUpperCase() === "TEXTAREA") for (const line of value.split(/\r\n|\n|\r/)) addValue(line);
	}
	const composite = '[contenteditable]:not([contenteditable="false" i]),[role="textbox" i],[role="searchbox" i],[role="spinbutton" i],[role="combobox" i],[role="slider" i],[role="listbox" i]';
	let examined = fields.length;
	for (const el of scan.elements.filter(candidate => candidate.matches(composite))) {
		if (composedClosest(composedParentElement(el), composite)) continue;
		if (++examined > 512) return { values: [], overflow: true };
		const got = composedRawText(el);
		if (got.overflow) { overflow = true; break; }
		if (numberFormat && !isSensitiveField(el) && !(el as HTMLElement).isContentEditable
				&& el.matches('[role=spinbutton],[role=slider],[aria-readonly=true]')
				&& [got.text, el.getAttribute("aria-valuetext")].every(v => !v || numberFormat.test(v.trim()))) continue;
		addValue(got.text);
		const ariaValue = el.getAttribute("aria-valuetext");
		if (ariaValue) addValue(ariaValue);
	}
	return { values, overflow };
}
