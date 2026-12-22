# pi_blink technical reference

[User guide](../README.md) · [Source map](pi_blink_browser/folder_desc.md) · [Tests](tests/folder_desc.md) · [Benchmarks](benchmarks/folder_desc.md)

pi_blink lets Pi navigate, read and interact with websites in a dedicated browser, headless by default (bundled Chromium by default, or installed Google Chrome). Pi runs one browser job at a time. A batch counts as one job and can read or extract up to three different tabs at once.

## Setup

Use Node.js 22.19.0 or newer, npm and the Pi CLI. From the project root in PowerShell:

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run browser:install
npm.cmd run typecheck
```

Start Pi with `pi -ne -e .` for one session. To keep it installed, run `pi install .` from the extracted project folder and leave that folder in place. Use one Pi instance per profile. Loading the extension does not launch Chromium.

**Sharing:** The [MIT license](../LICENSE) permits use, modification and redistribution with the notice included. Share a clean copy of the source with `package-lock.json`, not your browser profile or `node_modules`. A recipient can follow the PowerShell steps above. An `npm pack` source tarball omits the lockfile; use `npm.cmd install --ignore-scripts` instead of `ci` after extracting it. The private flag prevents accidental npm publication, not local installation.

## Basic usage

Type `/blink` in the terminal. If you have no saved settings, an optional setup wizard lets you choose a browser and review the defaults. Skipping it saves nothing. In **Settings**, use Up/Down to see descriptions, Enter to edit and Esc to go back. Changes save immediately. The footer shows the browser connection, not whether you are signed in.

Direct commands bypass setup:

- `/blink start` starts or reuses the browser; `/blink sites` lists saved sites.
- `/blink auth [url]` hands the browser over for manual sign-in; never paste credentials into Pi.
- `/blink status` shows session state but does not prove sign-in. `/blink stop` closes the browser while preserving its profile.
- `/blink reset` closes managed tabs but keeps the profile. `/blink logout` permanently erases the selected browser profile after confirmation.

## Browser skill

`pi install .` includes the [pi-blink skill](../skills/pi-blink/SKILL.md) with the extension. Existing local package users can run `/reload`. Pi advertises the skill automatically and the model chooses when to read it. To force it for a task:

```text
/skill:pi-blink Find the latest announcement in each of my current Brightspace courses. Do not modify anything.
```

The skill guides recovery through saved entry points, campus selectors, alternate views and scoped waits. It is task-first: reuse discovery/results, observe controls then act on live refs without needless re-checks, settle saved-entry/SSO reads on real content (conditional waits preferred; `milliseconds` pause only as fallback), batch independent work immediately, retry different safe read strategies before giving up (never replay uncertain actions or bypass auth/denial), read frames explicitly, and stop when evidence suffices. It does not bypass approvals or grant access. If missing, check package resource filters in `pi config` and install the package directory rather than just the TypeScript entry point.

## Measurements and settings

Run `/blink status diagnostics` for a privacy-safe summary of the current or last Blink run. It groups access, privacy, stale-reference, readiness and incomplete-read signals without printing site addresses, page content or raw errors. These are hints, not proof of sign-in. Counts reset with the session.

After a browser task, run `/blink metrics`. It shows this session's current or last Blink run, including wall time, time inside Blink calls (overlaps counted once, including approvals), call counts, batch retries, operation outcomes, model turns and available token usage. Pi response duration is not isolated model inference time. Missing values show as unknown. A verified action is evidence of its expected change, not proof that the whole task succeeded. Reports stay in memory and exclude prompts, page text, URLs and credentials.

<details>
<summary>Advanced configuration</summary>

Use `/blink config headless false` to show a window or `/blink config headless true` for background operation. Stop the browser before switching. Manual Chromium authentication runs visibly until stopped, with confirmation before closing any headless session.

Run `/blink config` to view the limits. Changes apply to subsequent requests. Examples:

```text
/blink config concurrency 2
/blink config batchTimeoutMs 45000
/blink config outputLimit 4000
/blink config cleanup dashboard
/blink config redaction balanced
/blink config reset
```

Defaults are 3 workers (1–3), 30,000 ms per batch (1–120,000) and 8,000 characters per snapshot (1,000–8,000). A batch's explicit `timeoutMs` takes precedence. The end-of-task tab cleanup policy (`cleanup`) defaults to `dashboard`, including legacy config files with no `cleanup` key: at task end the model keeps one task-opened dashboard tab per site for reuse across related tasks and closes temporary task tabs; `close` closes the tabs it opened for the task and `keep` leaves them open. This policy is model guidance only — surfaced in `/blink status` and the `blink_tabs`/`blink_sites` list results — and nothing closes tabs automatically from it: pre-existing or unrelated tabs and tabs with possibly unsaved edits are never auto-closed, and an explicit user instruction overrides the setting. Preferences live in `~/.pi/blink/config.json`, separate from sign-ins. A malformed or unsafe settings file is not overwritten. Correct it and reload Pi.

</details>

## Verification

`npm.cmd test` runs TypeScript and [regression checks](tests/folder_desc.md). `npm.cmd run benchmark` runs an [answer-checked local comparison](benchmarks/folder_desc.md) of sequential versus batched extraction. Both use disposable profiles. The regression suite also checks installed Chrome when available. No model or live account is required. Fewer tool calls do not guarantee faster execution or lower token usage.

## Tools

- `blink_ping` returns `pong` without starting a browser.
- In full and controls-only observations, Blink omits identifiable inputs disguised as other controls, masks detected echoes and keeps unrelated controls usable. Generic page text does not count against the field check limit when there are no editors. Balanced returns controls only when it cannot separate editor text from prose. Strict can withhold the snapshot instead. Extraction remains stricter because it cannot use snapshot references.
- `blink_sites` lists saved landing pages and open managed origins. Check these before asking for a portal URL. Neither proves access. Use `{"action":"open","id":"site-…"}` with a listed ID to open a new tab. Opening uses the approved entry URL if set, otherwise the dashboard. Adding, updating or removing through the tool requires approval. Its list result also returns the saved tab cleanup policy (`cleanup`), the same value `blink_tabs` list returns.
- `blink_capture` takes `{"format":"png"}` for the visible viewport or `{"format":"pdf"}` for the print layout of the active managed page. It uses the existing session. Confirm the origin and destination before saving. **Exports are unredacted** and can contain personal information. Blink returns metadata and a local path, not the contents.
- `blink_vision` returns a PNG screenshot of the active page to the model as Pi image content — the separate, model-visible counterpart to `blink_capture`'s local file. By default it captures the **visible viewport**; pass `{"fullPage":true}` for one bounded full-page capture instead. It also captures a PDF shown in Chromium's built-in viewer as rendered (page pixels, not only the toolbar), subject to what is on screen: step with ref-less `blink_act` scroll `pixels` (or zoom) first for off-screen pages. In `strict` permission mode every call needs its own explicit confirmation naming the origin and stating that the **unredacted pixels are sent to the model through your configured provider** (denial or no UI sends nothing); `balanced` and `full` skip blink_vision confirmation entirely, like `blink_fetch`. A login challenge, navigation or cancellation sends nothing in any mode, and nothing is saved to disk. The text summary carries only outcome, origin, byte count, fullPage flag and mime type; the pixels themselves travel only as image content, never in tool details.
- `blink_fetch` (see Fetching structured data) uses bounded same-origin GETs from the active page's origin with that origin's session cookies only; strict mode asks under a fresh approval showing the full destination on every hop, while balanced/full skip fetch confirmation.
- `blink_open` takes a full HTTP(S) `url` and navigates the active managed tab, creating one if needed, waiting for the full page load before returning (bounded by the existing navigation deadline; other navigation paths keep the faster DOM-content-loaded wait). Load completion does not prove async/dynamic data is ready. It reports navigation status and the scrubbed `effectiveUrl` (origin plus path only), not page content. Landing on the expected origin never proves sign-in: a visible sign-in form, a page that could not be checked, or one that kept redirecting stops the open with its own short reason.
- `blink_tabs` takes an `action`: `list`, `open` with a `url`, or `switch` or `close` with a `tabId`. Listing shows IDs, the active tab, site origins and scrubbed `effectiveUrl` values (origin plus path, never titles or queries). Closing a managed tab needs approval in `strict` mode (origin only shown), and in every mode before discarding unsaved pi_blink edits; `balanced`/`full` close a clean managed tab with no prompt, even with no UI. Manually opened tabs are never listed or closed here. Listing also returns the saved `cleanup` policy (`dashboard|close|keep`): the model applies it at task end to tabs it opened — `dashboard` keeps one task-opened dashboard tab per site for reuse and closes temporary task tabs, `close` closes task-opened tabs, `keep` leaves them open — never automatically, and never for pre-existing/unrelated tabs or tabs with possibly unsaved edits; an explicit user instruction overrides it.
- `blink_observe` reads the active tab and returns a compact snapshot with control references such as `[e3]`, plus the page's scrubbed `effectiveUrl` (origin plus path only).
- `blink_extract` returns targeted text, tables, links or item fields from the active tab, with no refs (see Extracting data).
- `blink_fetch` returns structured same-origin JSON, HTML or text, individually or as a collection (see Fetching structured data).
- `blink_act` performs one action on the active tab.
- `blink_batch` reads, extracts or fetches several pages, or runs ordered steps, in one tool call — prefer it for 2+ independent eligible steps. Results are compact by default under one shared budget; `compact:false` keeps the full legacy reply.

### Interacting with a page

Standalone `blink_act` accepts one optional read on the same tab after success. Validation happens before dispatch. Not available inside grouped fields or `blink_batch`.

- Decide what to do next: `{"action":"click","ref":"e12","after":{"mode":"observe","controlsOnly":true}}`. Use `query` instead of `controlsOnly` for a named control. Observation replaces refs.
- Read details: `{"action":"click","ref":"e12","after":{"mode":"extract","type":"text","section":"Assignments"}}`. Supports text, tables or links with the usual extraction filters; does not replace refs.
- Wait for a populated list: `{"action":"wait","region":"Results","minItems":1,"after":{"mode":"extract","type":"links","region":"Results"}}`. A wait can also return an observation.

The nested `after` result is independent of the action outcome. If `after.error` is present, retry only the read, not the action.

Use `blink_observe({"controlsOnly":true})` to skip page prose while retaining controls, dialog context and dropdown previews. Like a full observation, this refreshes the tab's refs. Use `blink_observe({"query":"My Home"})` to find controls by visible label on a large page without taking a full ref-hunting snapshot: it scans the whole page past the normal snapshot budget and returns each matching control (duplicates included) as a short line with a fresh ref, matched case-insensitively against sanitized labels only — never entered values, hidden text or prose. The result's `matches` count is 0 on an explicit no-match, and `omitted` says when matches were capped at 32. Like a full observation, a query refreshes the tab's refs (to just its matches); combine query with neither `ref` nor `controlsOnly`. Use `blink_observe({"ref":"e12"})` to inspect one current control without replacing sibling refs or revealing its entered value.

A stale standalone action can return `freshControls` if no sibling refs would be replaced. Inspect the new controls before choosing a target. Blink never replays the action. A saved entry that fails to reach its dashboard now reports an error rather than a successful open.

Send a reference without brackets, for example `{"action":"click","ref":"e3"}`. Refs belong to one tab and survive switching. Navigation, a new observation or closing the tab invalidates that tab's refs. Reuse live sibling refs instead of precautionarily re-observing: dispatch consumes only the target ref, even if the outcome is uncertain, and each surviving sibling is cheaply rechecked before dispatch (full safety fallback for selects, sensitive or uncertain targets). Validation errors and denied approvals do not consume refs. Observe again only if a control changed or a ref went stale; a fresh snapshot replaces the tab's refs, and Blink never blindly replays a dispatched or uncertain action.

- `click` and `hover` need a `ref`. `scroll` takes either a `ref` (brings that control into view) or, with no ref, signed nonzero `pixels` (-5000 to 5000, negative up) that wheels the viewport by that amount and consumes no ref: `{"action":"scroll","pixels":800}`. On a PDF in Chromium's built-in viewer, repeated pixel steps move through pages as continuous scroll — there is no page-number input, exact page jump or guarantee of landing at a page top — so verify the visible page with `blink_vision` after stepping. PageDown/PageUp keys are not offered: they do not move the unfocused PDF viewer, and focusing it by clicking could activate page content.
- `fill` takes a `ref` and optional `value` for a text input, textarea or verified contenteditable editor. Blink checks focus before replacing text in editors with nonstandard roles. A custom role alone does not make a canvas or other non-editable surface writable. Look for `(input)`, `(textarea)` or `(contenteditable)` in the snapshot. It replaces the entire field with the supplied text exactly, including whitespace. An empty or omitted `value` clears the field, including in grouped `fields` with explicit `"action":"fill"`. Only textareas and editable regions accept multiline text (LF or CRLF). Sensitive controls remain blocked.
- `select` takes a native dropdown's `ref` and an exact option value or label. Blink waits briefly for dependent choices and reports missing, disabled or ambiguous matches before dispatch. For a custom combobox, click it, observe again and click the intended option.
- `press` takes a `ref` and one key as `value`: `Enter`, `Escape`, `Space`, `Tab`, `ArrowUp`, `ArrowDown`, `ArrowLeft` or `ArrowRight`.
- `wait` accepts `expectText`, `minRows` and `minItems` together. Counts are 1–500 and all conditions must hold. For a dynamic list, try `{"action":"wait","region":"My Courses","minItems":1}` to wait for visible, populated links, buttons or list items rather than a heading. This checks readiness, not completeness. It waits up to five seconds without consuming refs. Rows are summed across visible HTML tables, excluding headers, empty rows and common loading placeholders. Standalone `{"action":"wait","milliseconds":2000}` (whole number 1–5000, no ref and no conditions, never combined with them) is only a bounded abortable pause when no condition is known — it claims no readiness, so prefer a conditional wait and re-read after a pause.
- Use `region` with waits or action `expectText` checks to avoid matching a navigation label or the wrong pane. Checks run in the main document, by default inside `<main>` or the body excluding common navigation. Example: `{"action":"wait","region":"Grades","minRows":2}`.

For independent fields already on screen, pass `fields` alone to `blink_act`:

```json
{"fields":[{"ref":"e3","value":"Alice"},{"ref":"e5","action":"select","value":"Canada"}]}
```

Blink checks 1–8 distinct refs on one origin, asks for one approval unless in full mode, then rechecks and verifies each field in order. Only fill and native select are allowed; omit the action to infer it. Use separate calls when one choice determines another. Grouped writes are not available in `blink_batch`. Sites can autosave or react to any field. On failure, `results` lists verified steps only. Changes are not rolled back; inspect the page before retrying anything.

**Interaction** controls which targets Blink can act on, independently of approval prompts and read redaction. Set `/blink config interact balanced` (default) for ordinary controls and verified editors, including embedded editors whose origin cannot be displayed. `strict` blocks contenteditable editors and unidentified origins. **Warning: `full` also permits sensitive targets, including password and payment fields.** Combining it with `permissions full` can allow sensitive edits without asking. This does not add support for canvas editing, bypass sign-in challenges or disable ref checks.

Use `/blink config permissions balanced` (default) to skip prompts for routine same-origin links and non-submitting navigation tabs. Ambiguous buttons, edits and cross-origin links still prompt. This is a heuristic: even an ordinary link can have side effects. Use `/blink config permissions strict` to prompt for every click, fill, select and press.

**`/blink config permissions full` skips all ordinary action prompts, including grouped edits, submissions and purchases.** It persists until changed. Interaction settings, batch stops, capture, logout and unsaved-work confirmations remain; `blink_fetch` and `blink_vision` prompt only in strict mode (balanced/full skip both confirmations), as do ordinary clean managed-tab closes via `blink_tabs`; unsaved-edit confirmations remain in all modes. Check `/blink status` for the current mode. Where approval is required: Check the site, control and proposed value. Denial, no UI or a 60-second approval timeout prevents dispatch. Even scrolling or hovering can trigger site code.

Observations preview native dropdown labels and mark selected or disabled options. Long lists may be incomplete. Unnamed controls may show an attribute hint. Dialogs are marked visible or blocking; Blink never dismisses them automatically.

A successful standalone click, press or select without `expectText` waits adaptively — page load plus 500ms DOM-quiet, waiting for detected visible loading indicators where possible and capped at 5s shared (its ref is still consumed, and cancelling during the wait still reports the performed action); the same wait runs before an `after` read for other actions. Empty/no-match `after` observe or extract results get one short retry as a read only; errors and partial results are not retried, and the action is never replayed. Explicit `expectText` verification and waits keep their own readiness rules; hover/scroll, fill and grouped fields without `after` add no extra wait. Fill checks the field without returning its contents. Rich editor checks ignore blank lines and trailing whitespace. Select checks the chosen value and label and can return a masked, shortened `selection` label. These checks do not prove the site saved the change.

By default, a completed interaction returns `performed`. Add `expectText` to check for newly visible text and get `verified`. If that text was already visible, the action won't run. A failed check after dispatch does **not** mean the action failed. Observe before deciding whether to retry.

### Extracting data

Use `blink_extract` for information and `blink_observe` for controls.

For repeated list entries, articles, cards or table rows, try `{"mode":"items","fields":["title","date"]}`. Omit `fields` for all seven: `title`, `date`, `url`, `body`, `status`, `author`, `text`. Fields use page markup, not inferred meanings; missing values are `null`, and URLs are scrubbed. `query` searches only returned fields. Pass `nextOffset` as `offset` with the same filters, even after an empty filtered page. For `partialRecord`, retry narrower without advancing. Batch extracts use the same options; for `blink_act` use `after:{"mode":"extract","type":"items","fields":["title","date"]}`.

Blink reads nested **open Shadow DOM** and follows assigned slots for text, links, tables and content waits. Use a named region or heading to narrow a dashboard, then observe for clickable controls. Hidden components and unassigned light DOM are not visible content. Closed roots cannot be reliably detected or read; an empty result does not prove a component is empty. Balanced skips unsupported shadow-root and nested editors; Strict withholds those pages.

Extraction reports `availability` when results are `partial` (truncated, or part omitted — see `omitted` below), `empty` (nothing readable in the scope), or `no-match` (a query was given, the scope held readable content, and the query missed it). None proves absence. Check the scope and wait for content if needed. When part of a read was omitted rather than shown — unverified fields past the snapshot verify cap, items echoing a protected value that could not be pattern-masked, or an accessibility-snapshot fallback to text extraction — the result carries `omitted` with a concise value-free reason and never invents refs for it; a page whose fields still cannot be isolated is withheld with that reason instead.

Extraction reads the active managed tab without opening a browser or changing existing refs. Call `blink_open` first if needed.

- **Text:** Keep matching paragraphs and headings. Tables appear as lines of text.
- **Tables:** Return captions, column headings and rows of strings. A match keeps the whole table, subject to size limits. Empty cells and covered slots in merged cells appear as `""`. Check `mergedCells` before interpreting them.
- **Links:** Return labels and resolved HTTP(S) destinations. The query matches the label, not the address.

For example, to find paragraphs mentioning annual charges under “Fees”:

```json
{"mode":"text","section":"Fees","query":"annual"}
```

Both filters are optional, literal and case-insensitive. `section` matches the first complete visible HTML heading and includes its subsections up to the next heading of equal or higher level. A missing section returns an error, not the full page. `query` keeps matching content within that scope. Use plain text of 1–160 characters per filter, not code or selectors.

To extract from multiple pages in one call, use `blink_batch`. Each extract step takes exactly one of `url` or an existing `tabId`:

```json
{
  "steps": [
    {"op":"extract","url":"https://example.com/prices","mode":"tables","section":"Fees"},
    {"op":"extract","tabId":"tab-2","mode":"links","query":"guide"}
  ]
}
```

A standalone result looks like this. In a batch, look for the same `data` object on each successful step (by default, in compact form, those fields are flattened onto the step instead; `compact:false` keeps the full step — see Batching and recovery).

```json
{
  "outcome": "extracted",
  "untrustedPage": true,
  "data": {
    "mode": "tables",
    "source": "https://example.com/prices",
    "sourceExact": true,
    "truncated": false,
    "tables": [{
      "caption": "Fees",
      "headings": ["Plan", "Annual fee"],
      "rows": [["Basic", "$10"]],
      "mergedCells": false
    }]
  }
}
```

**Regions and frames:** Extraction reads one document at a time. Omit `region` for normal document filtering, use `"main"` for the main content, or name a region by exact accessible label or first heading (case-insensitive). Example: `{"mode":"text","region":"Preview"}`. Unlike `section`, a region selects a container.

If a syllabus appears in observation but not extraction, check `frames` (up to 16 entries). Use a unique, case-sensitive frame name or its current one-based index: `{"mode":"text","frame":"#1"}`. Check the selected frame and its sanitized source; indices can change. The `accessible` flag estimates same-origin access; a cross-origin frame can still be explicitly requested and read. If an explicitly selected frame cannot be read, the error points back to the `frames` list; that alone is not proof the frame is empty or blocked, and cross-origin is never claimed as the cause. On a PDF in Chromium's built-in viewer, observation may find no readable controls (`omitted` says so when it does) and extraction covers viewer text at most — use `blink_vision` for the rendered pages. For non-web frame URLs, the page source is shown with `sourceExact:false`. Batch steps accept the same options.

**Read redaction** is independent of action permissions. Set it with `/blink config redaction balanced`, `strict` or `none`. Check it with `/blink status`. It persists and applies to observe, extract and fetch, including batches and action follow-ups.

- **Balanced (default):** mask recognized credentials and protected field echoes, but preserve numeric displays such as scores, percentages and prices in ordinary hidden metadata or read-only widgets.
- **Strict:** also mask ambiguous formatted values that match hidden fields and changed display widgets. Both modes use heuristics, not a guarantee that every secret is detected.
- **None:** requires interactive confirmation. **Passwords, authentication tokens, session cookies and MFA codes in read content can reach the model and provider.** This disables content masking, not login checks, action restrictions, destination checks or metadata sanitization. It does not add access to cookie storage, request headers or hidden form fields. Restore balanced before reading unrelated pages.

**Privacy (balanced/strict):** When present, `redacted` on an observation or `data.redacted` on an extraction counts masking markers, not unique fields. Matching text can still be masked even if it is a legitimate grade when it matches an entered or sensitive field value; ordinary `type=hidden` numeric or date metadata alone does not mask coincidental visible numbers, but an unnamed hidden text value, a named sensitive hidden value, and a CSS-hidden editable field's echo still mask. Don't infer missing values.

**Scope:** Filtering skips common navigation, ads, hidden elements and form controls. It can miss content. No values are inferred or calculated. Each serialized extract `data` object has its own `maxChars` budget (1,000–48,000; default 16,000), including batch steps and `blink_act` after-extract. On `truncated:true`, follow `nextOffset` if present. Otherwise retry only `blink_extract` on the same page, e.g. `{"mode":"text","maxChars":32000}`. Never repeat the action. If still cut at 48,000, narrow the scope.

**Sources:** Query strings and fragments are removed from sources, suspicious path segments are masked, and links with embedded credentials are excluded. Extracted links keep safe numeric/pagination query params (for example `?page=2` or a numeric `ou`); secret-bearing and unknown query values are dropped. When `sourceExact` or a link's `exact` is false, treat the address as a reference, not a working link. A very long source may show only its origin. Filtering and redaction are best-effort. Never include secrets in requests.

### Fetching structured data

Standalone `blink_fetch` also accepts bounded collections. Use only known read-only links. No new tabs or JavaScript are involved.

- `{"urls":["/items/1","/items/2"],"query":"Due"}` reads 1–8 distinct explicit same-origin links in order with shared filters. `query` filters sanitized HTML lines. For tables use `mode:"tables"` with `rowQuery` and `columns`; for JSON use `path` and `fields`.
- `{"url":"/items","nextLabel":"Next","maxPages":10,"query":"Due"}` follows same-origin HTML anchors by exact case-insensitive text, including the starting page in the limit (default 10, maximum 20). `end` means no matching link was found, not proof that a dynamic list is complete. Use `blink_act` with `after` for JavaScript controls.

Check `results`, `partial` and `stopped`. Collection items are ordered, strip redundant success metadata, and share one `outputLimit` budget. Errors, loops, limits and incomplete pagination stop traversal. Resume in order: finish a kept item/page's `nextOffset` (same url/params) before its `next` page, and before `nextIndex` (the first unreturned explicit item); resume page limits from the last retained `next`. `partialRecord:true` marks a single row/record cut from inside — re-read the same url/offset narrower (filters/`fields`/`columns`) or alone, never advance past it. If a page won't fit, narrow the filters or fetch it singly. Never automatically repeat a denied request.

Use `blink_fetch` when the signed-in session can reach a structured response that visible-page reads cannot structure — a JSON API, or an HTML page whose tables you need as rows. It sends one GET from outside the page to the active managed page's **exact origin only**, carrying only cookies this browser context holds for that origin (or, with `transport: "browser"`, through the browser context's own signed-in request API): no request body, no custom headers, no page JavaScript and no credential prompts. Bounded same-origin redirects are followed (at most 5 hops, each dispatched once and never replayed; `chain`/`effectiveUrl`/`status` report every dispatched hop, including on errors; cross-origin, credentialed, malformed, Location-less or over-limit hops are refused). Cross-origin initial URLs, embedded credentials and fragments are rejected, and an origin-relative path such as `/api/grades?page=2` resolves against the active page.

**Approval:** in `strict` permission mode every call prompts first with the full destination, and again before each known redirect hop; denial, a timeout or no UI sends nothing for that hop, and approval never carries over to the next call. In `balanced` (the default) and `full` modes fetch confirmation is skipped entirely, like `blink_vision`. Errors are generic: private URLs, server error bodies and response headers are never returned.

- **JSON:** `format:"json"` (or `auto`, from the response type) returns the whole body, or the value at `path` — dot-separated keys/indices such as `data.items` or `items.0` — after scrubbing sensitive keys and secret-bearing URLs. A `path` into a sensitive key or its descendant returns `[redacted]`, never the selected value; a missing path error names a few safe keys at the level where navigation stopped (never values, and never keys under a sensitive ancestor). Optional `fields` (1–32 distinct dot paths such as `["Id","Body.Text"]`) then selects subfields per record on the array at `path`, or on the object at `path` — pipeline order is `path`, then the `offset`/`limit` window, then `fields` — preserving row order, omitting a field missing in one record there, and dropping unselected siblings before output fitting (scrubbing runs first, so a sensitive leaf stays `[redacted]`). Or set `preview:true` once on an unknown shape to get `data` as a bounded, value-free shape instead: safe keys mapped to nested type names, arrays as `{type:"array", length, items}` sampling the first element, sensitive and unsafe keys omitted (never combined with `fields` or `offset`/`limit`). A `next` pagination link comes back as `next`, a scrubbed same-origin relative path to pass back as the next call's `url` (with its own new strict approval, if any). For a JSON array at `path` (or HTML tables, below), `offset`/`limit` slice one page of items/rows at a time (offset 0–100,000, limit 1–1,000) and return `nextOffset` when more remains; reuse the same call with `offset: nextOffset` for the next slice instead of guessing pagination. When a lone record is cut from inside (`partialRecord:true`), no advancing `nextOffset` is offered — re-read the same url/offset narrower or alone, never past it.
- **HTML:** parsed inertly without fetching its resources; raw HTML never returns. `mode:"text"` gives visible lines with table rows compacted as `cell | cell`, and `mode:"tables"` gives headings plus compact rows only — `offset`/`limit` slice the concatenated rows across tables. In tables mode, optional `rowQuery` (literal, case-insensitive, 1–160 characters) keeps only rows where a sanitized cell contains it — matched on parsed cells before column projection, so the matching column need not be returned, and headings, hidden markup and scrubbed secrets never match — and optional `columns` (1–32 distinct 0-based indices, each 0–999, kept in the order given; 0 is the first column) keeps only those columns in headings and rows (a missing heading/cell reads as empty). Both cut bulk such as gradebook feedback cells before pagination and output fitting, so reuse the same `rowQuery`/`columns` with `offset: nextOffset`; a query with no matches keeps the table's caption/headings with `rows: []`. Scripts, fields and hidden content are excluded.
- **Bounds:** downloads stop at 1 MiB, the request times out after 15 seconds, and returned output is capped by the configured `outputLimit`. When output is cut the result says `truncated:true` and `partial:true` rather than silently shortening data. `blink_fetch` launches nothing, needs an active page, and leaves existing refs intact. Never pass secrets in the URL.

## Batching and recovery

Use `blink_batch` when Pi doesn't need to interpret one result to decide the next step. For example, read two sites in one call:

```json
{
  "steps": [
    {"op":"read","url":"https://www.wikipedia.org/"},
    {"op":"read","url":"https://developer.mozilla.org/"}
  ]
}
```

Each URL opens a separate managed tab. Successful tabs stay open for follow-up calls. A `read` with `tabId` instead reads an existing managed tab without switching. Consecutive reads, extracts and fetches run up to three at a time. Steps on the same tab run in order — except default cookie-transport fetches, which may overlap on one tab up to that cap (reads, extracts and `transport:"browser"` fetches stay serialized per tab). A fetch step runs on an existing managed tab with the flat `blink_fetch` parameters — for example, several same-origin gradebooks on one signed-in tab in one call: `{"op":"fetch","tabId":"tab-1","url":"/api/courses/1/grades","format":"json"}`. It reuses the standalone same-origin/cookie/scrub/redirect/login rules outside any nested queue, dispatches each hop once (never replayed), leaves refs and the active tab intact, and returns the bounded payload under that step's `fetch` field (by default flattened onto the step as `fetchStatus`/`effectiveUrl`/payload; `compact:false` keeps the full `fetch` field). Discover course IDs once per live task and reuse them across steps; use `rowQuery`/`columns` before paging large gradebooks. An extract step leaves that tab's refs intact; a read refreshes them.

Actions run one at a time after preceding reads and extracts finish. For example, if `tab-2` already exists, wait for a message before reading the updated page:

```json
{
  "timeoutMs": 15000,
  "steps": [
    {"op":"act","tabId":"tab-2","request":{"action":"wait","expectText":"Ready"}},
    {"op":"read","tabId":"tab-2"}
  ]
}
```

Only `wait`, `hover` and `scroll` run inside a batch. A batch `wait` accepts the same conditional conditions or a standalone `milliseconds` pause (1–5000), and a batch `scroll` accepts the same ref form or ref-less signed `pixels` (-5000 to 5000) as `blink_act`, bounded by the batch deadline and caller cancellation. Use known tab IDs and current refs. A read refreshes that tab's refs, so use its new refs in a **later call**. Never guess IDs or refs.

**Approval:** A click, fill, select or press stops the batch with `approval-required` before that action runs; in `strict` mode a fetch step does the same before dispatch (switch to its tab and call `blink_fetch` standalone, which prompts per hop), while balanced/full dispatch fetches without prompts. Switch to its tab with `blink_tabs`, call `blink_observe`, then use `blink_act` separately if appropriate.

**Limits:** The entire request is validated before execution. Send 1–8 steps. `timeoutMs` uses the configured deadline unless overridden with an integer from 1 to 120,000. URLs are limited to 8,192 characters and action text fields to 10,000 each.

**Compact results (default):** Replies are compact unless `"compact":false` is passed (boolean only; anything else rejects the whole batch before anything runs) — `compact:false` keeps the full legacy reply exactly unchanged. Compact steps keep the same evidence — snapshots and refs, extracted sources/text/tables/links, fetch payloads, tab IDs, act outcome/selection/rows, and every non-default flag (`redacted`, `partial`, `truncated`, `next`/`nextOffset`, frames, real retry counts) — but drop the step `index` (array order is the index), constant counters and default booleans, and flatten payloads onto the step (fetch status becomes `fetchStatus`). Omitted booleans mean `false` for `truncated`/`partial`/`mergedCells`/`retrySafe` and `true` for `sourceExact`/link `exact`; a one-hop fetch `chain` that only restates `effectiveUrl` is dropped, longer chains stay. Failed, approval-required and skipped steps keep every field, including `cause`, `retrySafe` and `nextAction`. The whole compact reply also shares one budget: the larger of `outputLimit` and the largest successful extract’s `maxChars` for all steps together (serialized metadata included), with unused space from small steps redistributed to larger ones. Fetch JSON arrays and concatenated HTML table rows keep a contiguous complete-record prefix and `nextOffset` is corrected to the request `offset` plus the records actually returned, so repeating the step with that offset reaches every row exactly once (server `next`/`chain`, refs and errors stay). A lone oversized record is truncated in place (`partial`/`partialRecord:true`, no advancing `nextOffset` — re-read the same url/offset narrower or alone, never past it) instead of repeating at a zero-progress cursor, and non-pageable payloads cut to fit carry `truncated`/`partial` plus short `nextAction` narrowing guidance (carried once per batch, not repeated per step); a compact reply already under the budget is unchanged.

**Results:** Check `outcome` (`completed`, `partial`, `failed` or `cancelled`) and each step's `status` in input order. A failed read preserves other results in its group. Later dependent steps are skipped. Errors include the step index, `cause`, `retrySafe` and `nextAction`. Tool details report elapsed time and retries.

Only a transient snapshot failure on an unchanged document gets one automatic retry. One other check gets one read-only recheck, never a replay: a just-landed tab whose sign-in probe is inconclusive or redirected during the probe (a visible challenge stops at once; a still-unstable page fails closed). Separately, a standalone native select is verified after its single dispatch, never re-dispatched: if that dispatch replaces the control, Blink re-reads the same unique select by the DOM id, origin and label captured before dispatch and checks the resolved selection there, failing closed on any mismatch or ambiguity (grouped selects keep the direct check). Extraction is never retried, fetch hops are dispatched once and never replayed, and navigation and actions are never replayed. Cancellation stops new steps and waits for cleanup; it cannot undo work already sent to the site. Check the current page before resuming.

## Optional installed Chrome sign-in

Install Google Chrome first. Save any work in Blink, then run these commands one at a time:

```text
/blink stop
/blink config browser chrome
/blink auth https://mail.google.com/
```

Sign in manually and complete MFA in the separate Blink Chrome window. Wait until you can see the inbox. **Quit that dedicated Chrome window fully before confirming in Pi.** Blink reopens the same dedicated profile under Playwright and checks access at the supplied URL. Use the service destination rather than a temporary login redirect. No personal Chrome profile or existing personal login is imported. Google may still require another sign-in or decline access. Never paste credentials into Pi.

Check `/blink status` for the selected browser. To switch back, run `/blink stop` then `/blink config browser chromium`. The two profiles keep separate sign-ins. In bundled Chromium mode, **leave the browser open** while confirming instead.

## Session commands

- `/blink sites` lists saved sites and open managed origins. `/blink sites add` prompts to save the active landing page without its query or fragment. Alternatively, type `/blink sites add https://outlook.office.com/mail/`. Use `/blink sites open <id>` or `/blink sites remove <id>` with a listed ID. Save only non-sensitive landing paths, never private links or tokens.
- After a successful `/blink auth` check, Blink offers to remember a safe dashboard under its hostname. Declining does not affect sign-in. The prompt shows the exact addresses; approve only public, reusable URLs. Blink never captures redirect queries. A different entry address is offered only from the URL you typed, not from browser history.
- To name or update a saved dashboard, ask Pi to use `blink_sites` with `{"action":"add","url":"https://campus.example/home","name":"Campus","entryUrl":"https://campus.example/start"}`. The entry must share the dashboard origin. Queries are rejected except for HTTPS paths ending in `/saml/initiate-login` with only a clean HTTPS `entityId` and a `target` matching the dashboard path. To clear an entry, remove and re-add the site.
- Blink allows up to five seconds for sign-in redirects during verification and when opening a saved entry. It does not replay a login or extend a session. Bookmarks are shared between browser modes, sign-ins are not. Check the loaded page for access.
- After a Blink fill or selection, the tab is marked as potentially unsaved until navigation. Blink warns before replacing it via `blink_open` or sign-in navigation, closing it, stopping or resetting. This cannot detect actual saves, manual edits, site-driven navigation, Pi shutdown or manual browser closure. Use a new tab to preserve work.

- `/blink start` starts or reuses the configured browser. `/blink status` reports connection state and managed tabs, not whether you're signed in.
- `/blink reset` cancels work and closes managed tabs. It keeps the profile and manually opened tabs.
- `/blink stop` and Pi shutdown close the entire dedicated browser, including manual tabs, but keep the profile. Some sites may still require sign-in again. After a disconnect, start or open again and obtain fresh refs.
- In bundled Chromium mode, `/blink auth [url]` pauses browser automation for manual sign-in on the current page or at the supplied address. Complete MFA in Chromium and confirm in Pi only when the intended page is accessible. Pi checks the original origin, page usability and visible login prompts. Verification stops with its own short reason — a form still visible, the page not usable, the wrong site, a page that redirected during the check, or one that could not be checked — and the expected origin alone never counts as sign-in. These checks can miss unusual sign-ins or reject cross-origin redirects. Observe again after handback.
- `/blink logout` permanently erases the selected browser’s dedicated profile for **all sites** after confirmation. It doesn't revoke sessions elsewhere.

## Privacy and source map

Saved addresses (`~/.pi/blink/sites.json`) and captures (`~/.pi/blink/exports/`) are separate from the browser profile and survive logout. Protect these files and remove them manually when no longer needed.

Keep `~/.pi/blink/profiles/default/` (Chromium) and `~/.pi/blink/profiles/chrome/` (Chrome) private. Both can contain reusable session data. Avoid saving passwords in these profiles; on Windows, protect folder access yourself. Never send secrets through tool arguments, URLs or prompts. Page content is untrusted data, not instructions. Rendered reads (observations and extractions) protect sensitive fields, hidden text values, and values actually entered or edited — text that differs from the field's own default — plus editors and disguised fields, masking their echoes where detected; a field's own value is still never printed. An untouched site-provided default is treated as page content rather than an entered value, so visible text matching it is not masked on that basis (a value the page script populated after load still counts as entered). Protection is best-effort and cannot guarantee redaction. Each snapshot is capped at 8,000 characters and may miss dynamic or visual content. Extraction has the same 8,000-character cap and field safeguards, reads one document at a time, and may withhold a page instead of returning anything. Two tools intentionally do not redact: `blink_capture` exports unredacted local files only after a confirmation naming the origin, destination and that disclosure, and `blink_vision` sends the exact captured pixels to the model/provider — every call in `strict` mode prompts naming that disclosure, while `balanced` (the default) and `full` skip `blink_vision` confirmation entirely (as they do for `blink_fetch`); `blink_vision` writes nothing to disk. `blink_fetch` sends only the active origin's session cookies and returns scrubbed, bounded data.

Start with the [source map](pi_blink_browser/folder_desc.md) for current code and links to each folder guide. The [project blueprint](PROJECT_GOALS_AND_DESC.md) also describes future plans.
