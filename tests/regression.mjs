/**
 * Purpose: Catch regressions in settings, measurements and extraction privacy.
 * Role: Exercise the extension registered with Pi, not a second implementation.
 * Flow: Isolate the profile, exercise commands and local fixtures, then shut down and remove the temporary home.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inflateSync } from "node:zlib";

const home = await mkdtemp(join(tmpdir(), "blink-check-"));
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(homedir(), home);
// Seed a legacy saved config with no headless or cleanup key (every present value at
// its default) before the extension's first config load: both settings must use their
// defaults without rewriting this file until a save.
await mkdir(join(home, ".pi", "blink"), { recursive: true });
await writeFile(join(home, ".pi", "blink", "config.json"),
	`${JSON.stringify({ concurrency: 3, batchTimeoutMs: 30000, outputLimit: 8000, browser: "chromium", permissions: "balanced" }, null, 2)}\n`);
let extension;
let server;
const emit = async (name, event = {}) => {
	for (const handler of extension.handlers.get(name) ?? []) await handler(event, {});
};
after(async () => {
	try {
		if (extension) await emit("session_shutdown", { reason: "quit" });
	} finally {
		server?.closeAllConnections();
		server?.close();
		await rm(home, { recursive: true, force: true, maxRetries: 5 });
	}
});

const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const loader = new DefaultResourceLoader({
	cwd: process.cwd(), agentDir: join(home, ".pi", "agent"),
	// Installed local package (as `pi install <path>` records it), not a temporary
	// extension/skill path: package discovery must expose the extension and skill.
	settingsManager: SettingsManager.inMemory({ packages: [process.cwd()] }, { projectTrusted: false }),
	noThemes: true, noPromptTemplates: true, noContextFiles: true,
});
await loader.reload();
const loaded = loader.getExtensions();
assert.deepEqual(loaded.errors, []);
[extension] = loaded.extensions;
assert.ok(extension?.tools.has("blink_open"), "installed package must expose blink_open");
const { skills, diagnostics } = loader.getSkills();
assert.deepEqual(diagnostics.filter(diagnostic => diagnostic.type === "error"), []);
assert.equal(skills.length, 1, "installed package must expose exactly one skill");
assert.equal(skills[0].name, "pi-blink");
assert.equal(skills[0].disableModelInvocation, false, "pi-blink skill must be model-invocable");
assert.ok(skills[0].filePath.replaceAll("\\", "/").endsWith("/skills/pi-blink/SKILL.md"),
	`pi-blink skill must come from skills/pi-blink/SKILL.md, got ${skills[0].filePath}`);

async function command(subcommand, args = "") {
	const messages = [];
	await extension.commands.get("blink").handler([subcommand, args].filter(Boolean).join(" "), { ui: { notify: text => messages.push(text) } });
	return messages.join("\n");
}
async function call(toolName, params, ctx) {
	// Default to an interactive Pi UI that approves confirmations, as a real user at
	// the keyboard would for the non-denial paths; denial paths pass their own ctx.
	const reply = await extension.tools.get(toolName).definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, ctx ?? {
		hasUI: true,
		ui: { confirm: async () => true },
	});
	assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER/i);
	return JSON.parse(reply.content[0].text);
}

test("only /blink is registered and cancelling its menu is inert", async () => {
	assert.deepEqual([...extension.commands.keys()], ["blink"]);
	let selections = 0;
	const messages = [];
	await extension.commands.get("blink").handler("", {
		hasUI: true,
		ui: {
			select: async () => { selections++; return undefined; },
			notify: text => messages.push(text),
		},
	});
	assert.equal(selections, 1);
	assert.deepEqual(messages, []);
});

test("Blink menu and typed commands share status and advanced settings", async () => {
	for (const [name, choices] of [
		["status", ["Session status"]],
		["config", ["Settings", "Advanced", "Show all settings"]],
	]) {
		const messages = [];
		await extension.commands.get("blink").handler("", {
			hasUI: true,
			ui: {
				select: async (_, options) => {
					const choice = choices.shift();
					assert.ok(options.includes(choice));
					return choice;
				},
				notify: text => messages.push(text),
			},
		});
		assert.equal(choices.length, 0);
		assert.equal(messages.join("\n"), await command(name));
	}
});

// Model events are synthetic. Browser tests below exercise the real registered tools.
test("overlapping calls count once in elapsed time, and unrelated runs preserve the report", async t => {
	let now = 100;
	t.mock.method(performance, "now", () => now);
	await emit("agent_start");
	await emit("turn_start");
	await emit("message_end", { message: { role: "assistant", usage: { input: 23, output: 8 } } });
	const batch = { toolName: "blink_batch", toolCallId: "b" };
	const read = { toolName: "blink_observe", toolCallId: "r" };
	const result = data => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
	await emit("tool_execution_start", batch);
	now += 15;
	await emit("tool_execution_start", read);
	now += 25;
	const partial = result({ outcome: "partial", steps: [{ status: "ok" }, { status: "approval-required" }, { status: "skipped" }] });
	await emit("tool_execution_end", { ...batch, result: { ...partial, details: { retries: 1 } } });
	now += 10;
	await emit("tool_execution_end", { ...read, result: result({ snapshot: "PRIVATE_MARKER" }) });
	await emit("agent_settled", { aborted: false });
	const report = await command("metrics");
	assert.match(report, /Blink tools: 50 ms/);
	assert.match(report, /Model turns: 1 .*Blink calls: 2/);
	assert.match(report, /partial/);
	assert.match(report, /approval-required=1 skipped=1 retries=1/);
	assert.match(report, /input=23 output=8/);
	assert.match(report, /response time \(ms\): unknown/);
	assert.doesNotMatch(report, /PRIVATE_MARKER/);
	await emit("agent_start");
	await emit("agent_settled", { aborted: false });
	assert.equal(await command("metrics"), report);
	await emit("agent_start");
	for (const [toolName, data] of [
		["blink_sites", { sites: [{ url: "https://private.example/" }] }],
		["blink_capture", { error: "Page withheld: PRIVATE_MARKER" }],
		["blink_batch", { steps: [{ status: "failed", cause: "Sign-in required PRIVATE_MARKER" },
			{ status: "ok", data: { availability: "partial", text: "PRIVATE_MARKER" } }] }],
	]) {
		const event = { toolName, toolCallId: toolName };
		await emit("tool_execution_start", event);
		await emit("tool_execution_end", { ...event, result: result(data) });
	}
	await emit("agent_settled", { aborted: false });
	const diagnostics = await command("status", "diagnostics");
	assert.match(diagnostics, /calls=3 failed=2/);
	assert.match(diagnostics, /privacy=1, access=1, truncated=1/);
	assert.doesNotMatch(diagnostics, /PRIVATE_MARKER|private\.example/);
	assert.doesNotMatch(await command("status"), /Signals:/);
	await emit("session_start");
	assert.match(await command("status", "diagnostics"), /No Blink run/);
	assert.match(await command("metrics"), /No Blink run/);
});

// Synthetic registered-tool metadata: exactly the eleven blink_* tools exist (no
// arbitrary-JS/eval tool), browser-touching ones are sequential, and the guidance
// Pi puts in the system prompt names sibling-ref reuse for act/observe.
test("registered tool set has no arbitrary JS tool and blink_act/blink_observe guidelines require sibling reuse", () => {
	const expected = ["blink_act", "blink_batch", "blink_capture", "blink_extract", "blink_fetch", "blink_observe", "blink_open", "blink_ping", "blink_sites", "blink_tabs", "blink_vision"];
	assert.deepEqual([...extension.tools.keys()].sort(), expected);
	for (const name of expected) {
		assert.doesNotMatch(name, /eval|script|javascript/i, name);
		if (name !== "blink_ping") assert.equal(extension.tools.get(name).definition.executionMode, "sequential", name);
	}
	for (const name of ["blink_act", "blink_observe"]) {
		const guidelines = extension.tools.get(name).definition.promptGuidelines ?? [];
		assert.ok(guidelines.length >= 1, `${name} needs promptGuidelines`);
		assert.ok(guidelines.every(guideline => guideline.includes(name)), `${name} guidelines must name the tool`);
	}
	assert.match(extension.tools.get("blink_act").definition.promptGuidelines.join("\n"), /consumes only its own ref/);
	assert.match(extension.tools.get("blink_act").definition.promptGuidelines.join("\n"), /denied approvals preserve refs/);
	assert.match(extension.tools.get("blink_observe").definition.promptGuidelines.join("\n"), /replaces that tab's refs/);
	assert.match(extension.tools.get("blink_observe").definition.promptGuidelines.join("\n"), /blink_observe query, not a large/);
	// The cleanup policy is explained where the model decides tab cleanup, and the
	// list results carrying it (asserted in the settings test below) need no extra call.
	assert.match(extension.tools.get("blink_tabs").definition.description, /cleanup: dashboard\|close\|keep/);
	assert.match((extension.tools.get("blink_tabs").definition.promptGuidelines ?? []).join("\n"), /blink_tabs list/);
	assert.match((extension.tools.get("blink_tabs").definition.promptGuidelines ?? []).join("\n"), /dashboard\|close\|keep/);
	assert.match(extension.tools.get("blink_sites").definition.promptGuidelines.join("\n"), /cleanup policy \(dashboard\|close\|keep\)/);
});

test("bounded settings apply to local extraction, preserve refs and reject invalid batches before navigation, plus sibling refs, multiline editors and replaced controls", async () => {
	const file = join(home, ".pi", "blink", "config.json");
	// Legacy default: the seeded config has no cleanup key, yet config/status display
	// and both list results already report dashboard, and reading does not rewrite it.
	assert.equal("cleanup" in JSON.parse(await readFile(file, "utf8")), false, "seeded legacy config has no cleanup key");
	assert.equal("headless" in JSON.parse(await readFile(file, "utf8")), false, "seeded legacy config has no headless key");
	assert.match(await command("config"), /headless: true/);
	const legacyConfig = await readFile(file, "utf8");
	assert.match(await command("config", "headless yes"), /Usage:/);
	assert.equal(await readFile(file, "utf8"), legacyConfig, "invalid headless setting leaves the legacy file unchanged");
	assert.match(await command("config"), /headless: true/);
	assert.match(await command("config"), /cleanup: dashboard/);
	assert.match(await command("status"), /Cleanup: dashboard/);
	assert.equal((await call("blink_tabs", { action: "list" })).cleanup, "dashboard");
	assert.equal((await call("blink_sites", { action: "list" })).cleanup, "dashboard");
	assert.equal("cleanup" in JSON.parse(await readFile(file, "utf8")), false, "legacy default is not rewritten until a save");
	// Simulate first launch after checking the legacy file. Only the temporary home is affected.
	await rename(file, file + ".legacy");
	const choices = ["Bundled Chromium (recommended)", "Save and customize", "close", undefined];
	let renders = 0;
	await extension.commands.get("blink").handler("", {
		mode: "tui", hasUI: true,
		ui: {
			select: async (_, options) => {
				const value = choices.shift();
				if (value) assert.ok(options.includes(value));
				return value;
			},
			custom: factory => new Promise(resolve => {
				const view = factory({ requestRender() {} }, { fg: (_, text) => text }, { matches: (key, action) => action === `tui.select.${key}` }, resolve);
				assert.ok(view.render(16).every(line => line.length <= 16));
				if (++renders === 1) {
					view.handleInput("down");
					assert.match(view.render(80).join("\n"), /> Tab cleanup +dashboard/);
					view.handleInput("confirm");
				} else {
					assert.match(view.render(80).join("\n"), /> Tab cleanup +close/);
					view.handleInput("cancel");
				}
			}),
			notify: () => {},
		},
	});
	assert.equal(renders, 2);
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "close");
	await command("config", "cleanup dashboard");
	await command("config", "outputLimit 1000");
	await command("config", "outputLimit 999");
	assert.equal(JSON.parse(await readFile(file, "utf8")).outputLimit, 1000);
	let hits = 0;
	let entryHits = 0;
	let login18Hits = 0;
	let delayedLoadDone = false;
	const layer4Hits = {};
	server = createServer((req, res) => {
		hits++;
		res.setHeader("Content-Type", "text/html");
		if (req.url === "/launch-mode") {
			res.end(`<main id="launchMode">pending</main><script>document.getElementById("launchMode").textContent = navigator.userAgent.includes("HeadlessChrome") ? "HEADLESS_LAUNCH" : "HEADED_LAUNCH";</script>`);
			return;
		}
		if (req.url === "/interaction") {
			res.end(`<iframe srcdoc='<div contenteditable="true" role="textbox" aria-label="Document content"></div>'></iframe>
				<input aria-label="Passcode"><button aria-label="Save&#8203;draft">Save</button>`);
			return;
		}
		if (req.url === "/flattened") {
			res.end(`<p>Safe flattened prose</p><label>Document title <input id="flatTitle" value="Initial title"></label>
				<div contenteditable="true"><strong>PRIVATE_FORMATTED</strong></div>`);
			return;
		}
		if (req.url === "/layer9") {
			res.end(`<button id="first">First</button><button id="second">Second</button>
				<button id="swap">Swap</button><button id="victim">Victim</button>
				<label>Name <input id="name" value="PRIVATE_MARKER"></label>
				<label>Bio <textarea id="bio" rows="3">PRIVATE_MARKER</textarea></label>
				<label>Document title <input id="docTitle" value="Initial title"></label>
				<p>Safe prose outside editors</p>
				<div id="nestedEditor" aria-label="Nested editor" contenteditable="true"><p>PRIVATE_NESTED_OUTER</p><div contenteditable="true">PRIVATE_NESTED_INNER</div><input value="PRIVATE_NESTED_FIELD"></div>
				<div id="shadowEditorHost"></div>
				<div id="bodyDoc" role="document" tabindex="0" aria-label="Body" contenteditable="true"><p>PRIVATE BODY ONE</p><p>PRIVATE BODY TWO</p></div>
				<div role="document" tabindex="0" aria-label="Redirect" contenteditable="true" onfocus="document.getElementById('docTitle').focus()"></div>
				<div id="passcodeDoc" role="document" tabindex="0" aria-label="Passcode" contenteditable="true">246810</div>
				<div id="story" aria-label="Story" contenteditable="true"><p>PRIVATE ONE</p><p>PRIVATE TWO</p></div>
				<div id="otp" aria-label="One-time code" contenteditable="true">123456</div>
				<p>PRIVATE ONE</p><p id="status">Ready</p><p id="record"></p><p id="docRecord"></p>
				<script>
				document.getElementById("shadowEditorHost").attachShadow({ mode: "open" }).innerHTML =
					'<div aria-label="Shadow editor" contenteditable="true"><p>PRIVATE_SHADOW_EDITOR</p></div>';
				const status = document.getElementById("status");
				const mark = text => () => { status.textContent = text; };
				document.getElementById("first").addEventListener("mouseover", mark("First hovered"));
				document.getElementById("second").addEventListener("mouseover", mark("Second hovered"));
				const recordFill = (label, event) => {
					const codepoints = [...event.target.value].map(char => char.codePointAt(0).toString(16)).join("-");
					status.textContent = label + " filled";
					document.getElementById("record").textContent = label + " codepoints: " + (codepoints || "empty");
				};
				document.getElementById("name").addEventListener("input", event => recordFill("Name", event));
				document.getElementById("bio").addEventListener("input", event => recordFill("Bio", event));
				document.getElementById("docTitle").addEventListener("input", event => recordFill("Document title", event));
				document.getElementById("bodyDoc").addEventListener("input", event => {
					const codepoints = [...event.target.innerText.trim()].map(char => char.codePointAt(0).toString(16)).join("-");
					status.textContent = document.activeElement === event.target ? "Body filled" : "Body was not focused";
					document.getElementById("docRecord").textContent = "Body codepoints: " + (codepoints || "empty");
				});
				document.getElementById("story").addEventListener("input", mark("Story filled"));
				document.getElementById("swap").addEventListener("click", () => {
					document.getElementById("victim").textContent = "Replaced";
					status.textContent = "Swapped";
				});
				</script>`);
			return;
		}
		if (req.url === "/frame-main") {
			res.end(`<h1>Frame grades</h1><p>Inner main frame text</p><table><thead><tr><th>Item</th></tr></thead><tbody><tr><td>InnerRow</td></tr></tbody></table>`);
			return;
		}
		if (req.url === "/frame-cross") {
			res.end(`<p>Cross frame unique text</p><p>hiddensecretvalue</p><label>Code <input id="xcode"></label><p>crossprivatevalue123</p><script>document.getElementById('xcode').value='crossprivatevalue123'</script>`);
			return;
		}
		if (req.url === "/layer11") {
			const port11 = server.address().port;
			res.end(`<header><p>HeaderShell</p></header><nav><p>Home</p></nav>
			<main><p>Layer11</p>
			<label>Search <input id="q"></label>
			<label>Points <input id="points" type="number"></label>
			<input type="hidden" value="hiddensecretvalue">
			<label>Notes <textarea id="notes"></textarea></label>
			<p>Upgraded plans and 18500 enrolled</p><p>grad</p><p>777</p><p>hiddensecretvalue</p>
			<section><h2>Grades</h2><p id="gradeStatus">Loading grades</p><button id="loadBtn">Load grades</button>
			<table id="gradeTable"><thead><tr><th>Course</th><th>Grade</th><th>Score</th></tr></thead>
			<tbody id="gradeBody"><tr><td>Loading…</td></tr><tr><td><span hidden>Pending</span></td></tr></tbody></table></section>
			<section aria-label="Preview"><h2>Preview</h2><p id="previewText">Preview shell</p></section></main>
			<footer><p>FooterText</p></footer>
			<iframe name="previewFrame" src="/frame-main"></iframe>
			<iframe name="crossFrame-777" src="http://localhost:${port11}/frame-cross"></iframe>
			<script>
			document.getElementById("q").value = "grad";
			document.getElementById("points").value = "777";
			document.getElementById("notes").value = "grad";
			setTimeout(() => {
			const status = document.getElementById("gradeStatus");
			status.textContent = "Grades ready";
			document.getElementById("gradeBody").innerHTML = "<tr><td>Math</td><td>A</td><td>85</td></tr><tr><td>History</td><td>B</td><td>92</td></tr><tr><td>Art</td><td>A+</td><td>850</td></tr>";
			document.getElementById("previewText").textContent = "Preview ready";
			}, 800);
			document.getElementById("loadBtn").addEventListener("click", () => {
				document.getElementById("gradeStatus").textContent = "Loaded grades";
			});
			</script>`);
			return;
		}
		if (req.url === "/frame19") {
			res.end(`<h2>Frame19</h2><p>Frame score 85 and 61</p><p>424242</p><p>717171</p><p>unnamedsecret19 shadowsecret19</p><table><thead><tr><th>Course</th><th>Score</th></tr></thead><tbody><tr><td>FrameMath</td><td>85</td></tr></tbody></table>`);
			return;
		}
		if (req.url === "/layer19") {
			const meta19 = Array.from({ length: 600 }, (_, i) => `<input type="hidden" name="meta${i}" value="${i === 0 ? "85" : i === 1 ? "92" : i === 2 ? "29.99" : i === 3 ? "2024-09-03" : String(900000 + i)}">`).join("");
			res.end(`<main><h2>Results19</h2>
			<p>Score 85 of 92, tuition $29.99 due 2024-09-03 and lab 61 points</p>
			<label>Points19 <input id="points19" type="number"></label><p>777</p>
			<p>Css-hidden echo 838383</p>
			<label>Search19 <input id="search19"></label><p>enteredvalue19</p>
			<input type="hidden" name="session_token" value="424242"><p>Token echo 424242</p>
			<input type="hidden" name="session_token" value="hiddensecret19"><p>Shadow token 717171</p><p>hiddensecret19</p>
			<input type="hidden" name="locale" value="fr-CA"><p>Locale fr-CA</p>
			<input type="hidden" value="unnamedsecret19"><p>Unnamed echo unnamedsecret19</p><p>Shadow unnamed shadowsecret19</p>
			${meta19}
			<table><thead><tr><th>Item</th><th>Score</th></tr></thead><tbody><tr><td>Math19</td><td>85</td></tr><tr><td>Fees19</td><td>$29.99</td></tr><tr><td>Due19</td><td>2024-09-03</td></tr></tbody></table>
			<div id="shadow19"></div>
			<iframe name="frame19" src="/frame19"></iframe>
			<script>document.getElementById("points19").value='777';document.getElementById("search19").value='enteredvalue19';const shadow19=document.getElementById("shadow19").attachShadow({mode:"open"});shadow19.innerHTML='<input type="hidden" name="course_meta" value="61"><input type="hidden" name="api_token" value="717171"><input type="hidden" value="shadowsecret19"><input type="number" name="css_num" style="display:none">';shadow19.querySelector('input[name="css_num"]').value='838383';</script>
			</main>`);
			return;
		}
		if (req.url === "/frame20") {
			res.end(`<h2>Frame20</h2><p>Frame20 grade 85 and defaultword20</p><p>enteredvalue20</p><table><thead><tr><th>Course</th><th>Score</th></tr></thead><tbody><tr><td>FrameMath20</td><td>85</td></tr></tbody></table>`);
			return;
		}
		if (req.url === "/layer20") {
			const defaults20 = Array.from({ length: 600 }, (_, i) => `<input name="default${i}" value="defaultvalue${i}paddingpadding">`).join("");
			const rows20 = Array.from({ length: 60 }, (_, i) => `<tr><td>Course20_${i}</td><td>${[85, 92, 61, 100][i % 4]}</td></tr>`).join("");
			res.end(`<main><h2>Grades20</h2>
			<p>Score 85 of 92 and defaultword20 visible</p>
			<input name="worddefault20" value="defaultword20">
			<input name="gradedefault20" type="number" value="85">
			<label>Search20 <input id="search20"></label><p>enteredvalue20 echo</p>
			<input type="hidden" name="session_token" value="sensitivetoken20"><p>sensitivetoken20 echo</p>
			<label>Pick20 <select id="sel20"><option value="defaultsel20" selected>Default20</option><option value="chosensel20">Chosen20</option></select></label><p>chosensel20 echo and defaultsel20 visible</p>
			<div>${defaults20}</div>
			<table><thead><tr><th>Course</th><th>Score</th></tr></thead><tbody>${rows20}</tbody></table>
			<iframe name="frame20" src="/frame20"></iframe>
			<script>document.getElementById("search20").value='enteredvalue20';document.getElementById("sel20").value='chosensel20';</script>
			</main>`);
			return;
		}
		if (req.url === "/layer21") {
			const defaults21 = Array.from({ length: 40 }, () => `<input type="number" value="85">`).join("");
			res.end(`<main><h2>Grades21</h2><p>Grade 85 stands and defaultword21 visible</p>
			<input name="worddefault21" value="defaultword21">${defaults21}
			<label>Search21 <input id="search21"></label><p>enteredvalue21 echo</p>
			<input aria-label="Private" value="privatemarker21"><p>privatemarker21 echo</p>
			<script>document.getElementById("search21").value='enteredvalue21';</script></main>`);
			return;
		}
		if (req.url === "/layer10") {
			res.end(`<label>Country <select id="country">
				<option value="">Choose</option><option value="ca">Canada</option>
				<option value="fr" selected>France</option><option value="de" disabled>Germany</option>
				<option value="dup-a">Same</option><option value="dup-b">Same</option>
				<option value="Target">Other</option><option value="code-a">Target</option>
				<option value="es">Spain</option></select></label>
				<label>Province <select id="province" disabled><option value="">Pick country</option></select></label>
				<label>Delayed <select id="delayed"><option value="">Loading</option></select></label>
				<div role="combobox" aria-label="Custom pick" id="custom" tabindex="0">Pick one</div>
				<input aria-label="Private" value="PRIVATE_OPTION">
				<label>Changing <select onchange="this.options[1].text='Different'"><option>Pick</option><option value="go">PRIVATE_OPTION</option></select></label>
				<label>Nickname <input id="nickname"></label>
				<label>Stubborn <input id="stubborn"></label>
				<p id="status10">Ready10</p>
				<div role="dialog" aria-modal="true" aria-label="Compose">
				<span id="tohint">Recipient</span><input id="recipient" aria-describedby="tohint"><button id="send" type="button">Send</button></div>
				<script>
				const status10 = document.getElementById("status10");
				const mark10 = text => { status10.textContent = text; };
				document.getElementById("country").addEventListener("change", event => {
				mark10("Country selected");
				if (event.target.value !== "ca") return;
				setTimeout(() => {
				const province = document.getElementById("province");
				province.disabled = false;
				province.innerHTML = '<option value="">Pick province</option><option value="on">Ontario</option><option value="qc">Quebec</option>';
				mark10("Province ready");
				}, 300);
				});
				document.getElementById("province").addEventListener("change", () => mark10("Province selected"));
				document.getElementById("delayed").addEventListener("change", () => mark10("Delayed selected"));
				setTimeout(() => {
				const option = document.createElement("option");
				option.value = "late"; option.textContent = "Delayed";
				document.getElementById("delayed").appendChild(option);
				}, 1500);
				document.getElementById("nickname").addEventListener("input", () => mark10("Nickname filled"));
				document.getElementById("stubborn").addEventListener("input", event => { event.target.value = "Changed!"; });
				</script>`);
			return;
		}
		if (req.url === "/layer4-transient" || req.url === "/layer4-stuck" || req.url === "/layer4-challenge") {
			const key4 = req.url.slice(1);
			layer4Hits[key4] = (layer4Hits[key4] ?? 0) + 1;
			if (req.url === "/layer4-challenge") {
				res.end('<h1>Land4 challenge</h1><label>Password4 <input type="password" name="pw4"></label>');
			} else if (req.url === "/layer4-stuck") {
				res.end(`<script>window.getComputedStyle = () => { throw new Error("held4"); };</script><h1>Land4 stuck</h1><label>Search4 <input name="q4"></label>`);
			} else {
				res.end(`<script>let seen4 = 0; const orig4 = getComputedStyle.bind(window); window.getComputedStyle = (el, pseudo) => { if (seen4++ === 0) throw new Error("held4"); return orig4(el, pseudo); };</script><h1>Land4 transient</h1><label>Search4 <input name="q4"></label>`);
			}
			return;
		}
		if (req.url === "/layer4sel") {
			// Deterministic post-dispatch replacement: each select's change handler swaps
			// the node for a fresh select with the same id and label (the snapshot ref /
			// aria-ref locator is now stale). The first carries the chosen selection over;
			// the second re-selects a different option, so verification must fail closed.
			res.end(`<label>Replace4 <select id="selreplace4"><option value="">Pick4</option><option value="go4">Go4</option><option value="other4">Other4</option></select></label>
			<label>ReplaceBad4 <select id="selreplacebad4"><option value="">PickBad4</option><option value="go4">GoBad4</option><option value="other4">OtherBad4</option></select></label>
			<p id="st4">Changed4:0</p>
			<script>
			let n4 = 0;
			const st4 = document.getElementById("st4");
			const replace4 = (old, chosen) => {
				const fresh = document.createElement("select");
				fresh.id = old.id;
				for (const option of old.options) {
					const copy = document.createElement("option");
					copy.value = option.value;
					copy.textContent = option.textContent;
					fresh.appendChild(copy);
				}
				fresh.value = chosen;
				old.replaceWith(fresh);
				st4.textContent = "Changed4:" + (++n4);
			};
			document.getElementById("selreplace4").addEventListener("change", event => replace4(event.target, event.target.value));
			document.getElementById("selreplacebad4").addEventListener("change", event => replace4(event.target, "other4"));
			</script>`);
			return;
		}
		if (req.url === "/layer12") {
			res.end(`<h1>Layer12 heading prose</h1><p>unique-prose-xyzzy paragraph words</p>
			<label>Name <input id="gname" value="PRIVATE_MARKER"></label>
			<label>Bio <textarea id="gbio" rows="3"></textarea></label>
			<label>Country12 <select id="gc12"><option value="">Choose</option><option value="ca">Canada</option><option value="fr" selected>France</option></select></label>
			<div id="gcode" aria-label="One-time code" contenteditable="true"></div>
			<label>Stubborn12 <input id="gstub"></label>
			<label>Trigger12 <input id="gtrig"></label>
			<span id="victimwrap"><label>Victim12 <input id="gvictim"></label></span>
			<p id="status12">Ready12</p>
			<div role="dialog" aria-modal="true" aria-label="Compose12"><span>Dialog words</span><label>Recipient12 <input id="grecip"></label><button id="gsend" type="button">Send12</button></div>
			${"<p>Long intervening page content for the controls-only view.</p>".repeat(180)}
			<label>BelowFold <input></label>
			<script>
			const status12 = document.getElementById("status12");
			document.getElementById("gstub").addEventListener("input", event => { event.target.value = "Changed!"; });
			document.getElementById("gtrig").addEventListener("input", () => {
				document.getElementById("victimwrap").innerHTML = '<label>VictimNew <input id="gvictim2"></label>';
				status12.textContent = "Trigger12 fired";
			});
			</script>`);
			return;
		}
		if (req.url === "/layer22") {
			res.end(`<h1>Layer22 homes</h1><p id="qstatus22">Ready22</p>
			<label>QueryName22 <input id="qname22" value="EnteredQuery22"></label>
			<input type="hidden" value="HiddenQuery22">
			${"<p>Busy filler text for the query scan to skip past on this page.</p>".repeat(220)}
			<p>proseonly22 words</p>
			<button id="homeA22" type="button">My Home</button>
			<button id="homeB22" type="button">My Home</button>
			<a href="/layer22" id="homeC22">my home</a>
			<label>Home list22 <select id="qlist22"><option value="a">Alpha22</option><option value="b" selected>Beta22</option></select></label>
			${'<button type="button">DupTarget22</button>'.repeat(40)}
			<script>
			const qstatus22 = document.getElementById("qstatus22");
			document.getElementById("homeA22").addEventListener("click", () => { qstatus22.textContent = "Clicked A22"; });
			document.getElementById("homeB22").addEventListener("click", () => { qstatus22.textContent = "Clicked B22"; });
			document.getElementById("homeC22").addEventListener("click", event => { event.preventDefault(); qstatus22.textContent = "Clicked C22"; });
			</script>`);
			return;
		}
		if (req.url === "/layer13" || req.url.startsWith("/layer13?")) {
			res.end(`<h1>Layer13 booking</h1>
			<label>Draft13 <input id="draft13"></label>
			<label>Stubborn13 <input id="stub13"></label>
			<p id="status13">Ready13</p>
			<script>
			const status13 = document.getElementById("status13");
			document.getElementById("draft13").addEventListener("input", () => { status13.textContent = "Draft13 typed"; });
			document.getElementById("stub13").addEventListener("input", event => { event.target.value = "Changed13"; });
			</script>`);
			return;
		}
		if (req.url === "/layer16") {
			res.end(`<button id="safe16" title="PRIVATE_DISGUISED" aria-label="Safe16 PRIVATE_DISGUISED">Safe16</button>
			<input role="button" value="PRIVATE_DISGUISED">
			<p id="status16">Ready16</p>
			${'<div role="generic"><p>Generic16 filler text</p></div>'.repeat(320)}
			<script>
			document.getElementById("safe16").addEventListener("click", () => { document.getElementById("status16").textContent = "Safe16 clicked"; });
			</script>`);
			return;
		}
		if (req.url === "/layer16ambiguous") {
			res.end(`<div role="button" contenteditable="true" aria-label="Ambiguous16">PRIVATE_AMBIGUOUS16</div><button>SafeAmbiguous16</button><input hidden role="link" value="PRIVATE_AMBIGUOUS16">`);
			return;
		}
		if (req.url === "/layer17") {
			res.end(`<span id="code17">Ordinary label</span><p>PRIVATE_SHADOW17</p><p>private_shadow17</p>
			<portal-view><a slot="course" href="/course17">Slotted course</a><p>Unassigned17</p></portal-view>
			<h2>Outside17</h2><a href="/other17">Other17</a>
			<script>
			const portal = document.querySelector('portal-view').attachShadow({mode:'open'});
			portal.innerHTML = '<section aria-labelledby="heading17"><h2 id="heading17">Courses17</h2><slot name="course">Fallback17</slot><nested-view></nested-view><hidden-view hidden></hidden-view></section>';
			portal.querySelector('hidden-view').attachShadow({mode:'open'}).innerHTML = '<a href="/hidden17">Hidden17</a>';
			const nested = portal.querySelector('nested-view').attachShadow({mode:'open'});
			nested.innerHTML = '<input type="hidden" name="api_token" value="PRIVATE_SHADOW17"><span id="code17">Passcode</span><input aria-labelledby="code17"><button>Reveal17</button><p></p>';
			nested.querySelector('button').onclick = () => nested.querySelector('p').textContent = 'Clicked17';
			setTimeout(() => nested.querySelector('p').insertAdjacentHTML('afterend', '<a href="/nested17">Nested course</a><table><tr><th>Course</th><th>Grade</th></tr><tr><td>Science17</td><td>92</td></tr></table>'), 350);
			</script>`);
			return;
		}
		if (req.url === "/shadowLogin17") {
			res.end(`<login-view></login-view><script>document.querySelector('login-view').attachShadow({mode:'open'}).innerHTML = '<input type="password">';</script>`);
			return;
		}
		if (req.url === "/entry15") {
			entryHits++;
			res.end(`<input type="password"><script>setTimeout(() => location.replace('/dash15?code=PRIVATE_MARKER'), 450)</script>`);
			return;
		}
		if (req.url.startsWith("/dash15")) {
			res.end("<h1>Dashboard15 reached via entry</h1>");
			return;
		}
		if (req.url === "/dash13") {
			res.end(`<h1>Dashboard13 landing</h1><p>dash13</p>`);
			return;
		}
		if (req.url === "/delayed-load") {
			res.end(`<h1>Delayed load</h1><p id="loadmark">pending</p><img src="/delayed-load-resource" alt="" onload="document.getElementById('loadmark').textContent='LOAD_DONE'"><script>addEventListener('load', () => { document.getElementById('loadmark').textContent = 'LOAD_DONE'; });</script>`);
			return;
		}
		if (req.url === "/delayed-load-resource") {
			res.setHeader("Content-Type", "image/svg+xml");
			setTimeout(() => { delayedLoadDone = true; res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'); }, 1200);
			return;
		}
		if (req.url === "/login13") {
			res.end(`<h1>Login13</h1><label>Password <input type="password"></label>`);
			return;
		}
		if (req.url === "/set14") {
			res.setHeader("Set-Cookie", "blink14=present14; Path=/; Max-Age=3600");
			res.end(`<h1>Set14</h1>`);
			return;
		}
		if (req.url === "/echo14") {
			res.end(`<h1>Echo14 ${String(req.headers.cookie ?? "").includes("blink14=present14") ? "CookieMark14" : "NoCookie14"}</h1>`);
			return;
		}
		if (req.url === "/layer18empty") {
			res.end(`<main><p>Text18 only, no links or tables</p></main>`);
			return;
		}
		if (req.url === "/layer18long") {
			res.end(`<main><p>${"long18 ".repeat(2000)}</p></main>`);
			return;
		}
		if (req.url === "/read-level") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main><input type="hidden" value="42 / 50"><input type="hidden" value="84%">
				<input readonly id="display"><script>document.querySelector("#display").value="12.75"</script>
				<input type="hidden" name="mfa" value="817265"><input type="hidden" name="sessionCookie" value="fixtureSession">
				<table><tr><td>42 / 50</td><td>84%</td><td>12.75</td><td>817265</td><td>fixtureSession</td></tr></table>
				<p>Score: 42 / 50 (84%) weighted 12.75</p><p>Echo: 817265 fixtureSession</p>
				<p>Password: fixturePass</p><p>Bearer fixtureToken</p>
				<a href="/details?token=fixtureLink">Details</a></main>`);
			return;
		}
		if (req.url === "/read-json") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ score: "84%", password: "fixturePass", accessToken: "fixtureToken", mfa: "817265", sessionCookie: "fixtureSession" }));
			return;
		}
		if (req.url === "/permissions") {
			res.end(`<a href="/dash13">Courses</a><a href="/delete">Remove</a><a href="https://example.org">External</a>
			<div role="tablist"><button type="button" role="tab">Overview</button></div>
			<button onclick="document.querySelector('p').textContent='Submitted'">Submit</button><p>Ready</p>
			<label>Name <input></label><label>Passcode <input></label>`);
			return;
		}
		if (req.url === "/layer18b") {
			res.end(`<main><h1>TabB18</h1><p>Beta18 content</p><a href="/b18">Beta18 link</a></main>`);
			return;
		}
		if (req.url === "/login18res") {
			login18Hits++;
			res.end(`<h1>Login18</h1><label>Password <input type="password"></label>`);
			return;
		}
		if (req.url === "/layer18") {
			res.end(`<main><p>Outside18 <a href="/outside18">Outside18 link</a></p>
			<section aria-label="Results18"><h2>Results18</h2>
			<a href="/hidden18" hidden>Hidden18</a>
			<button type="button" hidden>Ghost18</button>
			<button type="button" aria-busy="true">Loading18</button>
			<button type="button">Loading…</button>
			<ul id="items18"></ul></section>
			<p id="status18">Waiting18</p>
			<script>setTimeout(() => {
				document.getElementById("items18").innerHTML = '<li><a href="/one18">One18</a></li><li><button type="button">Two18</button></li>';
				document.getElementById("status18").textContent = "Ready18";
			}, 1800);</script></main>`);
			return;
		}
		if (req.url === "/layer19grades") {
			const rows19 = Array.from({ length: 300 }, (_, i) => `<tr><td>Course${i}19</td><td><input aria-label="Grade for course ${i}" value=""></td><td>${60 + (i % 40)}</td></tr>`).join("");
			res.end(`<main><h1>Grades19</h1>
			<label>Search19 <input id="search19" value=""></label>
			<input name="session_token19" value="SECRETTOKEN19X">
			<input role="button" name="disguise19" value="DISGUISEDSECRET19">
			<p id="echo19"></p><p>DISGUISEDSECRET19 echo19</p>
			<table><thead><tr><th>Course</th><th>Grade</th><th>Score</th></tr></thead><tbody>
			<tr><td>Algebra19</td><td><input aria-label="Algebra grade" value=""></td><td>91</td></tr>
			<tr><td>EchoCourse19</td><td>SECRETTOKEN19X</td><td>77</td></tr>
			${rows19}</tbody></table>
			<script>document.getElementById("search19").value="enteredsecret19";document.getElementById("echo19").textContent="enteredsecret19 echo19";<\/script></main>`);
			return;
		}
		if (req.url === "/layer19overflow") {
			const hidden19 = Array.from({ length: 600 }, (_, i) => `<input type="hidden" name="stash19_${i}" value="overflowsecret19_${i}tail">`).join("");
			res.end(`<main><h1>Overflow19</h1><button>Continue19</button>${hidden19}
			<p>overflowsecret19_550tail echo19</p>
			<table><thead><tr><th>Course</th><th>Score</th></tr></thead><tbody>
			<tr><td>SafeCourse19</td><td>88</td></tr>
			<tr><td>PatternCourse19</td><td>overflowsecret19_10tail</td></tr>
			<tr><td>OverflowCourse19</td><td>overflowsecret19_550tail</td></tr>
			</tbody></table></main>`);
			return;
		}
		res.end(`<button>Choose</button><input><p>PRIVATE_MARKER</p>
			<a href="/guide?token=PRIVATE_MARKER">Guide</a><p>${"long ".repeat(700)}</p><script>document.querySelector('input').value='PRIVATE_MARKER'</script>`);
	});
	await new Promise((ready, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", ready);
	});
	const url = `http://127.0.0.1:${server.address().port}/`;
	const step = { op: "extract", url, mode: "text" };
	const invalid = await call("blink_batch", { steps: [step, { ...step, mode: "eval" }] });
	assert.ok(invalid.error);
	assert.equal(hits, 0);
	let connection;
	for (const handler of extension.handlers.get("session_start")) {
		await handler({}, { hasUI: true, ui: { setStatus: (key, value) => { if (key === "pi_blink") connection = value; } } });
	}
	assert.match(connection, /disconnected/i);
	await call("blink_open", { url });
	const snapshot = await call("blink_observe", {});
	assert.ok(snapshot.snapshot.length <= 1000);
	const ref = snapshot.snapshot.match(/\[(e\d+)\].*Choose/)?.[1];
	assert.ok(ref);
	// Explicit previous cap: the extract default is independent of this 1000 outputLimit.
	const { data } = await call("blink_extract", { mode: "text", maxChars: 1000 });
	assert.ok(data.truncated && data.source === url && JSON.stringify(data).length <= 1000);
	const filtered = await call("blink_extract", { mode: "text", query: "private_marker" });
	assert.equal(filtered.data.text, "");
	assert.equal((await call("blink_act", { action: "scroll", ref })).outcome, "performed");
	await command("config", "reset");
	assert.equal(JSON.parse(await readFile(file, "utf8")).outputLimit, 8000);

	// Layer 9: registered tools, sibling ref reuse, validation retry, multiline/editor
	// privacy, replaced controls and navigation clearing, on the /layer9 fixture.
	assert.deepEqual([...extension.tools.keys()].sort(), [
		"blink_act", "blink_batch", "blink_capture", "blink_extract", "blink_fetch", "blink_observe", "blink_open", "blink_ping", "blink_sites", "blink_tabs", "blink_vision",
	]);
	const refFor = (snapshot, pattern) => {
		const ref = snapshot.match(pattern)?.[1];
		assert.ok(ref, `missing ref for ${pattern}`);
		return ref;
	};
	const approveAct = async params => {
		const messages = [];
		const reply = await extension.tools.get("blink_act").definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, {
			hasUI: true,
			ui: { confirm: async (_title, message) => { messages.push(message); return true; } },
		});
		return { result: JSON.parse(reply.content[0].text), messages };
	};
	await call("blink_open", { url: `${url}layer9` });
	assert.match(connection, /Browser connected/i);
	await command("config", "redaction strict");
	const strictEditors = await call("blink_observe", {});
	assert.match(strictEditors.error ?? "", /editor inside a shadow root|editor contains nested fields/);
	const strictEditorText = await call("blink_extract", { mode: "text" });
	assert.match(strictEditorText.error ?? "", /editor inside a shadow root|editor contains nested fields/);
	assert.doesNotMatch(JSON.stringify({ strictEditors, strictEditorText }), /PRIVATE_NESTED_|PRIVATE_SHADOW_EDITOR/);
	await command("config", "redaction balanced");
	const observed = await call("blink_observe", {});
	assert.match(observed.snapshot, /\(input\)/);
	assert.match(observed.snapshot, /\(textarea\)/);
	assert.match(observed.snapshot, /\(contenteditable\)/);
	assert.doesNotMatch(observed.snapshot, /textbox (Nested|Shadow) editor/);
	assert.ok(observed.omitted);
	assert.doesNotMatch(observed.snapshot, /PRIVATE ONE|PRIVATE TWO|PRIVATE BODY ONE|PRIVATE BODY TWO|PRIVATE_NESTED_|PRIVATE_SHADOW_EDITOR|123456|246810/);
	const firstRef = refFor(observed.snapshot, /\[(e\d+)\] button First/);
	const secondRef = refFor(observed.snapshot, /\[(e\d+)\] button Second/);
	const nameRef = refFor(observed.snapshot, /\[(e\d+)\] textbox Name \(input\)/);
	const bioRef = refFor(observed.snapshot, /\[(e\d+)\] textbox Bio \(textarea\)/);
	const storyRef = refFor(observed.snapshot, /\[(e\d+)\] textbox Story \(contenteditable\)/);
	const otpRef = refFor(observed.snapshot, /\[(e\d+)\] textbox One-time code \(contenteditable\)/);
	// Populated editors extract without withholding: safe prose survives, field echoes
	// are redacted and editor subtrees are omitted; editor-text queries match nothing.
	const extracted = await call("blink_extract", { mode: "text" });
	assert.equal(extracted.outcome, "extracted");
	assert.match(extracted.data.text, /Safe prose outside editors/);
	assert.doesNotMatch(extracted.data.text, /PRIVATE ONE|PRIVATE TWO|PRIVATE BODY ONE|PRIVATE BODY TWO|PRIVATE_NESTED_|PRIVATE_SHADOW_EDITOR|123456|246810/);
	assert.match(extracted.data.text, /\[redacted\]/);
	const editorQuery = await call("blink_extract", { mode: "text", query: "PRIVATE ONE" });
	assert.equal(editorQuery.data.text, "");
	// Sibling reuse: acting on one ref leaves the others usable; extraction above did too.
	assert.equal((await call("blink_act", { action: "hover", ref: firstRef })).outcome, "performed");
	const badFill = await call("blink_act", { action: "fill", ref: bioRef, value: "bad\tvalue" });
	assert.match(badFill.error, /CRLF\/LF/);
	assert.equal((await call("blink_act", { action: "hover", ref: secondRef })).outcome, "performed");
	assert.equal((await call("blink_act", { action: "hover", ref: storyRef })).outcome, "performed");
	const listed = await call("blink_tabs", { action: "list" });
	const tabId = listed.tabs[0].tabId;
	assert.ok(tabId);
	const badBatch = await call("blink_batch", {
		steps: [{ op: "act", tabId, request: { action: "fill", ref: bioRef, value: "bad\tvalue" } }],
	});
	assert.ok(badBatch.error);
	assert.equal((await call("blink_act", { action: "scroll", ref: nameRef })).outcome, "performed");
	// Batch acts reuse sibling refs from one observation and preserve the rest.
	const observed2 = await call("blink_observe", {});
	const batchOk = await call("blink_batch", {
		steps: [
			{ op: "act", tabId, request: { action: "hover", ref: refFor(observed2.snapshot, /\[(e\d+)\] button First/) } },
			{ op: "act", tabId, request: { action: "hover", ref: refFor(observed2.snapshot, /\[(e\d+)\] button Second/) } },
		],
	});
	assert.equal(batchOk.outcome, "completed");
	assert.ok(batchOk.steps.every(step => step.status === "ok"));
	assert.equal((await call("blink_act", { action: "scroll", ref: refFor(observed2.snapshot, /\[(e\d+)\] textbox Bio/) })).outcome, "performed");
	// Multiline rules: CRLF/LF only, only on textarea/contenteditable; sensitive editors blocked.
	const observed3 = await call("blink_observe", {});
	const nameRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Name \(input\)/);
	const bioRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Bio \(textarea\)/);
	const storyRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Story \(contenteditable\)/);
	const bodyDocRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Body \(contenteditable\)/);
	const docTitleRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Document title \(input\)/);
	const passcodeDocRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox Passcode \(contenteditable\)/);
	const otpRef3 = refFor(observed3.snapshot, /\[(e\d+)\] textbox One-time code \(contenteditable\)/);
	const multilineInput = await approveAct({ action: "fill", ref: nameRef3, value: "Alice\nExample" });
	assert.match(multilineInput.result.error, /Multiline fill needs/);
	assert.deepEqual(multilineInput.messages, []);
	const loneCr = await approveAct({ action: "fill", ref: bioRef3, value: "bad\rvalue" });
	assert.match(loneCr.result.error, /CRLF\/LF/);
	assert.deepEqual(loneCr.messages, []);
	const bioFill = await approveAct({ action: "fill", ref: bioRef3, value: "first line\r\nsecond line", expectText: "Bio filled" });
	assert.equal(bioFill.result.outcome, "verified");
	assert.equal(bioFill.messages.length, 1);
	assert.doesNotMatch(bioFill.messages[0], /PRIVATE/);
	assert.match(bioFill.messages[0], /first line\\r\\nsecond line/);
	const storyFill = await approveAct({ action: "fill", ref: storyRef3, value: "alpha\nbeta", expectText: "Story filled" });
	assert.equal(storyFill.result.outcome, "verified");
	assert.doesNotMatch(storyFill.messages[0], /PRIVATE/);
	assert.match(storyFill.messages[0], /alpha\\nbeta/);
	// A role=document editor stays a fillable contenteditable by its ref; focused insertion
	// replaces its original paragraphs, and the immediately adjacent title input stays usable.
	const bodyDocFill = await approveAct({ action: "fill", ref: bodyDocRef3, value: "Replacement body", expectText: "Body filled" });
	assert.equal(bodyDocFill.result.outcome, "verified");
	assert.equal(bodyDocFill.messages.length, 1);
	assert.doesNotMatch(bodyDocFill.messages[0], /PRIVATE BODY/);
	assert.equal((await approveAct({ action: "fill", ref: nameRef3, value: "Alice", expectText: "Name filled" })).result.outcome, "verified");
	const docTitleFill = await approveAct({ action: "fill", ref: docTitleRef3, value: "Updated title", expectText: "Document title filled" });
	assert.equal(docTitleFill.result.outcome, "verified");
	assert.equal(docTitleFill.messages.length, 1);
	assert.doesNotMatch(docTitleFill.messages[0], /PRIVATE BODY/);
	const sensitiveDocFill = await approveAct({ action: "fill", ref: passcodeDocRef3, value: "999999" });
	assert.match(sensitiveDocFill.result.error, /Sensitive field blocked/);
	assert.deepEqual(sensitiveDocFill.messages, []);
	const otpFill = await approveAct({ action: "fill", ref: otpRef3, value: "999999" });
	assert.match(otpFill.result.error, /Sensitive field blocked/);
	assert.deepEqual(otpFill.messages, []);
	const redirectRef = refFor(observed3.snapshot, /\[(e\d+)\] textbox Redirect \(contenteditable\)/);
	const redirected = await approveAct({ action: "fill", ref: redirectRef, value: "Wrong target" });
	assert.ok(redirected.result.error);
	const afterFill = await call("blink_extract", { mode: "text" });
	assert.doesNotMatch(afterFill.data.text, /alpha|beta|first line|second line|PRIVATE BODY ONE|PRIVATE BODY TWO|Replacement body/);
	const bodyCodepoints = [..."Replacement body"].map(char => char.codePointAt(0).toString(16)).join("-");
	const titleCodepoints = [..."Updated title"].map(char => char.codePointAt(0).toString(16)).join("-");
	assert.ok(afterFill.data.text.includes(`Body codepoints: ${bodyCodepoints}`), "focused insertion replaced, rather than appended to, document text");
	assert.ok(afterFill.data.text.includes(`Document title codepoints: ${titleCodepoints}`), "adjacent document title control remained usable");
	assert.equal((await call("blink_extract", { mode: "text", query: "alpha" })).data.text, "");
	// A dispatched action consumes only its own ref; a replaced sibling must go stale,
	// never silently retarget, and a fresh observation re-registers the new control.
	const observed4 = await call("blink_observe", {});
	const swapRef = refFor(observed4.snapshot, /\[(e\d+)\] button Swap/);
	const victimRef = refFor(observed4.snapshot, /\[(e\d+)\] button Victim/);
	const swapped = await approveAct({ action: "click", ref: swapRef });
	assert.equal(swapped.result.outcome, "performed");
	assert.doesNotMatch(swapped.messages[0], /PRIVATE/);
	assert.match((await call("blink_act", { action: "hover", ref: swapRef })).error, /missing or changed/);
	assert.match((await call("blink_act", { action: "hover", ref: victimRef })).error, /missing or changed/);
	const observed5 = await call("blink_observe", {});
	assert.equal((await call("blink_act", { action: "hover", ref: refFor(observed5.snapshot, /\[(e\d+)\] button Replaced/) })).outcome, "performed");
	// Navigation clears that tab's refs, as re-observation does.
	const firstRef5 = refFor(observed5.snapshot, /\[(e\d+)\] button First/);
	await call("blink_open", { url: `${url}layer9` });
	assert.match((await call("blink_act", { action: "hover", ref: firstRef5 })).error, /missing or changed/);
	assert.match((await call("blink_observe", {})).snapshot, /button First/);

	// Real fills replace prefilled input/textarea content exactly (including surrounding
	// whitespace); empty and omitted values clear controls, including grouped explicit fills.
	const assertEditorValue = async (label, value) => {
		const codepoints = [...value].map(char => char.codePointAt(0).toString(16)).join("-") || "empty";
		const text = (await call("blink_extract", { mode: "text" })).data.text;
		assert.ok(text.includes(`${label} codepoints: ${codepoints}`), `${label} value was not exact`);
	};
	const exactRefs = (await call("blink_observe", {})).snapshot;
	const exactNameRef = refFor(exactRefs, /\[(e\d+)\] textbox Name \(input\)/);
	const exactBioRef = refFor(exactRefs, /\[(e\d+)\] textbox Bio \(textarea\)/);
	const exactName = "  Alice Smith  ";
	const exactBio = "  Hello world  ";
	assert.equal((await approveAct({ action: "fill", ref: exactNameRef, value: exactName, expectText: "Name filled" })).result.outcome, "verified");
	await assertEditorValue("Name", exactName);
	assert.equal((await approveAct({ action: "fill", ref: exactBioRef, value: exactBio, expectText: "Bio filled" })).result.outcome, "verified");
	await assertEditorValue("Bio", exactBio);
	const clearRefs = (await call("blink_observe", {})).snapshot;
	const clearNameRef = refFor(clearRefs, /\[(e\d+)\] textbox Name \(input\)/);
	const clearBioRef = refFor(clearRefs, /\[(e\d+)\] textbox Bio \(textarea\)/);
	assert.equal((await approveAct({ action: "fill", ref: clearNameRef, value: "", expectText: "Name filled" })).result.outcome, "verified");
	await assertEditorValue("Name", "");
	assert.equal((await approveAct({ action: "fill", ref: clearBioRef, expectText: "Bio filled" })).result.outcome, "verified");
	await assertEditorValue("Bio", "");
	const groupSeedRef = refFor((await call("blink_observe", {})).snapshot, /\[(e\d+)\] textbox Name \(input\)/);
	assert.equal((await approveAct({ action: "fill", ref: groupSeedRef, value: "group seed" })).result.outcome, "performed");
	const groupClearRef = refFor((await call("blink_observe", {})).snapshot, /\[(e\d+)\] textbox Name \(input\)/);
	const missingValue = await approveAct({ fields: [{ ref: groupClearRef }] });
	assert.match(missingValue.result.error, /plain-text value/);
	assert.deepEqual(missingValue.messages, []);
	const groupedClear = await approveAct({ fields: [{ ref: groupClearRef, action: "fill" }] });
	assert.equal(groupedClear.result.outcome, "grouped");
	assert.deepEqual(groupedClear.result.results.map(result => [result.ref, result.action]), [[groupClearRef, "fill"]]);
	await assertEditorValue("Name", "");

	// Layer 10: bounded select options/dialog context, dependent and delayed options,
	// distinct pre-dispatch select failures, custom combobox guidance, and fill
	// verification that never returns the typed value.
	await call("blink_open", { url: `${url}layer10` });
	const observed10 = await call("blink_observe", {});
	assert.match(observed10.snapshot, /combobox Country \(select\)/);
	assert.match(observed10.snapshot, /options:.*Canada.*France \(selected\).*Germany \(disabled\)/);
	assert.match(observed10.snapshot, /dialog Compose \(blocking\)/);
	assert.match(observed10.snapshot, /end dialog/);
	assert.ok(observed10.snapshot.indexOf("dialog Compose") < observed10.snapshot.indexOf("Send"));
	assert.ok(observed10.snapshot.indexOf("Send") < observed10.snapshot.indexOf("end dialog"));
	const countryRef = refFor(observed10.snapshot, /\[(e\d+)\] combobox Country \(select\)/);
	const delayedRef = refFor(observed10.snapshot, /\[(e\d+)\] combobox Delayed \(select\)/);
	const customRef = refFor(observed10.snapshot, /\[(e\d+)\] combobox Custom pick/);
	const nicknameRef = refFor(observed10.snapshot, /\[(e\d+)\] textbox Nickname \(input\)/);
	const stubbornRef = refFor(observed10.snapshot, /\[(e\d+)\] textbox Stubborn \(input\)/);
	const recipientRef = refFor(observed10.snapshot, /\[(e\d+)\] textbox\s+\(input; describedby=Recipient\)/);
	// A delayed dependent option is waited for inside the same select call.
	const delayed = await approveAct({ action: "select", ref: delayedRef, value: "Delayed" });
	assert.equal(delayed.result.outcome, "performed");
	assert.equal(delayed.result.selection, "Delayed");
	assert.equal(delayed.messages.length, 1);
	// Missing, disabled and ambiguous matches fail before dispatch, with no approval prompt.
	for (const [value, pattern] of [["Atlantis", /not found after waiting/], ["Germany", /disabled/], ["Same", /ambiguous/], ["Target", /ambiguous/]]) {
		const failed = await approveAct({ action: "select", ref: countryRef, value });
		assert.match(failed.result.error, pattern);
		assert.deepEqual(failed.messages, []);
	}
	assert.doesNotMatch(observed10.snapshot, /PRIVATE_OPTION/);
	const changing = refFor(observed10.snapshot, /\[(e\d+)\] combobox Changing/);
	const changed = await approveAct({ action: "select", ref: changing, value: "go" });
	assert.match(changed.result.error, /did not verify/);
	assert.doesNotMatch(JSON.stringify(changed), /PRIVATE_OPTION/);
	const custom = await approveAct({ action: "select", ref: customRef, value: "Pick one" });
	assert.match(custom.result.error, /custom combobox/);
	assert.deepEqual(custom.messages, []);
	// Fill verifies internally without echoing the value in the result.
	const nick = await approveAct({ action: "fill", ref: nicknameRef, value: "NickName10" });
	assert.equal(nick.result.outcome, "performed");
	assert.doesNotMatch(JSON.stringify(nick.result), /NickName10/);
	const stubborn = await approveAct({ action: "fill", ref: stubbornRef, value: "Wanted10" });
	assert.match(stubborn.result.error, /did not verify/);
	assert.doesNotMatch(JSON.stringify(stubborn.result), /Wanted10|Changed/);
	// Selecting by exact label returns only its bounded label, then a dependent
	// province select enables and verifies against its chosen label.
	const canada = await approveAct({ action: "select", ref: countryRef, value: "Canada" });
	assert.equal(canada.result.outcome, "performed");
	assert.equal(canada.result.selection, "Canada");
	assert.doesNotMatch(JSON.stringify(canada.result), /"ca"/);
	assert.equal((await call("blink_act", { action: "wait", expectText: "Province ready" })).outcome, "verified");
	const observed11 = await call("blink_observe", {});
	assert.match(observed11.snapshot, /options:.*Ontario.*Quebec/);
	const ontario = await approveAct({ action: "select", ref: refFor(observed11.snapshot, /\[(e\d+)\] combobox Province \(select\)/), value: "Ontario" });
	assert.equal(ontario.result.outcome, "performed");
	assert.equal(ontario.result.selection, "Ontario");
	assert.equal((await call("blink_act", { action: "hover", ref: refFor(observed11.snapshot, /\[(e\d+)\] textbox\s+\(input; describedby=Recipient\)/) })).outcome, "performed");

	// Layer 4: the landed-tab gate rechecks a transient inconclusive probe once on the
	// same live page (exactly one navigation), a persistently unchecked page fails
	// closed, a real challenge stops at once, and a standalone native select whose
	// change handler replaces the control still verifies by a fresh read of the same
	// unique select (same DOM id, origin and label) after its single dispatch; a
	// replacement carrying a different selection fails closed with no replay.
	const landedTransient = await call("blink_open", { url: `${url}layer4-transient` });
	assert.equal(landedTransient.outcome, "navigated", landedTransient.error);
	assert.equal(layer4Hits["layer4-transient"], 1, "transient landing probe rechecked without re-navigation");
	assert.match((await call("blink_observe", {})).snapshot, /Search4/);
	const landedStuck = await call("blink_open", { url: `${url}layer4-stuck` });
	assert.match(landedStuck.error, /could not be checked/);
	assert.equal(layer4Hits["layer4-stuck"], 1, "persistently unchecked landing never re-navigates");
	const landedChallenge = await call("blink_open", { url: `${url}layer4-challenge` });
	assert.match(landedChallenge.error, /sign-in or verification form is visible/);
	assert.equal(layer4Hits["layer4-challenge"], 1);
	await call("blink_open", { url: `${url}layer4sel` });
	const observedL4 = await call("blink_observe", {});
	const replace4Ref = refFor(observedL4.snapshot, /\[(e\d+)\] combobox Replace4 \(select\)/);
	const replaceBad4Ref = refFor(observedL4.snapshot, /\[(e\d+)\] combobox ReplaceBad4 \(select\)/);
	// The change handler replaces the select node, so the confirming locator is stale;
	// the fresh identity read verifies the carried-over selection, one dispatch only.
	const replaced4 = await approveAct({ action: "select", ref: replace4Ref, value: "Go4" });
	assert.equal(replaced4.result.outcome, "performed", replaced4.result.error);
	assert.equal(replaced4.result.selection, "Go4");
	assert.equal(replaced4.messages.length, 1);
	assert.match((await call("blink_extract", { mode: "text", query: "Changed4" })).data.text, /Changed4:1/, "select dispatched exactly once, never replayed");
	// A replacement that re-selects a different option fails closed: distinct verify
	// error, still exactly one change event, and no selection is reported.
	const replacedBad4 = await approveAct({ action: "select", ref: replaceBad4Ref, value: "GoBad4" });
	assert.match(replacedBad4.result.error, /did not verify/);
	assert.equal(replacedBad4.result.selection, undefined);
	assert.equal(replacedBad4.messages.length, 1);
	assert.match((await call("blink_extract", { mode: "text", query: "Changed4" })).data.text, /Changed4:2/, "mismatched replacement dispatched exactly once, never replayed");

	await call("blink_open", { url: `${url}interaction` });
	const editFrame = async () => {
		const snapshot = await call("blink_observe", {});
		const ref = refFor(snapshot.snapshot, /\[(e\d+)\] textbox Document content/);
		return approveAct({ action: "fill", ref, value: "Document draft" });
	};
	assert.match(await command("config"), /interact: balanced/i);
	await command("config", "interact strict");
	assert.match((await editFrame()).result.error, /Strict interaction/);
	await command("config", "interact balanced");
	const frameEdit = await editFrame();
	assert.equal(frameEdit.result.outcome, "performed", frameEdit.result.error);
	assert.match(frameEdit.messages[0], /unidentified frame on http:/);
	const saveRef = refFor((await call("blink_observe", {})).snapshot, /\[(e\d+)\] button Save/);
	const save = await approveAct({ action: "click", ref: saveRef });
	assert.match(save.messages[0], /Allow click on http:/);
	assert.doesNotMatch(save.messages[0], /\u200b/);
	const setFullInteraction = approved => extension.commands.get("blink").handler("config interact full", {
		hasUI: true, ui: { notify: () => {}, confirm: async () => approved },
	});
	await setFullInteraction(false);
	assert.match(await command("config"), /interact: balanced/i);
	await setFullInteraction(true);
	assert.match(await command("config"), /interact: full/i);
	const privateRef = refFor((await call("blink_observe", {})).snapshot, /\[(e\d+)\] textbox Passcode/);
	const privateEdit = await approveAct({ action: "fill", ref: privateRef, value: "fixture-only" });
	assert.equal(privateEdit.result.outcome, "performed", privateEdit.result.error);
	assert.match(privateEdit.messages[0], /Sensitive target/);
	assert.doesNotMatch(privateEdit.messages[0], /fixture-only/);
	await command("config", "interact balanced");
	await call("blink_open", { url: `${url}flattened` });
	const flattened = await call("blink_observe", {});
	assert.equal(flattened.outcome, "observed", flattened.error);
	if (!flattened.snapshot.includes("Safe flattened prose")) assert.match(flattened.omitted ?? "", /controls only/);
	assert.doesNotMatch(JSON.stringify(flattened), /PRIVATE_FORMATTED/);
	const flattenedTitleRef = refFor(flattened.snapshot, /\[(e\d+)\] textbox Document title \(input\)/);
	assert.equal((await approveAct({ action: "fill", ref: flattenedTitleRef, value: "Updated title" })).result.outcome, "performed");
	const flattenedText = await call("blink_extract", { mode: "text" });
	assert.equal(flattenedText.outcome, "extracted", flattenedText.error);
	assert.match(flattenedText.data.text, /Safe flattened prose/);
	assert.doesNotMatch(JSON.stringify(flattenedText), /PRIVATE_FORMATTED/);

	// Layer 11: region-scoped contents waits (incl. populated-table minRows), region-scoped
	// extraction, embedded-frame diagnostics with explicit frame extraction (separate
	// sanitized source, no silent merge), and token-boundary redaction reported by count.
	// The "grad" search/textarea value collides with "Upgraded"/"Grade" text and the
	// hidden/numeric field values echo below: token echoes mask, substring neighbours survive.
	const port11 = new URL(url).port;
	await call("blink_open", { url: `${url}layer11` });
	const observedL11 = await call("blink_observe", {});
	assert.match(observedL11.snapshot, /Upgraded/);
	assert.match(observedL11.snapshot, /18500/);
	assert.ok((observedL11.redacted ?? 0) >= 1);
	// Snapshot frame content/refs are pre-existing accessibility behaviour; the frames
	// diagnostics below are what disclose each frame's origin/accessibility explicitly.
	assert.equal(observedL11.frames?.length, 2);
	assert.equal(observedL11.frames[0].name, "previewFrame");
	assert.equal(observedL11.frames[0].accessible, true);
	assert.equal(observedL11.frames[0].origin, new URL(url).origin);
	assert.equal(observedL11.frames[1].name, "crossFrame-[redacted]");
	assert.equal(observedL11.frames[1].accessible, false);
	assert.equal(observedL11.frames[1].origin, `http://localhost:${port11}`);
	// minRows waits out the empty skeleton rows; expectText waits inside its region.
	const rowsWait = await call("blink_act", { action: "wait", minRows: 2, region: "Grades" });
	assert.equal(rowsWait.outcome, "verified");
	assert.equal(rowsWait.rows, 3);
	assert.equal((await call("blink_act", { action: "wait", expectText: "Grades ready", region: "Grades" })).outcome, "verified");
	// Invalid wait shapes fail validation before anything runs.
	assert.match((await call("blink_act", { action: "wait" })).error, /Wait takes expectText, minRows and\/or minItems/);
	assert.match((await call("blink_act", { action: "wait", minRows: 0 })).error, /minRows/);
	assert.match((await call("blink_act", { action: "click", ref: "e1", minRows: 2 })).error, /minRows is only for wait/);
	// Standalone milliseconds wait: bounded abortable pause alone (no ref/conditions),
	// actually elapses, cancels promptly, and leaves sibling refs reusable.
	const delayStart = Date.now();
	assert.equal((await call("blink_act", { action: "wait", milliseconds: 300 })).outcome, "performed");
	assert.ok(Date.now() - delayStart >= 250, "milliseconds wait must actually elapse");
	assert.match((await call("blink_act", { action: "wait", milliseconds: 0 })).error, /milliseconds must be/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 5001 })).error, /milliseconds must be/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 1.5 })).error, /milliseconds must be/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: "300" })).error, /milliseconds must be/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 100, expectText: "Grades ready" })).error, /milliseconds alone/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 100, minItems: 1 })).error, /milliseconds alone/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 100, ref: "e1" })).error, /milliseconds alone/);
	assert.match((await call("blink_act", { action: "wait", milliseconds: 100, region: "Grades" })).error, /Region scopes/);
	assert.match((await call("blink_act", { action: "click", ref: "e1", milliseconds: 100 })).error, /milliseconds is only for wait/);
	const searchRef11 = refFor(observedL11.snapshot, /\[(e\d+)\] textbox Search/);
	assert.equal((await call("blink_act", { action: "scroll", ref: searchRef11 })).outcome, "performed");
	const cancelCtl = new AbortController();
	const cancelStart = Date.now();
	const cancelReplyPromise = extension.tools.get("blink_act").definition.execute("fixture", { action: "wait", milliseconds: 2000 }, cancelCtl.signal, undefined, { hasUI: true, ui: { confirm: async () => true } });
	setTimeout(() => cancelCtl.abort(), 100);
	const cancelReply = await cancelReplyPromise;
	assert.ok(Date.now() - cancelStart < 1500, "cancelled milliseconds wait must return promptly");
	assert.match(JSON.parse(cancelReply.content[0].text).error, /Wait cancelled/);
	// Batch shares the same wait form and deadline: valid pause, mixed-form rejection
	// before anything runs, and a pause cut short by the batch deadline.
	const delayTabId = (await call("blink_tabs", { action: "list" })).tabs[0].tabId;
	assert.ok(delayTabId);
	const batchDelay = await call("blink_batch", { steps: [{ op: "act", tabId: delayTabId, request: { action: "wait", milliseconds: 200 } }] });
	assert.equal(batchDelay.outcome, "completed");
	assert.equal(batchDelay.steps[0].status, "ok");
	assert.equal(batchDelay.steps[0].outcome, "performed");
	const batchMixed = await call("blink_batch", { steps: [{ op: "act", tabId: delayTabId, request: { action: "wait", milliseconds: 100, expectText: "Ready" } }] });
	assert.match(batchMixed.error, /milliseconds alone/);
	assert.equal(batchMixed.steps.length, 0);
	const batchDeadlineStart = Date.now();
	const batchDeadline = await call("blink_batch", { timeoutMs: 200, steps: [{ op: "act", tabId: delayTabId, request: { action: "wait", milliseconds: 2000 } }] });
	assert.ok(Date.now() - batchDeadlineStart < 1500, "batch deadline must cut a milliseconds wait short");
	assert.equal(batchDeadline.outcome, "cancelled");
	assert.match(batchDeadline.steps[0].cause, /deadline|cancelled/i);
	// Scoped expectText verifies an approved click; the same text outside the named
	// region never verifies (shell/other-region matches do not count), even though it
	// is visible elsewhere on the page.
	const loadRef = refFor(observedL11.snapshot, /\[(e\d+)\] button Load grades/);
	const loaded = await approveAct({ action: "click", ref: loadRef, expectText: "Loaded grades", region: "Grades" });
	assert.equal(loaded.result.outcome, "verified");
	assert.equal(loaded.messages.length, 1);
	assert.match((await call("blink_act", { action: "wait", expectText: "Loaded grades", region: "Preview" })).error, /Could not verify the expected text/);
	// Region-scoped extraction, and the distinct region-miss error.
	const gradesOnly = await call("blink_extract", { mode: "text", region: "Grades" });
	assert.doesNotMatch(gradesOnly.data.text, /Preview ready|Upgraded/);
	const scopedTables = await call("blink_extract", { mode: "tables", region: "Grades" });
	assert.equal(scopedTables.outcome, "extracted");
	assert.equal(scopedTables.data.tables[0].headings[1], "Grade");
	assert.match(JSON.stringify(scopedTables.data.tables), /Math/);
	assert.match(JSON.stringify(scopedTables.data.tables), /850/);
	assert.equal(scopedTables.data.source, `${url}layer11`);
	const previewExtract = await call("blink_extract", { mode: "text", region: "Preview" });
	assert.match(previewExtract.data.text, /Preview ready/);
	assert.doesNotMatch(previewExtract.data.text, /Loaded grades|Math/);
	assert.match((await call("blink_extract", { mode: "text", region: "MissingRegion" })).error, /Region not found/);
	// Default extraction never merges frame content; hidden and numeric field echoes
	// are masked and reported, never returned, and diagnostics ride beside the data.
	const mainExtract = await call("blink_extract", { mode: "text" });
	assert.equal(mainExtract.outcome, "extracted");
	assert.match(mainExtract.data.text, /Upgraded/);
	assert.doesNotMatch(mainExtract.data.text, /Inner main frame text|Cross frame unique text|hiddensecretvalue/);
	assert.doesNotMatch(mainExtract.data.text, /(^|\n)777(?=\n|$)/);
	assert.ok((mainExtract.data.redacted ?? 0) >= 1);
	assert.equal(mainExtract.frames?.length, 2);
	assert.ok(mainExtract.frames.every(frame => !frame.selected));
	// Explicit frame extraction: own sanitized source, selected marker, values masked.
	const frameByName = await call("blink_extract", { mode: "tables", frame: "previewFrame" });
	assert.equal(frameByName.data.source, `${url}frame-main`);
	assert.match(JSON.stringify(frameByName.data.tables), /InnerRow/);
	assert.equal(frameByName.frames[0].selected, true);
	const crossExtract = await call("blink_extract", { mode: "text", frame: "#2" });
	assert.match(crossExtract.data.text, /Cross frame unique text/);
	assert.equal(crossExtract.data.source, `http://localhost:${port11}/frame-cross`);
	assert.doesNotMatch(JSON.stringify(crossExtract), /crossprivatevalue123|hiddensecretvalue|crossFrame-777/);
	const echoed = await call("blink_extract", { mode: "text", frame: "#2", query: "hiddensecretvalue" });
	assert.equal(echoed.data.text, "");
	assert.equal(crossExtract.frames[1].selected, true);
	assert.equal(crossExtract.frames[1].accessible, false);
	assert.match((await call("blink_extract", { mode: "text", frame: "nope" })).error, /Frame not found/);
	// Batch: read diagnostics, region/frame extracts and a minRows wait in one call;
	// an invalid flat frame value rejects the whole batch up front.
	const tab11 = (await call("blink_tabs", { action: "list" })).tabs[0].tabId;
	assert.ok(tab11);
	const batch11 = await call("blink_batch", {
		compact: false,
		steps: [
			{ op: "read", tabId: tab11 },
			{ op: "extract", tabId: tab11, mode: "tables", region: "Grades" },
			{ op: "extract", tabId: tab11, mode: "text", frame: "#1" },
			{ op: "act", tabId: tab11, request: { action: "wait", minRows: 2, region: "Grades" } },
		],
	});
	assert.equal(batch11.outcome, "completed");
	assert.equal(batch11.steps[0].frames?.[1].accessible, false);
	assert.match(JSON.stringify(batch11.steps[1].data.tables), /Math/);
	assert.match(batch11.steps[2].data.text, /Inner main frame text/);
	assert.equal(batch11.steps[2].frames[0].selected, true);
	assert.equal(batch11.steps[3].outcome, "verified");
	assert.ok((batch11.steps[3].rows ?? 0) >= 2);
	const badFrameBatch = await call("blink_batch", {
		steps: [{ op: "extract", tabId: tab11, mode: "text", frame: 123 }],
	});
	assert.ok(badFrameBatch.error);

	// Hidden-numeric coverage: ordinary type=hidden numeric metadata (600 inputs) must not mask coincidental
	// visible scores/prices/dates in observe, text/tables/frame extraction or batch, nor
	// withhold for inventory size; entered, CSS-hidden edited numeric, sensitive-named, shadow-secret,
	// unnamed hidden text and parent-frame hidden text echoes mask.
	await call("blink_open", { url: `${url}layer19` });
	const observed19 = await call("blink_observe", {});
	assert.equal(observed19.outcome, "observed", observed19.error);
	assert.match(observed19.snapshot, /Score 85 of 92/);
	assert.match(observed19.snapshot, /\$29\.99 due 2024-09-03 and lab 61 points/);
	assert.doesNotMatch(observed19.snapshot, /(^|\n)777(?=\n|$)/);
	assert.doesNotMatch(observed19.snapshot, /enteredvalue19|717171|838383|unnamedsecret19|shadowsecret19/);
	const text19 = await call("blink_extract", { mode: "text" });
	assert.match(observed19.snapshot, /Locale fr-CA/);
	assert.match(text19.data.text, /Locale fr-CA/);
	assert.equal(text19.outcome, "extracted", text19.error);
	assert.match(text19.data.text, /Score 85 of 92, tuition \$29\.99 due 2024-09-03 and lab 61 points/);
	assert.doesNotMatch(text19.data.text, /(^|\n)777(?=\n|$)|enteredvalue19|424242|717171|838383|hiddensecret19|unnamedsecret19|shadowsecret19/);
	const tables19 = await call("blink_extract", { mode: "tables" });
	assert.equal(tables19.outcome, "extracted", tables19.error);
	assert.deepEqual(tables19.data.tables[0].rows, [["Math19", "85"], ["Fees19", "$29.99"], ["Due19", "2024-09-03"]]);
	const frameText19 = await call("blink_extract", { mode: "text", frame: "#1" });
	assert.equal(frameText19.outcome, "extracted", frameText19.error);
	assert.match(frameText19.data.text, /Frame score 85 and 61/);
	assert.doesNotMatch(frameText19.data.text, /424242|717171|unnamedsecret19|shadowsecret19/);
	const frameTables19 = await call("blink_extract", { mode: "tables", frame: "frame19" });
	assert.deepEqual(frameTables19.data.tables[0].rows, [["FrameMath", "85"]], frameTables19.error);
	const tab19 = (await call("blink_tabs", { action: "list" })).tabs[0].tabId;
	assert.ok(tab19);
	const batch19 = await call("blink_batch", {
		compact: false,
		steps: [
			{ op: "extract", tabId: tab19, mode: "tables" },
			{ op: "extract", tabId: tab19, mode: "text", frame: "frame19" },
		],
	});
	assert.equal(batch19.outcome, "completed", batch19.error);
	assert.deepEqual(batch19.steps[0].data.tables[0].rows, [["Math19", "85"], ["Fees19", "$29.99"], ["Due19", "2024-09-03"]]);
	assert.match(batch19.steps[1].data.text, /Frame score 85 and 61/);
	assert.doesNotMatch(JSON.stringify(batch19), /424242|717171|enteredvalue19|hiddensecret19|unnamedsecret19|shadowsecret19/);

	// Source-aware protection beyond hidden numerics: 600 untouched defaults (distinct,
	// over the old inventory caps) matching repeated grade numbers must neither mask the
	// long table nor withhold it, while genuinely entered, sensitive-hidden and edited-select
	// echoes still mask in text/tables/batch, and the cross-frame inventory masks entered
	// echoes in an explicitly read frame.
	await call("blink_open", { url: `${url}layer20` });
	const tables20 = await call("blink_extract", { mode: "tables" });
	assert.equal(tables20.outcome, "extracted", tables20.error);
	assert.equal(tables20.data.tables[0].rows.length, 60);
	assert.deepEqual(tables20.data.tables[0].rows[0], ["Course20_0", "85"]);
	assert.deepEqual(tables20.data.tables[0].rows[7], ["Course20_7", "100"]);
	assert.doesNotMatch(JSON.stringify(tables20.data.tables), /\[redacted\]/);
	const text20 = await call("blink_extract", { mode: "text" });
	assert.equal(text20.outcome, "extracted", text20.error);
	assert.match(text20.data.text, /Score 85 of 92 and defaultword20 visible/);
	assert.match(text20.data.text, /defaultsel20 visible/);
	assert.doesNotMatch(text20.data.text, /enteredvalue20|sensitivetoken20|chosensel20/);
	const frame20 = await call("blink_extract", { mode: "text", frame: "frame20" });
	assert.equal(frame20.outcome, "extracted", frame20.error);
	assert.match(frame20.data.text, /Frame20 grade 85 and defaultword20/);
	assert.doesNotMatch(frame20.data.text, /enteredvalue20/);
	const frameTables20 = await call("blink_extract", { mode: "tables", frame: "frame20" });
	assert.deepEqual(frameTables20.data.tables[0].rows, [["FrameMath20", "85"]], frameTables20.error);
	const tab20 = (await call("blink_tabs", { action: "list" })).tabs[0].tabId;
	assert.ok(tab20);
	const batch20 = await call("blink_batch", { compact: false, steps: [
		{ op: "extract", tabId: tab20, mode: "tables" },
		{ op: "extract", tabId: tab20, mode: "text", frame: "frame20" },
	]});
	assert.equal(batch20.outcome, "completed", batch20.error);
	assert.equal(batch20.steps[0].data.tables[0].rows.length, 60);
	assert.match(batch20.steps[1].data.text, /Frame20 grade 85 and defaultword20/);
	assert.doesNotMatch(JSON.stringify(batch20), /enteredvalue20|sensitivetoken20|chosensel20/);
	await call("blink_open", { url: `${url}layer21` });
	const observed21 = await call("blink_observe", {});
	assert.equal(observed21.outcome, "observed", observed21.error);
	assert.match(observed21.snapshot, /Grade 85 stands and defaultword21 visible/);
	assert.doesNotMatch(observed21.snapshot, /enteredvalue21|privatemarker21/);

	// Layer 12: controls-only observation (dialogs/options kept, prose dropped),
	// targeted inspection by existing ref (compact, sibling refs preserved, stale
	// rejected, no field values), and grouped fill/select under one approval
	// (full preflight, per-step revalidation, partial progress without values).
	const actWithConfirm = async (params, decide, signal) => {
		const messages = [];
		const reply = await extension.tools.get("blink_act").definition.execute("fixture", params, signal ?? AbortSignal.timeout(30_000), undefined, {
			hasUI: true,
			ui: { confirm: async (_title, message) => { messages.push(message); return decide(message); } },
		});
		return { result: JSON.parse(reply.content[0].text), messages };
	};
	const refs12 = snap => ({
		name: refFor(snap, /\[(e\d+)\] textbox Name \(input\)/),
		bio: refFor(snap, /\[(e\d+)\] textbox Bio \(textarea\)/),
		country: refFor(snap, /\[(e\d+)\] combobox Country12 \(select\)/),
		code: refFor(snap, /\[(e\d+)\] textbox One-time code \(contenteditable\)/),
		stubborn: refFor(snap, /\[(e\d+)\] textbox Stubborn12 \(input\)/),
		trigger: refFor(snap, /\[(e\d+)\] textbox Trigger12 \(input\)/),
		victim: refFor(snap, /\[(e\d+)\] textbox Victim12 \(input\)/),
		recipient: refFor(snap, /\[(e\d+)\] textbox Recipient12 \(input\)/),
	});
	await call("blink_open", { url: `${url}layer12` });
	const full12 = await call("blink_observe", {});
	assert.match(full12.snapshot, /unique-prose-xyzzy|Layer12 heading prose/);
	const controls12 = await call("blink_observe", { controlsOnly: true });
	assert.doesNotMatch(controls12.snapshot, /unique-prose-xyzzy|Layer12 heading prose|Dialog words/);
	assert.match(controls12.snapshot, /dialog Compose12 \(blocking\)/);
	assert.ok(controls12.snapshot.indexOf("dialog Compose12") < controls12.snapshot.indexOf("Send12"));
	assert.ok(controls12.snapshot.indexOf("Send12") < controls12.snapshot.indexOf("end dialog"));
	assert.match(controls12.snapshot, /options:.*Canada.*France \(selected\)/);
	assert.ok(controls12.snapshot.length < full12.snapshot.length);
	assert.ok(controls12.refs >= 8);
	const c12 = refs12(controls12.snapshot);
	// Targeted inspection: one compact line (plus options/dialog context), no values,
	// and sibling refs survive it untouched.
	const seenName = await call("blink_observe", { ref: c12.name });
	assert.equal(seenName.outcome, "observed");
	assert.equal(seenName.refs, 1);
	assert.equal(seenName.snapshot.trim().split("\n").length, 1);
	assert.match(seenName.snapshot, new RegExp(`\\[${c12.name}\\] textbox Name \\((input)\\)`));
	const seenCountry = await call("blink_observe", { ref: c12.country });
	assert.equal(seenCountry.snapshot.trim().split("\n").length, 2);
	assert.match(seenCountry.snapshot, /options:.*Canada/);
	const seenRecipient = await call("blink_observe", { ref: c12.recipient });
	assert.match(seenRecipient.snapshot, /dialog Compose12 \(blocking\)/);
	assert.match(seenRecipient.snapshot, /end dialog/);
	assert.match((await call("blink_observe", { ref: "e999999" })).error, /missing or changed/);
	assert.match((await call("blink_observe", { ref: "nope" })).error, /ref like e3/);
	assert.match((await call("blink_observe", { controlsOnly: "yes" })).error, /controlsOnly/);
	assert.equal((await call("blink_act", { action: "scroll", ref: c12.victim })).outcome, "performed");
	// Grouped success: one approval naming origin, safe labels and JSON-escaped values;
	// the result carries refs/actions (and a select label) but never typed values.
	const gRefs = refs12((await call("blink_observe", {})).snapshot);
	const grouped = await approveAct({ fields: [
		{ ref: gRefs.name, value: "Alice12" },
		{ ref: gRefs.bio, value: "line1\nline2" },
		{ ref: gRefs.country, action: "select", value: "Canada" },
	] });
	assert.equal(grouped.result.outcome, "grouped");
	assert.deepEqual(grouped.result.results.map(r => [r.ref, r.action]), [[gRefs.name, "fill"], [gRefs.bio, "fill"], [gRefs.country, "select"]]);
	assert.equal(grouped.result.results[2].selection, "Canada");
	assert.doesNotMatch(JSON.stringify(grouped.result), /Alice12|line1|line2/);
	assert.equal(grouped.messages.length, 1);
	assert.ok(grouped.messages[0].includes(new URL(url).origin));
	assert.match(grouped.messages[0], /\[e\d+\] fill: "textbox Name \(input\)" = "Alice12"/);
	assert.ok(grouped.messages[0].includes("line1\\nline2"));
	assert.match(grouped.messages[0], /select: "combobox Country12 \(select\)" = "Canada"/);
	// Dispatched refs are consumed; an ungrouped sibling stays reusable (targeted here).
	assert.match((await call("blink_observe", { ref: gRefs.name })).error, /missing or changed/);
	assert.equal((await call("blink_observe", { ref: gRefs.recipient })).outcome, "observed");
	// Denial and cancellation during approval run nothing and leave every ref intact.
	const dRefs = refs12((await call("blink_observe", {})).snapshot);
	const denied = await actWithConfirm({ fields: [
		{ ref: dRefs.name, value: "Nope12" }, { ref: dRefs.country, value: "Canada" },
	] }, () => false);
	assert.match(denied.result.error, /Approval denied/);
	assert.deepEqual(denied.result.results, []);
	assert.equal(denied.messages.length, 1);
	assert.equal((await call("blink_observe", { ref: dRefs.name })).outcome, "observed");
	const controller = new AbortController();
	const cancelled = await actWithConfirm({ fields: [{ ref: dRefs.name, value: "Nope12" }] }, () => { controller.abort(); return true; }, controller.signal);
	assert.match(cancelled.result.error, /cancelled/i);
	assert.deepEqual(cancelled.result.results, []);
	assert.equal((await call("blink_observe", { ref: dRefs.name })).outcome, "observed");
	// Preflight rejects the whole list before any prompt: duplicates, over-cap,
	// non-fill/select actions, sensitive fields and stale refs dispatch nothing.
	const pRefs = refs12((await call("blink_observe", {})).snapshot);
	for (const [fields, pattern] of [
		[[{ ref: pRefs.name, value: "x" }, { ref: pRefs.name, value: "y" }], /distinct refs/],
		[Array.from({ length: 9 }, (_, i) => ({ ref: `e900${i + 1}`, value: "x" })), /1 to 8/],
		[[{ ref: pRefs.name, value: "x", action: "click" }], /only fill and select/],
		[[{ ref: pRefs.name, value: "ShouldNotApply12" }, { ref: pRefs.code, value: "secretvalue12" }], /Sensitive field blocked/],
		[[{ ref: pRefs.name, value: "x" }, { ref: "e999999", value: "y" }], /missing or changed/],
	]) {
		const failed = await approveAct({ fields });
		assert.match(failed.result.error, pattern);
		assert.deepEqual(failed.result.results, []);
		assert.deepEqual(failed.messages, []);
		assert.doesNotMatch(JSON.stringify(failed.result), /ShouldNotApply12|secretvalue12/);
		assert.equal((await call("blink_observe", { ref: pRefs.name })).outcome, "observed");
	}
	// Grouped fields never enter blink_batch, whose single fill stays approval-gated.
	const tab12 = (await call("blink_tabs", { action: "list" })).tabs[0].tabId;
	const batchFields = await call("blink_batch", { steps: [{ op: "act", tabId: tab12, request: { fields: [{ ref: pRefs.name, value: "x" }] } }] });
	assert.ok(batchFields.error);
	const batchFill = await call("blink_batch", { steps: [{ op: "act", tabId: tab12, request: { action: "fill", ref: pRefs.name, value: "x" } }] });
	assert.equal(batchFill.steps[0].status, "approval-required");
	assert.equal((await call("blink_observe", { ref: pRefs.name })).outcome, "observed");
	// Partial progress: a field whose actual value will not verify stops the group
	// after the earlier field, reporting refs only and consuming dispatched refs.
	const vRefs = refs12((await call("blink_observe", {})).snapshot);
	const partial = await approveAct({ fields: [
		{ ref: vRefs.name, value: "Kept12" }, { ref: vRefs.stubborn, value: "Wanted12" },
	] });
	assert.match(partial.result.error, /did not verify/);
	assert.deepEqual(partial.result.results.map(r => r.ref), [vRefs.name]);
	assert.doesNotMatch(JSON.stringify(partial.result), /Kept12|Wanted12|Changed/);
	assert.equal(partial.messages.length, 1);
	assert.match((await call("blink_observe", { ref: vRefs.name })).error, /missing or changed/);
	assert.match((await call("blink_observe", { ref: vRefs.stubborn })).error, /missing or changed/);
	// Partial progress: an earlier fill replacing a later control stops the group
	// as stale at that step, with no later dispatch and no values reported.
	const sRefs = refs12((await call("blink_observe", {})).snapshot);
	const staleMid = await approveAct({ fields: [
		{ ref: sRefs.trigger, value: "go12" }, { ref: sRefs.victim, value: "never12" },
	] });
	assert.match(staleMid.result.error, /missing or changed/);
	assert.deepEqual(staleMid.result.results.map(r => [r.ref, r.action]), [[sRefs.trigger, "fill"]]);
	assert.doesNotMatch(JSON.stringify(staleMid.result), /go12|never12/);
	assert.equal(staleMid.messages.length, 1);

	// A compact view can expose controls beyond the full snapshot's character budget.
	assert.doesNotMatch(full12.snapshot, /BelowFold/);
	const compact = await call("blink_observe", { controlsOnly: true });
	const late = refFor(compact.snapshot, /\[(e\d+)\] textbox BelowFold/);
	const belowFold = await approveAct({ fields: [{ ref: late, value: "Reachable" }] });
	assert.equal(belowFold.result.outcome, "grouped");

	// Layer 22: blink_observe query finds controls by sanitized label across a busy
	// page (past the full snapshot budget), duplicates included with fresh refs that
	// replace the tab's refs; prose, hidden text and entered values never match, and
	// invalid view combinations are rejected before any capture.
	await call("blink_open", { url: `${url}layer22` });
	const full22 = await call("blink_observe", {});
	assert.equal(full22.truncated, true);
	assert.doesNotMatch(full22.snapshot, /My Home/);
	const stale22 = refFor(full22.snapshot, /\[(e\d+)\] textbox QueryName22/);
	const homes22 = await call("blink_observe", { query: "mY hOmE" });
	assert.equal(homes22.outcome, "observed", homes22.error);
	assert.equal(homes22.matches, 3);
	assert.equal(homes22.refs, 3);
	assert.equal(homes22.truncated, false);
	const homeRefs22 = [...homes22.snapshot.matchAll(/\[(e\d+)\] (?:button|link) [Mm]y [Hh]ome/g)].map(match => match[1]);
	assert.equal(new Set(homeRefs22).size, 3);
	// A query publishes fresh refs and replaces the tab's previous ones.
	assert.match((await call("blink_observe", { ref: stale22 })).error, /missing or changed/);
	assert.equal((await call("blink_observe", { ref: homeRefs22[0] })).refs, 1);
	// The middle duplicate's own ref clicks that duplicate, not the first match.
	assert.equal((await call("blink_act", { action: "click", ref: homeRefs22[1] })).outcome, "performed");
	const afterClick22 = await call("blink_observe", {});
	assert.match(afterClick22.snapshot, /Clicked B22/);
	assert.doesNotMatch(afterClick22.snapshot, /Clicked [AC]22/);
	// Explicit no-match: prose, hidden values and entered field values are not labels.
	for (const miss22 of ["NoSuchControl22", "proseonly22", "HiddenQuery22", "EnteredQuery22"]) {
		const none22 = await call("blink_observe", { query: miss22 });
		assert.equal(none22.matches, 0, miss22);
		assert.equal(none22.refs, 0, miss22);
		assert.equal(none22.snapshot, "", miss22);
		assert.match(none22.omitted, /no control label matches the query/, miss22);
	}
	// A field matches by its label only and its entered/default value never prints.
	const named22 = await call("blink_observe", { query: "QueryName22" });
	assert.equal(named22.matches, 1);
	assert.match(named22.snapshot, /textbox QueryName22 \(input\)/);
	assert.doesNotMatch(named22.snapshot, /EnteredQuery22/);
	// A matched select keeps its bounded options line.
	const list22 = await call("blink_observe", { query: "Home list22" });
	assert.equal(list22.matches, 1);
	assert.match(list22.snapshot, /combobox Home list22 \(select\)/);
	assert.match(list22.snapshot, /options:.*Alpha22.*Beta22 \(selected\)/);
	// More duplicates than the cap come back partial, never silently truncated.
	const dups22 = await call("blink_observe", { query: "DupTarget22" });
	assert.equal(dups22.matches, 32);
	assert.equal(dups22.refs, 32);
	assert.equal(dups22.truncated, true);
	assert.match(dups22.omitted, /capped at 32/);
	// Invalid queries and view combinations are rejected before any capture.
	for (const [bad22, pattern22] of [
		[{ query: "My Home", ref: "e1" }, /only one view/],
		[{ query: "My Home", controlsOnly: true }, /only one view/],
		[{ query: "   " }, /short literal query/],
		[{ query: "x".repeat(161) }, /short literal query/],
		[{ query: "<script>" }, /short literal query/],
		[{ query: 42 }, /short literal query/],
	]) {
		assert.match((await call("blink_observe", bad22)).error, pattern22);
	}

	// Layer 13: user-approved saved sites (safe landing URLs only, separate from open
	// origins, never an authentication claim), local PNG/PDF capture with an explicit
	// destination prompt, and unsaved-Blink-edit warnings on navigation, close and reset.
	const sitesFile = join(home, ".pi", "blink", "sites.json");
	const exportsDir = join(home, ".pi", "blink", "exports");
	const origin13 = new URL(url).origin;
	const dash13Url = `${url}dash13`;
	const executeTool = async (toolName, params, ctx) => {
		const reply = await extension.tools.get(toolName).definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, ctx);
		assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER/i);
		return JSON.parse(reply.content[0].text);
	};
	const confirmCtx = (decide, messages = []) => ({
		hasUI: true,
		ui: { confirm: async (_title, message) => { messages.push(message); return decide(message); } },
	});
	const commandUi = async (subcommand, args, decide, messages = []) => {
		const notes = [];
		await extension.commands.get("blink").handler([subcommand, args].filter(Boolean).join(" "), {
			hasUI: true,
			ui: {
				notify: text => notes.push(text),
				confirm: async (_title, message) => { messages.push(message); return decide(message); },
			},
		});
		return { text: notes.join("\n"), messages };
	};
	// Discovery starts from the saved/open lists (no history): empty saved sites, the
	// managed origin already open reported separately, and no authentication wording.
	await call("blink_open", { url: `${url}layer13` });
	const emptySites = await call("blink_sites", { action: "list" });
	assert.deepEqual(emptySites.sites, []);
	assert.ok(emptySites.openOrigins.includes(origin13));
	assert.doesNotMatch(JSON.stringify(emptySites), /authenticated/i);
	await assert.rejects(readFile(sitesFile, "utf8"));
	// Unsafe bookmark URLs (credentials, query, fragment, secret-looking segment,
	// non-web scheme) reject before any prompt and create no file.
	for (const badUrl of [
		"https://user:pass@example.com/dash",
		`${dash13Url}?token=abc123`,
		`${dash13Url}#frag`,
		`${url}session/abc123tokenxyz`,
		"javascript:alert(1)",
	]) {
		const rejected = await call("blink_sites", { action: "add", url: badUrl });
		assert.ok(rejected.error, badUrl);
	}
	assert.deepEqual((await call("blink_sites", { action: "list" })).sites, []);
	await assert.rejects(readFile(sitesFile, "utf8"));
	// Saving needs explicit approval naming the exact safe URL: denial and no-UI both
	// save nothing and create no file.
	const addMessages = [];
	const deniedAdd = await executeTool("blink_sites", { action: "add", url: dash13Url }, confirmCtx(() => false, addMessages));
	assert.match(deniedAdd.error, /did not approve/);
	assert.equal(addMessages.length, 1);
	assert.ok(addMessages[0].includes(dash13Url));
	assert.match(addMessages[0], /does not sign you in/);
	assert.match((await executeTool("blink_sites", { action: "add", url: dash13Url }, undefined)).error, /did not approve/);
	await assert.rejects(readFile(sitesFile, "utf8"));
	// Approved saving persists the landing URL only, is idempotent, and explicit open
	// navigates a new managed tab to it (still not a sign-in claim).
	const savedDash = await call("blink_sites", { action: "add", url: dash13Url });
	assert.equal(savedDash.outcome, "saved");
	assert.equal(savedDash.site.url, dash13Url);
	assert.equal(savedDash.site.origin, origin13);
	assert.equal(JSON.parse(await readFile(sitesFile, "utf8")).sites[0].url, dash13Url);
	const duplicateDash = await call("blink_sites", { action: "add", url: dash13Url });
	assert.equal(duplicateDash.alreadySaved, true);
	assert.equal(duplicateDash.site.id, savedDash.site.id);
	const openedDash = await call("blink_sites", { action: "open", id: savedDash.site.id });
	assert.equal(openedDash.outcome, "opened");
	assert.equal(openedDash.site.id, savedDash.site.id);
	assert.equal(openedDash.origin, origin13);
	assert.match((await call("blink_observe", {})).snapshot, /Dashboard13 landing/);
	// Removal needs approval too; the typed command is approval for add/remove/open.
	const removeMessages = [];
	assert.match((await executeTool("blink_sites", { action: "remove", id: savedDash.site.id }, confirmCtx(() => false, removeMessages))).error, /did not approve/);
	assert.ok(removeMessages[0].includes(dash13Url));
	assert.equal((await call("blink_sites", { action: "list" })).sites.length, 1);
	assert.equal((await call("blink_sites", { action: "remove", id: savedDash.site.id })).outcome, "removed");
	assert.equal((await call("blink_sites", { action: "list" })).sites.length, 0);
	assert.deepEqual(JSON.parse(await readFile(sitesFile, "utf8")).sites, []);
	assert.match((await call("blink_sites", { action: "remove", id: savedDash.site.id })).error, /Unknown saved site/);
	assert.match(await command("sites", `add ${dash13Url}`), /Saved site/);
	assert.match(await command("sites", `add ${dash13Url}`), /does not sign you in/);
	const commandList = await command("sites");
	assert.match(commandList, /Saved sites/);
	assert.match(commandList, /Already open in managed tabs/);
	assert.ok(commandList.includes(dash13Url));
	assert.ok(commandList.includes(origin13));
	// Saving the active page records origin + pathname only: its live query is neither
	// shown in the approval prompt nor stored, and denial saves nothing.
	await call("blink_open", { url: `${url}layer13?token=shouldnotstore13` });
	const currentMessages = [];
	const deniedCurrent = await commandUi("sites", "add", () => false, currentMessages);
	assert.match(deniedCurrent.text, /did not approve/);
	assert.ok(currentMessages[0].includes(`${url}layer13`));
	assert.doesNotMatch(currentMessages[0], /shouldnotstore13/);
	assert.equal((await call("blink_sites", { action: "list" })).sites.length, 1);
	assert.match((await commandUi("sites", "add", () => true)).text, /Saved site/);
	const storedSites = await readFile(sitesFile, "utf8");
	assert.doesNotMatch(storedSites, /shouldnotstore13/);
	assert.ok(JSON.parse(storedSites).sites.some(site => site.url === `${url}layer13`));
	// Capture: explicit approval shows origin, exact local destination and the
	// unredacted risk; artifacts are real PNG/PDF under the private exports folder,
	// unique per capture, and only metadata (never page content) returns.
	const captureWith = async (params, decide, useUi = true) => {
		const messages = [];
		const result = await executeTool("blink_capture", params, useUi ? confirmCtx(decide, messages) : undefined);
		return { result, messages };
	};
	const pngCap = await captureWith({ format: "png" }, () => true);
	assert.equal(pngCap.result.outcome, "exported");
	assert.equal(pngCap.result.format, "png");
	assert.ok(pngCap.result.bytes > 0);
	assert.ok(pngCap.result.path.startsWith(exportsDir));
	assert.match(pngCap.result.path, /\.png$/);
	assert.equal(pngCap.result.origin, origin13);
	assert.doesNotMatch(JSON.stringify(pngCap.result), /Layer13 booking/);
	assert.ok(pngCap.messages[0].includes(origin13));
	assert.ok(pngCap.messages[0].includes(pngCap.result.path));
	assert.match(pngCap.messages[0], /unredacted/);
	assert.match(pngCap.messages[0], /never sent to the model/);
	assert.equal((await readFile(pngCap.result.path)).subarray(0, 4).toString("hex"), "89504e47");
	const pdfCap = await captureWith({ format: "pdf" }, () => true);
	assert.equal(pdfCap.result.format, "pdf");
	assert.notEqual(pdfCap.result.path, pngCap.result.path);
	assert.equal((await readFile(pdfCap.result.path)).subarray(0, 5).toString(), "%PDF-");
	const pngCap2 = await captureWith({ format: "png" }, () => true);
	assert.notEqual(pngCap2.result.path, pngCap.result.path);
	// Denial, no-UI and caller-chosen paths write nothing (the denied destination is
	// removed, and the exports listing is unchanged afterwards).
	const exportsBefore = (await readdir(exportsDir)).sort();
	const deniedCap = await captureWith({ format: "png" }, () => false);
	assert.match(deniedCap.result.error, /did not approve/);
	const deniedPath = deniedCap.messages[0].match(/Destination: (.+)/)?.[1];
	assert.ok(deniedPath);
	await assert.rejects(readFile(deniedPath));
	assert.deepEqual((await readdir(exportsDir)).sort(), exportsBefore);
	assert.match((await captureWith({ format: "png" }, () => true, false)).result.error, /did not approve/);
	assert.deepEqual((await readdir(exportsDir)).sort(), exportsBefore);
	assert.ok((await call("blink_capture", { format: "png", path: "C:/evil13.png" })).error);
	assert.deepEqual((await readdir(exportsDir)).sort(), exportsBefore);
	// A login challenge page is never captured.
	await call("blink_open", { url: `${url}login13` });
	assert.match((await captureWith({ format: "pdf" }, () => true)).result.error, /Sign-in required: a sign-in or verification form is visible/);
	assert.deepEqual((await readdir(exportsDir)).sort(), exportsBefore);
	// Unsaved Blink edits: a dispatched fill marks the tab, navigation is blocked on
	// denial or no UI (page unchanged), proceeds on approval, and the mark clears.
	await call("blink_open", { url: `${url}layer13` });
	const snap13 = await call("blink_observe", {});
	const draftRef13 = refFor(snap13.snapshot, /\[(e\d+)\] textbox Draft13/);
	const stubRef13 = refFor(snap13.snapshot, /\[(e\d+)\] textbox Stubborn13/);
	assert.equal((await approveAct({ action: "fill", ref: draftRef13, value: "Draft13 text", expectText: "Draft13 typed" })).result.outcome, "verified");
	assert.equal((await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active)?.unsavedEdits, true);
	const navMessages = [];
	assert.match((await executeTool("blink_open", { url: dash13Url }, confirmCtx(() => false, navMessages))).error, /unsaved/);
	assert.match(navMessages[0], /may contain edits/);
	assert.match(navMessages[0], /cannot confirm/);
	assert.match((await call("blink_observe", {})).snapshot, /Layer13 booking/);
	assert.match((await executeTool("blink_open", { url: dash13Url }, undefined)).error, /unsaved/);
	assert.match((await call("blink_observe", {})).snapshot, /Layer13 booking/);
	const navOkMessages = [];
	const approvedNav = await executeTool("blink_open", { url: dash13Url }, confirmCtx(() => true, navOkMessages));
	assert.equal(approvedNav.outcome, "navigated");
	assert.equal(navOkMessages.length, 1);
	assert.equal((await executeTool("blink_open", { url: `${url}layer13` }, undefined)).outcome, "navigated");
	// A partially completed group marks the tab too; closing warns (denial keeps the
	// tab), approval closes it, and reset likewise asks before discarding edits.
	const snap13b = await call("blink_observe", {});
	const groupDraft13 = refFor(snap13b.snapshot, /\[(e\d+)\] textbox Draft13/);
	const groupStub13 = refFor(snap13b.snapshot, /\[(e\d+)\] textbox Stubborn13/);
	const partial13 = await approveAct({ fields: [
		{ ref: groupDraft13, value: "Kept13" },
		{ ref: groupStub13, value: "Wanted13" },
	]});
	assert.match(partial13.result.error, /did not verify/);
	assert.deepEqual(partial13.result.results.map(field => field.ref), [groupDraft13]);
	assert.doesNotMatch(JSON.stringify(partial13.result), /Kept13|Wanted13/);
	const dirtyTab13 = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active);
	assert.ok(dirtyTab13?.unsavedEdits);
	const closeMessages = [];
	assert.match((await executeTool("blink_tabs", { action: "close", tabId: dirtyTab13.tabId }, confirmCtx(() => false, closeMessages))).error, /did not approve closing/);
	assert.match(closeMessages[0], /may contain edits/);
	assert.match(closeMessages[0], /not been confirmed saved/);
	assert.ok((await call("blink_tabs", { action: "list" })).tabs.some(tab => tab.tabId === dirtyTab13.tabId));
	assert.equal((await executeTool("blink_tabs", { action: "close", tabId: dirtyTab13.tabId }, confirmCtx(() => true))).outcome, "closed");
	await call("blink_open", { url: `${url}layer13` });
	const snap13c = await call("blink_observe", {});
	assert.equal((await approveAct({ action: "fill", ref: refFor(snap13c.snapshot, /\[(e\d+)\] textbox Draft13/), value: "ResetDraft13" })).result.outcome, "performed");
	const resetMessages = [];
	const deniedReset = await commandUi("reset", "", () => false, resetMessages);
	assert.match(deniedReset.text, /Reset cancelled/);
	assert.match(resetMessages[0], /may contain edits/);
	assert.ok((await call("blink_tabs", { action: "list" })).tabs.length > 0);
	assert.match((await commandUi("reset", "", () => true)).text, /pi_blink reset/);
	assert.deepEqual((await call("blink_tabs", { action: "list" })).tabs, []);
	// Saved sites live on disk and survive a reset (which keeps sign-ins too).
	assert.ok((await call("blink_sites", { action: "list" })).sites.some(site => site.url === dash13Url));

	// Layer 15: only an approved entry is retained, never the redirect's query.
	assert.match(await command("stop"), /stopped/);
	const entry15 = `${url}entry15`;
	const dash15 = `${url}dash15`;
	const declined15 = await commandUi("auth", entry15, message => !message.includes("Dashboard:"));
	assert.equal(declined15.messages.length, 2, declined15.text);
	assert.match(await command("status"), /Headless: false .*visible for sign-in/);
	assert.ok(!(await call("blink_sites", { action: "list" })).sites.some(site => site.url === dash15));
	const approved15 = await commandUi("auth", entry15, () => true);
	assert.match(approved15.text, /Saved site/);
	assert.ok(approved15.messages[1].includes(entry15) && approved15.messages[1].includes(dash15));
	assert.doesNotMatch(JSON.stringify(approved15) + await readFile(sitesFile, "utf8"), /PRIVATE_MARKER/);
	const named15 = await call("blink_sites", { action: "add", url: dash15, name: "School" });
	assert.equal(named15.site.entryUrl, entry15);
	assert.match(await command("stop"), /may require sign-in/);
	const beforeReopen = entryHits;
	const reopened15 = await call("blink_sites", { action: "open", id: named15.site.id });
	assert.equal(reopened15.outcome, "opened");
	assert.equal(entryHits, beforeReopen + 1);
	assert.equal(reopened15.site.name, "School");
	assert.match((await call("blink_observe", {})).snapshot, /Dashboard15 reached/);
	const site15 = "https://campus.example/d2l/home/6824";
	const saml15 = "https://campus.example/d2l/lp/auth/saml/initiate-login?entityId=https://idp.example/idp/shibboleth&target=%2fd2l%2fhome%2f6824";
	for (const entryUrl of [saml15 + "&code=secret", saml15 + "&target=/", saml15.replace("6824", "9999"),
		saml15.replace("campus.", "other."), saml15.replace("https://idp", "https://user@idp"), saml15 + "#frag"]) {
		const messages = [];
		assert.ok((await executeTool("blink_sites", { action: "add", url: site15, entryUrl }, confirmCtx(() => true, messages))).error);
		assert.equal(messages.length, 0);
	}
	const samlSaved = await call("blink_sites", { action: "add", url: site15, entryUrl: saml15 });
	assert.equal(samlSaved.site.entryUrl, saml15);
	assert.ok((await command("sites")).includes(saml15));

	// Layer 14: optional installed Google Chrome on its own dedicated Blink profile
	// (bundled Chromium stays the default). The mode choice is explicit in /blink config,
	// never switches a running browser silently, is reported by status, and logout erases
	// only the current mode's profile. Manual sign-in itself is verified separately with
	// a disposable profile; here the no-URL manual path must launch nothing at all.
	assert.match(await command("status"), /Browser mode: chromium/);
	assert.match(await command("status"), /Headless: true/);
	assert.match(await command("status"), /dedicated pi_blink default profile/);
	assert.equal((await call("blink_open", { url: `${url}launch-mode` })).outcome, "navigated");
	assert.match((await call("blink_observe", {})).snapshot, /HEADLESS_LAUNCH/);
	const deniedRestart = await commandUi("auth", "", () => false);
	assert.match(deniedRestart.messages[0], /closes all Blink tabs/);
	assert.match((await call("blink_observe", {})).snapshot, /HEADLESS_LAUNCH/);
	const headlessBeforeBlockedChange = JSON.parse(await readFile(file, "utf8"));
	assert.equal(headlessBeforeBlockedChange.headless, true);
	assert.match(await command("config", "headless false"), /Stop the pi_blink browser.*headless setting.*not changed/);
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")), headlessBeforeBlockedChange);
	assert.match(await command("config"), /headless: true/);
	assert.match(await command("config", "browser safari"), /Usage:/);
	assert.match(await command("config", "browser chrome"), /Stop the pi_blink browser.*not switched/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).browser, "chromium");
	assert.match(await command("stop"), /stopped/);
	assert.match(await command("config", "headless false"), /Saved headless: false/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).headless, false);
	assert.equal((await call("blink_open", { url: `${url}launch-mode` })).outcome, "navigated");
	assert.match((await call("blink_observe", {})).snapshot, /HEADED_LAUNCH/);
	// Closing the last visible tab can race Chromium shutdown. Reopen immediately, without a retry.
	const [onlyTab] = (await call("blink_tabs", { action: "list" })).tabs;
	assert.equal((await call("blink_tabs", { action: "close", tabId: onlyTab.tabId })).outcome, "closed");
	const reopened = await call("blink_open", { url: `${url}launch-mode` });
	assert.equal(reopened.outcome, "navigated", reopened.error);
	const [survivor] = (await call("blink_tabs", { action: "list" })).tabs;
	const signIn = await call("blink_tabs", { action: "open", url: dash15 });
	assert.equal(signIn.outcome, "opened", signIn.error);
	assert.match((await commandUi("auth", "", () => false)).text, /No access was verified/);
	const back = await call("blink_tabs", { action: "switch", tabId: survivor.tabId });
	assert.equal(back.outcome, "switched", back.error);
	const remaining = await call("blink_observe", {});
	assert.match(remaining.snapshot, /HEADED_LAUNCH/, remaining.error);
	assert.match(await command("stop"), /stopped/);
	assert.match(await command("config", "headless true"), /Saved headless: true/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).headless, true);
	assert.match(await command("config", "browser chrome"), /Saved browser/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).browser, "chrome");
	const chromeStatus = await command("status");
	assert.match(chromeStatus, /Browser mode: chrome/);
	assert.match(chromeStatus, /separate from your personal Chrome profile/);
	assert.match(await command("config", "reset"), /config reset/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).browser, "chromium");
	await command("config", "browser chrome");
	assert.match((await commandUi("auth", "", () => true)).text, /needs a URL/);
	assert.match(await command("status"), /Browser: stopped/);
	const openedSet = await call("blink_open", { url: `${url}set14` });
	if ("error" in openedSet && /Google Chrome is unavailable/.test(openedSet.error)) {
		// No usable installed Chrome here: a clean unavailable error, still stopped,
		// and switching back to bundled Chromium stays explicit and saved.
		assert.match(await command("status"), /Browser: stopped/);
		assert.match(await command("config", "browser chromium"), /Saved browser/);
	} else {
		assert.equal(openedSet.outcome, "navigated");
		assert.match((await call("blink_observe", {})).snapshot, /Set14/);
		// The cookie set in the dedicated Chrome profile survives a stop/start cycle.
		assert.match(await command("stop"), /stopped/);
		assert.equal((await call("blink_open", { url: `${url}echo14` })).outcome, "navigated");
		assert.match((await call("blink_observe", {})).snapshot, /CookieMark14/);
		// Chrome logout erases only the Chrome profile; the Chromium sentinel survives.
		const defaultProfile14 = join(home, ".pi", "blink", "profiles", "default");
		const chromeProfile14 = join(home, ".pi", "blink", "profiles", "chrome");
		await writeFile(join(defaultProfile14, "Default", "blink14-sentinel.txt"), "keep14");
		await writeFile(join(chromeProfile14, "Default", "blink14-sentinel.txt"), "erase14");
		assert.match((await commandUi("logout", "", () => true)).text, /profile erased/);
		await assert.rejects(readFile(join(chromeProfile14, "Default", "blink14-sentinel.txt"), "utf8"));
		assert.equal(await readFile(join(defaultProfile14, "Default", "blink14-sentinel.txt"), "utf8"), "keep14");
		// Chromium logout likewise leaves the other mode's profile untouched.
		assert.match(await command("config", "browser chromium"), /Saved browser/);
		await mkdir(join(chromeProfile14, "Default"), { recursive: true });
		await writeFile(join(chromeProfile14, "Default", "blink14-sentinel.txt"), "keepchrome14");
		const switched = await commandUi("logout", "", async () => {
			await command("config", "browser chrome");
			return true;
		});
		assert.match(switched.text, /mode changed during approval/);
		assert.equal(await readFile(join(chromeProfile14, "Default", "blink14-sentinel.txt"), "utf8"), "keepchrome14");
		await command("config", "browser chromium");
		assert.match((await commandUi("logout", "", () => true)).text, /profile erased/);
		await assert.rejects(readFile(join(defaultProfile14, "Default", "blink14-sentinel.txt"), "utf8"));
		assert.equal(await readFile(join(chromeProfile14, "Default", "blink14-sentinel.txt"), "utf8"), "keepchrome14");
	}

	// Layer 16: 320 harmless text-bearing generic containers and one disguised
	// input withhold only that control, never the page or its safe sibling: both
	// views keep exactly the safe ref and no secret (the value echoes in the
	// sibling's label/title), inspection stays clean, and the sibling clicks.
	await call("blink_open", { url: `${url}layer16` });
	const full16 = await call("blink_observe", {});
	const controls16 = await call("blink_observe", { controlsOnly: true });
	for (const seen16 of [full16, controls16]) {
		assert.equal(seen16.outcome, "observed");
		assert.equal(seen16.refs, 1);
		assert.match(seen16.snapshot, /\[(e\d+)\] button Safe16/);
		assert.doesNotMatch(JSON.stringify(seen16), /PRIVATE_DISGUISED/);
	}
	assert.match(full16.snapshot, /Generic16 filler text/);
	const safe16 = refFor(controls16.snapshot, /\[(e\d+)\] button Safe16/);
	const inspected16 = await call("blink_observe", { ref: safe16 });
	assert.equal(inspected16.outcome, "observed");
	assert.equal(inspected16.refs, 1);
	assert.match(inspected16.snapshot, new RegExp(`\\[${safe16}\\] button Safe16`));
	assert.doesNotMatch(JSON.stringify(inspected16), /PRIVATE_DISGUISED/);
	const clicked16 = await approveAct({ action: "click", ref: safe16, expectText: "Safe16 clicked" });
	assert.equal(clicked16.result.outcome, "verified");
	assert.doesNotMatch(JSON.stringify(clicked16), /PRIVATE_DISGUISED/);
	// The editor's button role must not hide a safe sibling or expose its contents.
	await call("blink_open", { url: `${url}layer16ambiguous` });
	for (const view16 of [{}, { controlsOnly: true }]) {
		const isolated16 = await call("blink_observe", view16);
		assert.match(isolated16.snapshot, /\[e\d+\] button SafeAmbiguous16/);
		assert.doesNotMatch(JSON.stringify(isolated16), /PRIVATE_AMBIGUOUS16|button Ambiguous16/);
	}

	// Layer 17: read the composed tree once, including lazy nested content and assigned slots.
	await call("blink_open", { url: `${url}layer17` });
	const ready17 = await call("blink_act", { action: "wait", region: "Courses17", minRows: 1, expectText: "Science17" });
	assert.equal(ready17.outcome, "verified", ready17.error);
	const text17 = await call("blink_extract", { mode: "text" });
	assert.equal(text17.outcome, "extracted", text17.error);
	assert.equal(text17.data.text.match(/Slotted course/g)?.length, 1);
	assert.match(text17.data.text, /Nested course/);
	assert.doesNotMatch(JSON.stringify(text17), /Fallback17|Unassigned17|Hidden17|PRIVATE_SHADOW17/);
	const links17 = await call("blink_extract", { mode: "links", section: "Courses17" });
	assert.deepEqual(links17.data?.links.map(link => link.label), ["Slotted course", "Nested course"], links17.error);
	const tables17 = await call("blink_extract", { mode: "tables", region: "Courses17" });
	assert.deepEqual(tables17.data?.tables[0]?.rows, [["Science17", "92"]], tables17.error);
	const seen17 = await call("blink_observe", {});
	assert.doesNotMatch(JSON.stringify(seen17), /PRIVATE_SHADOW17/i);
	const code17 = refFor(seen17.snapshot, /\[(e\d+)\] textbox Passcode/);
	const denied17 = await approveAct({ action: "fill", ref: code17, value: "test" });
	assert.ok(denied17.result.error);
	assert.equal(denied17.messages.length, 0);
	const button17 = refFor(seen17.snapshot, /\[(e\d+)\] button Reveal17/);
	const clicked17 = await approveAct({ action: "click", ref: button17, expectText: "Clicked17", region: "Courses17" });
	assert.equal(clicked17.result.outcome, "verified", clicked17.result.error);
	assert.match((await call("blink_open", { url: `${url}shadowLogin17` })).error, /Sign-in/);

	// Layer 18: extract availability states (empty / no-match / partial, complete
	// unchanged), a region-scoped minItems wait that ignores hidden, loading and
	// out-of-region items, and batch resilience at concurrency 1: independent
	// queued steps continue after a step fails, a failed step is never replayed,
	// and a later act stays blocked.
	await call("blink_open", { url: `${url}layer18empty` });
	const empty18 = await call("blink_extract", { mode: "links" });
	assert.equal(empty18.outcome, "extracted");
	assert.deepEqual(empty18.data.links, []);
	assert.equal(empty18.data.availability, "empty");
	const complete18 = await call("blink_extract", { mode: "text" });
	assert.equal(complete18.data.truncated, false);
	assert.match(complete18.data.text, /Text18 only/);
	assert.equal(complete18.data.availability, undefined);
	const noMatch18 = await call("blink_extract", { mode: "text", query: "zzz-no-match-18" });
	assert.equal(noMatch18.outcome, "extracted");
	assert.equal(noMatch18.data.text, "");
	assert.equal(noMatch18.data.availability, "no-match");
	await call("blink_open", { url: `${url}layer18long` });
	const partial18 = await call("blink_extract", { mode: "text", maxChars: 8000 });
	assert.equal(partial18.outcome, "extracted");
	assert.equal(partial18.data.truncated, true);
	assert.equal(partial18.data.availability, "partial");
	assert.ok(partial18.data.text.length > 0);
	await call("blink_open", { url: `${url}layer18` });
	const waitStart = Date.now();
	const wait18 = await call("blink_act", { action: "wait", region: "Results18", minItems: 2 });
	assert.equal(wait18.outcome, "verified", wait18.error);
	assert.ok(Date.now() - waitStart >= 400, "wait must ignore hidden/loading/out-of-region items and poll for the delayed pair");
	await command("config", "concurrency 1");
	await call("blink_open", { url: `${url}layer18` });
	const tabA18 = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active)?.tabId;
	assert.ok(tabA18);
	const beforeB18 = new Set((await call("blink_tabs", { action: "list" })).tabs.map(tab => tab.tabId));
	await call("blink_tabs", { action: "open", url: `${url}layer18b` });
	const tabB18 = (await call("blink_tabs", { action: "list" })).tabs.find(tab => !beforeB18.has(tab.tabId))?.tabId;
	assert.ok(tabB18);
	const batch18 = await call("blink_batch", {
		compact: false,
		steps: [
			{ op: "extract", tabId: tabA18, mode: "text", region: "Missing18" },
			{ op: "read", url: `${url}login18res` },
			{ op: "read", tabId: tabA18 },
			{ op: "read", tabId: tabB18 },
			{ op: "extract", tabId: tabB18, mode: "text" },
			{ op: "act", tabId: tabB18, request: { action: "wait", expectText: "Beta18" } },
		],
	});
	await command("config", "concurrency 3");
	assert.equal(batch18.outcome, "partial", batch18.error);
	assert.deepEqual(batch18.steps.map(step18 => step18.status), ["failed", "failed", "ok", "ok", "ok", "skipped"]);
	assert.equal(batch18.steps[0].attempts, 1);
	assert.equal(batch18.steps[1].attempts, 1);
	assert.equal(login18Hits, 1);
	assert.match(batch18.steps[2].snapshot, /Results18/);
	assert.match(batch18.steps[4].data.text, /Beta18/);
	assert.equal(batch18.steps[4].data.availability, undefined);
	assert.equal(batch18.steps[5].attempts, 0);
	assert.match(batch18.steps[5].cause, /step 0 failed/);

	// Layer 19: heavy pages localize instead of withholding. 300 grade inputs pass
	// the 256-candidate verify cap: the snapshot stays usable, excess fields are
	// omitted with a concrete reason and no refs, and no entered/sensitive/disguised
	// value or echo leaks. Extract succeeds past a disguised field with the same
	// masking. 600 hidden protected values overflow the pattern caps: patterned
	// echoes mask in place, overflow echoes drop their row/item only, and observe
	// falls back to bounded extraction with refs: 0.
	await call("blink_open", { url: `${url}layer19grades` });
	const grades19 = await call("blink_observe", {});
	assert.equal(grades19.outcome, "observed", grades19.error);
	assert.equal(grades19.truncated, true);
	assert.match(grades19.omitted ?? "", /omitted without verification/);
	assert.ok(grades19.refs > 0 && grades19.refs <= 256, `refs ${grades19.refs}`);
	assert.match(grades19.snapshot, /Algebra grade/);
	assert.match(grades19.snapshot, /\[redacted\]/);
	for (const secret19 of ["SECRETTOKEN19X", "enteredsecret19", "DISGUISEDSECRET19"])
		assert.doesNotMatch(JSON.stringify(grades19), new RegExp(secret19));
	const gradeRef19 = grades19.snapshot.match(/\[(e\d+)\] textbox/)?.[1];
	assert.ok(gradeRef19);
	assert.equal((await call("blink_act", { action: "scroll", ref: gradeRef19 })).outcome, "performed");
	const gradesTables19 = await call("blink_extract", { mode: "tables" });
	assert.equal(gradesTables19.outcome, "extracted", gradesTables19.error);
	assert.equal(gradesTables19.data.availability, "partial");
	assert.match(gradesTables19.data.omitted ?? "", /disguised field/);
	const rows19 = gradesTables19.data.tables.flatMap(table19 => table19.rows);
	assert.ok(rows19.some(row19 => row19[0] === "Algebra19" && row19[2] === "91"));
	assert.ok(rows19.some(row19 => row19[0] === "EchoCourse19" && row19[1] === "[redacted]"));
	const gradesText19 = await call("blink_extract", { mode: "text" });
	assert.equal(gradesText19.outcome, "extracted", gradesText19.error);
	for (const secret19 of ["SECRETTOKEN19X", "enteredsecret19", "DISGUISEDSECRET19"])
		assert.doesNotMatch(JSON.stringify({ gradesTables19, gradesText19 }), new RegExp(secret19));
	await call("blink_open", { url: `${url}layer19overflow` });
	const overflowTables19 = await call("blink_extract", { mode: "tables" });
	assert.equal(overflowTables19.outcome, "extracted", overflowTables19.error);
	assert.equal(overflowTables19.data.availability, "partial");
	assert.match(overflowTables19.data.omitted ?? "", /unmasked protected values were omitted/);
	const overflowRows19 = overflowTables19.data.tables.flatMap(table19 => table19.rows);
	assert.ok(overflowRows19.some(row19 => row19[0] === "SafeCourse19" && row19[1] === "88"));
	assert.ok(overflowRows19.some(row19 => row19[0] === "PatternCourse19" && row19[1] === "[redacted]"));
	assert.ok(!overflowRows19.some(row19 => row19[0] === "OverflowCourse19"));
	assert.doesNotMatch(JSON.stringify(overflowTables19), /overflowsecret19/);
	const targeted19 = await call("blink_observe", { query: "Continue19" });
	assert.match(targeted19.snapshot, /\[e\d+\] button Continue19/);
	const fallback19 = await call("blink_observe", {});
	assert.equal(fallback19.outcome, "observed", fallback19.error);
	assert.equal(fallback19.refs, 0);
	assert.equal(fallback19.truncated, true);
	assert.match(fallback19.omitted ?? "", /protected field inventory too large/);
	assert.match(fallback19.snapshot, /SafeCourse19/);
	assert.doesNotMatch(JSON.stringify(fallback19), /overflowsecret19|OverflowCourse19/);

	// The saved policy applies to all read paths; only the user can disable it.
	assert.match(await command("config"), /redaction: balanced/i);
	await call("blink_open", { url: url + "read-level" });
	const readLevel = async () => [
		(await call("blink_observe", {})).snapshot,
		(await call("blink_extract", { mode: "text" })).data.text,
		JSON.stringify((await call("blink_extract", { mode: "tables" })).data.tables),
		JSON.stringify((await call("blink_fetch", { url: "/read-json" })).data),
	];
	const balancedReads = await readLevel();
	for (const text of balancedReads.slice(0, 3)) {
		assert.match(text, /42 \/ 50/);
		assert.match(text, /12\.75/);
	}
	for (const text of balancedReads) {
		assert.match(text, /84%/);
		assert.doesNotMatch(text, /817265|fixtureSession|fixturePass|fixtureToken/);
	}
	await command("config", "redaction strict");
	assert.doesNotMatch((await call("blink_extract", { mode: "text" })).data.text, /84%|42 \/ 50|12\.75/);
	await command("config", "redaction none");
	assert.match(await command("config"), /redaction: strict/i);
	const setNone = async approved => {
		let warned = false;
		await extension.commands.get("blink").handler("config redaction none", {
			hasUI: true, ui: {
				notify: () => {},
				confirm: async (title, message) => {
					assert.match(message, /\x1b\[91m.*password.*authentication token.*session cookie.*MFA/i);
					warned = true;
					return approved;
				},
			},
		});
		assert.ok(warned);
	};
	await setNone(false);
	assert.match(await command("config"), /redaction: strict/i);
	await setNone(true);
	try {
		const unmasked = await readLevel();
		for (const text of [unmasked[0], unmasked[1], unmasked[3]]) {
			assert.match(text, /fixturePass/);
			assert.match(text, /fixtureToken/);
		}
		for (const text of unmasked) {
			assert.match(text, /817265/);
			assert.match(text, /fixtureSession/);
		}
		assert.match(JSON.stringify(await call("blink_extract", { mode: "links" })), /fixtureLink/);
		assert.match(JSON.stringify(await call("blink_fetch", { url: "/read-json", path: "password" })), /fixturePass/);
	} finally {
		await command("config", "redaction balanced");
	}

	// Permission modes change prompts only. Verify dispatch on local controls and deny every actual prompt.
	assert.match(await command("status"), /Permissions: balanced/);
	assert.match(await command("config", "permissions invalid"), /Usage/);
	await call("blink_open", { url: `${url}permissions` });
	const controls = (await call("blink_observe", {})).snapshot;
	const pick = label => refFor(controls, new RegExp(`\\[(e\\d+)\\] (?:link|tab|button|textbox) ${label}`));
	const prompts = [];
	const deny = params => executeTool("blink_act", params, confirmCtx(() => false, prompts));
	const click = label => deny({ action: "click", ref: pick(label) });
	assert.equal((await click("Overview")).outcome, "performed");
	assert.equal(prompts.length, 0);
	for (const label of ["Remove", "External", "Submit"]) assert.match((await click(label)).error, /denied/);
	const fillName = { action: "fill", ref: pick("Name"), value: "Fixture" };
	assert.match((await deny(fillName)).error, /denied/);
	await command("config", "permissions strict");
	assert.match((await click("Courses")).error, /denied/);
	assert.equal(prompts.length, 5);
	await command("config", "permissions balanced");
	assert.equal((await click("Courses")).outcome, "performed");
	assert.match((await call("blink_extract", { mode: "text" })).data.text, /Dashboard13/);
	assert.equal(prompts.length, 5);
	assert.match(await command("config", "permissions full"), /purchases/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).permissions, "full");
	// Cleanup policy: an invalid value is rejected with disk and memory unchanged;
	// valid values persist and show in /blink config, /blink status and both list
	// results. (Reset back to dashboard is asserted with the reset at the end.)
	assert.match(await command("config", "cleanup bogus"), /Usage:/);
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "dashboard");
	assert.match(await command("config"), /cleanup: dashboard/);
	await command("config", "cleanup close");
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "close");
	assert.match(await command("config"), /cleanup: close \(dashboard\|close\|keep\)/);
	assert.match(await command("status"), /Cleanup: close/);
	assert.equal((await call("blink_tabs", { action: "list" })).cleanup, "close");
	assert.equal((await call("blink_sites", { action: "list" })).cleanup, "close");
	await command("config", "cleanup keep");
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "keep");
	assert.match(await command("status"), /Cleanup: keep/);
	assert.equal((await call("blink_tabs", { action: "list" })).cleanup, "keep");
	await command("config", "cleanup dashboard");
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "dashboard");
	await call("blink_open", { url: `${url}permissions` });
	const fullView = (await call("blink_observe", {})).snapshot;
	const passcode = refFor(fullView, /\[(e\d+)\] textbox Passcode/);
	assert.match((await deny({ action: "fill", ref: passcode, value: "test" })).error, /Sensitive/);
	const name = refFor(fullView, /\[(e\d+)\] textbox Name/);
	assert.equal((await deny({ fields: [{ ref: name, value: "Fixture" }] })).outcome, "grouped");
	const submit = refFor(fullView, /\[(e\d+)\] button Submit/);
	assert.equal((await deny({ action: "click", ref: submit, expectText: "Submitted" })).outcome, "verified");
	assert.equal(prompts.length, 5);
	// blink_open waits for full page load: the delayed resource must have completed
	// (server-side) before open returns; load still claims no async data ready.
	delayedLoadDone = false;
	assert.equal((await call("blink_open", { url: `${url}delayed-load` })).outcome, "navigated");
	assert.equal(delayedLoadDone, true, "blink_open returned before the delayed load resource completed");
	assert.match((await call("blink_observe", {})).snapshot, /LOAD_DONE/);
	// Tab close by mode: strict asks (denial keeps, approval closes); balanced/full
	// close a clean managed tab with no prompt, even with no UI; unsaved edits ask
	// in every mode (denial/no-UI keeps the tab, approval closes it).
	const openTab = async () => (await call("blink_tabs", { action: "open", url: `${url}layer13` })).tabId;
	const listedTabIds = async () => (await call("blink_tabs", { action: "list" })).tabs.map(tab => tab.tabId);
	const noUiCtx = { hasUI: false, ui: { confirm: async () => { throw new Error("must not prompt"); } } };
	await command("config", "permissions strict");
	const strictTabId = await openTab();
	assert.ok(strictTabId);
	const strictMessages = [];
	assert.match((await executeTool("blink_tabs", { action: "close", tabId: strictTabId }, confirmCtx(() => false, strictMessages))).error, /did not approve closing/);
	assert.equal(strictMessages.length, 1);
	assert.ok((await listedTabIds()).includes(strictTabId));
	const strictOkMessages = [];
	assert.equal((await executeTool("blink_tabs", { action: "close", tabId: strictTabId }, confirmCtx(() => true, strictOkMessages))).outcome, "closed");
	assert.equal(strictOkMessages.length, 1);
	assert.ok(!(await listedTabIds()).includes(strictTabId));
	for (const mode of ["balanced", "full"]) {
		await command("config", `permissions ${mode}`);
		const cleanTabId = await openTab();
		assert.ok(cleanTabId);
		const cleanMessages = [];
		const cleanCtx = mode === "balanced" ? confirmCtx(() => false, cleanMessages) : noUiCtx;
		assert.equal((await executeTool("blink_tabs", { action: "close", tabId: cleanTabId }, cleanCtx)).outcome, "closed", mode);
		assert.equal(cleanMessages.length, 0, mode);
		assert.ok(!(await listedTabIds()).includes(cleanTabId));
	}
	const makeDirtyTab = async () => {
		const tabId = await openTab();
		const snap = await call("blink_observe", {});
		const ref = refFor(snap.snapshot, /\[(e\d+)\] textbox Draft13/);
		assert.equal((await approveAct({ action: "fill", ref, value: "UnsavedClose" })).result.outcome, "performed");
		return tabId;
	};
	for (const mode of ["balanced", "full"]) {
		await command("config", `permissions ${mode}`);
		const dirtyTabId = await makeDirtyTab();
		const dirtyMessages = [];
		assert.match((await executeTool("blink_tabs", { action: "close", tabId: dirtyTabId }, confirmCtx(() => false, dirtyMessages))).error, /did not approve closing/);
		assert.equal(dirtyMessages.length, 1);
		assert.match(dirtyMessages[0], /may contain edits/);
		assert.ok((await listedTabIds()).includes(dirtyTabId));
		assert.match((await executeTool("blink_tabs", { action: "close", tabId: dirtyTabId }, noUiCtx)).error, /unsaved/);
		assert.ok((await listedTabIds()).includes(dirtyTabId));
		const dirtyOkMessages = [];
		assert.equal((await executeTool("blink_tabs", { action: "close", tabId: dirtyTabId }, confirmCtx(() => true, dirtyOkMessages))).outcome, "closed");
		assert.equal(dirtyOkMessages.length, 1);
		assert.ok(!(await listedTabIds()).includes(dirtyTabId));
	}
	// Leave a dirty tab open so the stop-denial check below still has unsaved work to protect.
	await makeDirtyTab();
	assert.match((await commandUi("stop", "", () => false)).text, /cancelled/);
	assert.match(await command("config", "reset"), /balanced/);
	// Reset restores the cleanup policy to the dashboard default too.
	assert.equal(JSON.parse(await readFile(file, "utf8")).cleanup, "dashboard");
	assert.match(await command("status"), /Cleanup: dashboard/);
});

test("blink_fetch reads same-origin JSON/HTML with cookies under strict approval (balanced/full skip it), leaks no secrets on cross-origin/redirect/challenge paths, follows bounded same-origin redirects with a sanitized chain, supports the browser-context transport and offset/limit slicing", async () => {
	assert.ok(extension.tools.has("blink_fetch"), "installed package must expose blink_fetch");
	await command("config", "outputLimit 8000");
	await command("config", "permissions balanced");
	const absent = (result, ...secrets) => {
		const text = JSON.stringify(result);
		for (const secret of secrets) assert.ok(!text.includes(secret), `blink_fetch leaked ${secret}`);
	};
	let gradeHits = 0;
	let secretHits = 0;
	let redirectTargetHits = 0;
	let resourceHits = 0;
	let slowHits = 0;
	let chainHits = 0;
	let redirectMidHits = 0;
	let loopHits = 0;
	let listHits = 0;
	let otherBase = "";
	let otherHits = 0;
	const collectionHits = [];
	const fetchServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		const sendJson = (status, body, headers = {}) => {
			res.setHeader("Content-Type", "application/json");
			for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
			res.statusCode = status;
			res.end(JSON.stringify(body));
		};
		const signedIn = (req.headers.cookie ?? "").includes("blink_fetch_session=FETCH_COOKIE_SECRET_X");
		if (parsed.pathname === "/list5") {
			const page = parsed.searchParams.get("page");
			collectionHits.push(page);
			const next = { 1: "?page=2", 2: "?page=3", loop: "?page=loop", unsafe: "https://example.org/", secret: "?token=PRIVATE_MARKER" }[page];
			res.setHeader("Content-Type", "text/html");
			res.end(`<p>Detail ${page}</p><p>Noise</p><div hidden><a href="/bad">Next</a></div>` +
				(next ? `<a title="Use href='/bad' here" href="${next}"><span>Next</span></a>` : ""));
		} else if (parsed.pathname === "/fetch-home") {
			res.setHeader("Content-Type", "text/html");
			res.end("<h1>Fetch home</h1>");
		} else if (parsed.pathname === "/fetch-set") {
			res.setHeader("Set-Cookie", "blink_fetch_session=FETCH_COOKIE_SECRET_X; Path=/; HttpOnly");
			res.setHeader("Content-Type", "text/html");
			res.end("<h1>Fetch ready</h1>");
		} else if (parsed.pathname === "/api/grades") {
			gradeHits++;
			if (!signedIn) {
				sendJson(401, { detail: "SECRET_CHALLENGE_BODY_X" }, { "WWW-Authenticate": 'Basic realm="SECRET_CHALLENGE_X"' });
			} else if (parsed.searchParams.get("page") === "2") {
				sendJson(200, { items: [{ course: "History", grade: "B+" }], next: null, hasMore: false });
			} else {
				sendJson(200, { items: [{ course: "Math", grade: "A" }], next: "/api/grades?page=2&token=SECRET_NEXT_X", hasMore: true });
			}
		} else if (parsed.pathname === "/api/linkgrades") {
			if (!signedIn) sendJson(401, { detail: "SECRET_CHALLENGE_BODY_X" });
			else sendJson(200, { items: [{ course: "Art", grade: "C" }] }, { Link: '</api/grades?page=2>; rel="next"' });
		} else if (parsed.pathname === "/api/secret-data") {
			secretHits++;
			if (!signedIn) sendJson(401, { detail: "SECRET_CHALLENGE_BODY_X" });
			else sendJson(200, {
				status: "ok", note: "visible", tokenCount: 3,
				apiKey: "SECRET_APIKEY_X", password: "SECRET_PASSWORD_X", bearer: "SECRET_BEARER_X",
				nested: { sessionId: "SECRET_SESSION_X", "access-token": "SECRET_ACCESS_X" },
				jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SECRETJWTsig_X",
				profile: "https://user:SECRET_PASS_X@example.com/reset/SECRET_RESET_X?token=SECRET_Q_X",
				homepage: "https://example.com/reset/SECRET_RESETSEG_X?token=SECRET_Q2_X",
			});
		} else if (parsed.pathname === "/api/big") {
			if (!signedIn) sendJson(401, { detail: "SECRET_CHALLENGE_BODY_X" });
			else sendJson(200, { items: Array.from({ length: 160 }, (_, index) => ({ course: `Course${index}`, note: "N".repeat(120) })) });
		} else if (parsed.pathname === "/big.json") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ blob: "C".repeat(1_100_000) }));
		} else if (parsed.pathname === "/big.html") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main>${("<p>" + "B".repeat(2000) + "</p>").repeat(600)}</main>`);
		} else if (parsed.pathname === "/grades.html") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<!doctype html><html><head><title>SECRET_TITLE_X</title>` +
				`<link rel="stylesheet" href="/style-secret.css"><script src="/script-secret.js"></script></head><body>` +
				`<h1>Grades</h1><table><caption>TERM_GRADES</caption>` +
				`<tr><th>Course</th><th>Grade</th></tr><tr><td>Math</td><td>A</td></tr>`+
				`<tr><td>History&amp;Art</td><td>B+</td></tr>` +
				`<tr style="display:none"><td>SECRET_HIDDEN_ROW_X</td><td>Z</td></tr></table>` +
				`<div hidden>SECRET_HIDDEN_DIV_X</div><div style="display:none">SECRET_DISPLAY_NONE_X</div>` +
				`<div aria-hidden="true">SECRET_ARIA_HIDDEN_X</div>` +
				`<script>var leak = "SECRET_SCRIPT_X";</script><style>.SECRET_STYLE_CLASS_X { color: red; }</style>` +
				`<form><label>Note <textarea>SECRET_TEXTAREA_X</textarea></label>` +
				`<input value="SECRET_INPUT_X"><select><option>SECRET_OPTION_X</option></select><label>City</label></form>` +
				`<img src="/img-secret.png" alt="SECRET_ALT_X"><p>Fish &amp; Chips</p>` +
				`<a href="https://example.com/reset/SECRET_HREF_X?token=SECRET_HREF_Q_X">Course catalogue</a></body></html>`);
		} else if (parsed.pathname === "/api/list") {
			listHits++;
			if (!signedIn) sendJson(401, { detail: "SECRET_CHALLENGE_BODY_X" });
			else sendJson(200, { items: Array.from({ length: 5 }, (_, n) => ({ n })), next: "/api/list?page=2&token=SECRET_LISTNEXT_X", hasMore: true });
		} else if (parsed.pathname === "/grades-many.html") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main><table><tr><th>X</th><th>Y</th></tr><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr><tr><td>C</td><td>3</td></tr></table>` +
				`<table><tr><th>X</th><th>Y</th></tr><tr><td>D</td><td>4</td></tr><tr><td>E</td><td>5</td></tr></table></main>`);
		} else if (parsed.pathname === "/grades-projected.html") {
			res.setHeader("Content-Type", "text/html");
			const filler = "FEEDBACK_FILLER_X ".repeat(24);
			const row = (course, code, grade, feedback) => `<tr><td>${course}</td><td>${code}</td><td>${grade}</td><td>${feedback}</td></tr>`;
			res.end(`<!doctype html><html><body><h1>Grades</h1><table><caption>GRADEBOOK_PROJECTED</caption>` +
				`<tr><th>Course</th><th>Code</th><th>Grade</th><th>Feedback</th></tr>` +
				row("Early0", "E100", "B", filler) + row("Early1", "E101", "C", filler) +
				row("NeedleAlpha", "N201", "A", filler) + row("Early2", "E102", "B", filler) +
				row("NeedleBeta", "N202", "B+", filler) + row("Early3", "E103", "C", filler) +
				row("NeedleTarget", "N203", "A-", `TARGET_FEEDBACK_X ${filler}`) +
				row("JwtRow", "J301", "P", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SECRETJWTsig_X") +
				`<tr style="display:none"><td>HiddenNeedle_X</td><td>H900</td><td>F</td><td>hidden</td></tr></table></body></html>`);
		} else if (parsed.pathname === "/redirect-chain") {
			chainHits++;
			res.statusCode = 302;
			res.setHeader("Location", "/redirect-mid?token=SECRET_REDIR_X&step=1");
			res.end();
		} else if (parsed.pathname === "/redirect-mid") {
			redirectMidHits++;
			res.statusCode = 302;
			res.setHeader("Location", "/api/grades");
			res.end();
		} else if (parsed.pathname === "/redirect-cross") {
			res.statusCode = 302;
			res.setHeader("Location", `${otherBase}api/grades`);
			res.end();
		} else if (parsed.pathname === "/redirect-creds") {
			res.statusCode = 302;
			res.setHeader("Location", `http://user:SECRET_REDIR_PASS_X@127.0.0.1:${fetchServer.address().port}/api/grades`);
			res.end();
		} else if (parsed.pathname === "/redirect-loop") {
			loopHits++;
			res.statusCode = 302;
			res.setHeader("Location", "/redirect-loop");
			res.end();
		} else if (parsed.pathname === "/redirect-nolocation") {
			res.statusCode = 302;
			res.end();
		} else if (parsed.pathname === "/redirect-missing") {
			res.statusCode = 302;
			res.setHeader("Location", "/missing-fetch");
			res.end();
		} else if (parsed.pathname === "/fetch-redirect") {
			res.statusCode = 302;
			res.setHeader("Location", "/redirect-target");
			res.end();
		} else if (parsed.pathname === "/redirect-target") {
			redirectTargetHits++;
			res.setHeader("Content-Type", "text/plain");
			res.end("SECRET_REDIRECT_TARGET_X");
		} else if (parsed.pathname === "/slow-fetch") {
			slowHits++;
			const timer = setTimeout(() => {
				if (!res.destroyed) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ slow: true })); }
			}, 4_000);
			res.on("close", () => clearTimeout(timer));
		} else if (["/img-secret.png", "/style-secret.css", "/script-secret.js"].includes(parsed.pathname)) {
			resourceHits++;
			res.setHeader("Content-Type", "text/plain");
			res.end("SECRET_RESOURCE_X");
		} else {
			sendJson(404, { detail: "SECRET_NOT_FOUND_X" });
		}
	});
	const otherServer = createServer((_req, res) => {
		otherHits++;
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ other: "SECRET_OTHER_X" }));
	});
	try {
		await new Promise(resolve => fetchServer.listen(0, "127.0.0.1", resolve));
		await new Promise(resolve => otherServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${fetchServer.address().port}/`;
		const origin = new URL(base).origin;
		otherBase = `http://127.0.0.1:${otherServer.address().port}/`;
		const recordConfirm = approved => {
			const prompts = [];
			return {
				prompts,
				ctx: { hasUI: true, ui: { confirm: async (title, message) => { prompts.push({ title, message }); return approved; } } },
			};
		};

		// No session cookie yet: the 401 challenge body and header are never returned.
		await call("blink_open", { url: `${base}fetch-home` });
		const unauthenticated = await call("blink_fetch", { url: "/api/grades" });
		assert.match(unauthenticated.error, /sign-in/i);
		absent(unauthenticated, "SECRET_CHALLENGE_BODY_X", "SECRET_CHALLENGE_X");
		assert.equal(gradeHits, 1);
		assert.deepEqual(unauthenticated.chain.map(hop => hop.status), [401]);
		assert.equal(unauthenticated.effectiveUrl, `${origin}/api/grades`);

		// The browser session cookie set by navigation authenticates the Node-side GET.
		await call("blink_open", { url: `${base}fetch-set` });
		const page1 = await call("blink_fetch", { url: "/api/grades", path: "items" });
		assert.equal(page1.outcome, "fetched");
		assert.equal(page1.origin, origin);
		assert.equal(page1.status, 200);
		assert.equal(page1.format, "json");
		assert.deepEqual(page1.data, [{ course: "Math", grade: "A" }]);
		assert.equal(page1.next, "/api/grades?page=2");
		assert.equal(page1.partial, true);
		assert.equal(page1.truncated, false);
		assert.equal(page1.effectiveUrl, `${origin}/api/grades`);
		assert.deepEqual(page1.chain, [{ url: `${origin}/api/grades`, status: 200 }]);
		absent(page1, "SECRET_NEXT_X", "FETCH_COOKIE_SECRET_X");

		// The scrubbed relative next passes back as url; Link-header pagination works too.
		const page2 = await call("blink_fetch", { url: page1.next, path: "items" });
		assert.deepEqual(page2.data, [{ course: "History", grade: "B+" }]);
		assert.equal(page2.partial, false);
		assert.equal(page2.next, undefined);
		const linked = await call("blink_fetch", { url: "/api/linkgrades", path: "items" });
		assert.equal(linked.next, "/api/grades?page=2");
		assert.equal(linked.partial, true);
		const missingPath = await call("blink_fetch", { url: "/api/grades", path: "nope.deeper" });
		assert.match(missingPath.error, /JSON path was not found/);
		// The hint names a few safe keys at that level only: no values, no next URL.
		assert.match(missingPath.error, /Available keys: items, next, hasMore/);
		absent(missingPath, "SECRET_NEXT_X", "/api/grades?page=2");
		const missingIndex = await call("blink_fetch", { url: "/api/grades", path: "items.9.course" });
		assert.match(missingIndex.error, /JSON path was not found.*array length 1/);
		const missingNested = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "nested.nope" });
		assert.match(missingNested.error, /JSON path was not found/);
		assert.ok(!/Available keys/.test(missingNested.error), "no keys hinted under a sensitive-keyed level");
		absent(missingNested, "SECRET_SESSION_X", "sessionId", "access-token");

		// A JSON path cannot select a sensitive key or descendant pre-scrub; a safe parent still scrubs its keys.
		const secretPath = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "apiKey" });
		assert.equal(secretPath.data, "[redacted]");
		absent(secretPath, "SECRET_APIKEY_X");
		const nestedSecretPath = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "nested.sessionId" });
		assert.equal(nestedSecretPath.data, "[redacted]");
		absent(nestedSecretPath, "SECRET_SESSION_X");
		const nestedSafePath = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "nested" });
		assert.deepEqual(nestedSafePath.data, { sessionId: "[redacted]", "access-token": "[redacted]" });
		absent(nestedSafePath, "SECRET_SESSION_X", "SECRET_ACCESS_X");
		const pathOnHtml = await call("blink_fetch", { url: "/grades.html", path: "items" });
		assert.match(pathOnHtml.error, /path applies only to JSON/);
		absent(pathOnHtml, "TERM_GRADES", "Math");

		// Sensitive keys, credential strings, JWTs and secret-bearing URLs are scrubbed.
		const secretData = await call("blink_fetch", { url: "/api/secret-data", format: "json" });
		assert.equal(secretData.outcome, "fetched");
		assert.equal(secretData.data.status, "ok");
		assert.equal(secretData.data.note, "visible");
		assert.equal(secretData.data.tokenCount, 3);
		assert.equal(secretData.data.apiKey, "[redacted]");
		assert.equal(secretData.data.nested.sessionId, "[redacted]");
		assert.equal(secretData.data.profile, "[redacted]");
		assert.equal(secretData.data.homepage, "https://example.com/reset/[redacted]");
		assert.ok(secretData.redacted > 0);
		absent(secretData, "SECRET_APIKEY_X", "SECRET_PASSWORD_X", "SECRET_BEARER_X", "SECRET_SESSION_X",
			"SECRET_ACCESS_X", "SECRETJWTsig_X", "eyJhbGciOiJIUzI1NiJ9", "SECRET_PASS_X", "SECRET_RESET_X",
			"SECRET_Q_X", "SECRET_RESETSEG_X", "SECRET_Q2_X", "FETCH_COOKIE_SECRET_X");

		// v0.1.8 fields: path, then window, then per-record projection of the scrubbed
		// value before output fitting; row order kept, unselected siblings dropped.
		const fieldedWindow = await call("blink_fetch", { url: "/api/big", path: "items", offset: 1, limit: 2, fields: ["course"] });
		assert.deepEqual(fieldedWindow.data, [{ course: "Course1" }, { course: "Course2" }]);
		assert.equal(fieldedWindow.nextOffset, 3);
		assert.equal(fieldedWindow.partial, true);
		absent(fieldedWindow, "N".repeat(120), '"note"');
		const fieldedObject = await call("blink_fetch", { url: "/api/secret-data", format: "json", fields: ["status", "nested.sessionId", "missing"] });
		assert.deepEqual(fieldedObject.data, { status: "ok", nested: { sessionId: "[redacted]" } });
		absent(fieldedObject, "SECRET_APIKEY_X", "SECRET_PASSWORD_X", "SECRET_SESSION_X", "SECRET_ACCESS_X", "apiKey", "password");
		// Fields under a scrubbed sensitive key no longer resolve; nothing leaks.
		const fieldedAncestor = await call("blink_fetch", { url: "/api/secret-data", format: "json", fields: ["apiKey.deep", "nested.sessionId.deep"] });
		assert.deepEqual(fieldedAncestor.data, {});
		absent(fieldedAncestor, "SECRET_APIKEY_X", "SECRET_SESSION_X");
		// A sensitive ancestor via path stays fully redacted even with fields.
		const fieldedSensitivePath = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "nested.sessionId", fields: ["x"] });
		assert.equal(fieldedSensitivePath.data, "[redacted]");
		absent(fieldedSensitivePath, "SECRET_SESSION_X");
		// v0.1.8 preview: bounded safe keys/types and array lengths, nested sample, no values.
		const previewed = await call("blink_fetch", { url: "/api/secret-data", format: "json", preview: true });
		assert.deepEqual(previewed.data, { status: "string", note: "string", tokenCount: "number", nested: {}, profile: "string", homepage: "string" });
		absent(previewed, "visible", "SECRET_APIKEY_X", "SECRET_PASSWORD_X", "SECRET_BEARER_X", "SECRET_SESSION_X",
			"SECRET_ACCESS_X", "SECRETJWTsig_X", "eyJhbGciOiJIUzI1NiJ9", "SECRET_PASS_X", "SECRET_RESET_X", "apiKey", "password", "sessionId", "jwt");
		const previewedItems = await call("blink_fetch", { url: "/api/grades", path: "items", preview: true });
		assert.deepEqual(previewedItems.data, { type: "array", length: 1, items: { course: "string", grade: "string" } });
		absent(previewedItems, "Math", "B+");
		const previewedSecret = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "apiKey", preview: true });
		assert.equal(previewedSecret.data, "[redacted]");
		absent(previewedSecret, "SECRET_APIKEY_X");
		// Content-dependent misuse fails without a payload (auto format resolves HTML;
		// fields cannot project a scalar).
		for (const misuse of [{ url: "/grades.html", fields: ["x"] }, { url: "/grades.html", preview: true }]) {
			const rejected = await call("blink_fetch", misuse);
			assert.match(rejected.error, /fields\/preview apply only to JSON/, JSON.stringify(misuse));
			assert.equal(rejected.data, undefined);
			absent(rejected, "TERM_GRADES");
		}
		const fieldsScalar = await call("blink_fetch", { url: "/api/secret-data", format: "json", path: "status", fields: ["x"] });
		assert.match(fieldsScalar.error, /fields apply only to JSON objects or arrays/);
		absent(fieldsScalar, '"ok"');
		// Predispatch validation: incompatible or malformed fields/preview combinations
		// are rejected by parseFetchRequest before any GET is dispatched.
		const hitsBeforeShape = gradeHits;
		for (const bad of [{ fields: ["course"], preview: true }, { preview: true, offset: 1 }, { preview: true, limit: 1 },
			{ format: "html", fields: ["course"] }, { format: "text", preview: true }, { format: "json", fields: ["course"], columns: [0] },
			{ mode: "tables", fields: ["course"] }, { mode: "text", preview: true },
			{ fields: [] }, { fields: ["course", "course"] }, { fields: ["__proto__"] }, { fields: ["constructor.x"] },
			{ fields: ["bad path!"] }, { fields: "course" }, { fields: Array.from({ length: 33 }, () => "course") },
			{ preview: "yes" }, { path: "__proto__" }]) {
			const rejected = await call("blink_fetch", { url: "/api/grades", ...bad });
			assert.match(rejected.error, /Invalid fetch request/, JSON.stringify(bad));
		}
		assert.equal(gradeHits, hitsBeforeShape, "invalid fields/preview dispatched nothing");

		// Balanced/full skip fetch confirmation entirely: a denying UI (and even no UI)
		// is never consulted, so the signed-in GET still goes out.
		await command("config", "permissions balanced");
		const balancedDenied = recordConfirm(false);
		const balancedResult = await call("blink_fetch", { url: `${base}api/grades` }, balancedDenied.ctx);
		assert.equal(balancedResult.outcome, "fetched");
		assert.equal(balancedDenied.prompts.length, 0);
		const balancedNoUi = await call("blink_fetch", { url: "/api/grades" }, { hasUI: false, ui: { confirm: async () => true } });
		assert.equal(balancedNoUi.outcome, "fetched");

		// Strict still asks: denial and no-UI send nothing, approval shows the destination.
		await command("config", "permissions strict");
		const denied = recordConfirm(false);
		const hitsBeforeDeny = gradeHits;
		const deniedResult = await call("blink_fetch", { url: `${base}api/grades` }, denied.ctx);
		assert.match(deniedResult.error, /did not approve/);
		assert.equal(denied.prompts.length, 1);
		assert.match(denied.prompts[0].title, /fetch/);
		assert.ok(denied.prompts[0].message.includes(`${origin}/api/grades`), denied.prompts[0].message);
		assert.deepEqual(deniedResult.chain, []);
		assert.equal(deniedResult.effectiveUrl, `${origin}/api/grades`);
		assert.equal(gradeHits, hitsBeforeDeny);
		const noUi = await call("blink_fetch", { url: "/api/grades" }, { hasUI: false, ui: { confirm: async () => true } });
		assert.match(noUi.error, /did not approve/);
		assert.equal(gradeHits, hitsBeforeDeny);
		const strictOk = recordConfirm(true);
		const strictResult = await call("blink_fetch", { url: "/api/grades", path: "items" }, strictOk.ctx);
		assert.equal(strictResult.outcome, "fetched");
		assert.equal(strictOk.prompts.length, 1);

		// Collections reuse strict per-hop approval and never dispatch an invalid list prefix.
		const pages = { url: "/list5?page=1", nextLabel: "next", query: "detail" };
		const approvals = recordConfirm(true);
		const collected = await call("blink_fetch", pages, approvals.ctx);
		assert.equal(collected.stopped, "end", JSON.stringify(collected));
		assert.equal(collected.partial, false);
		assert.deepEqual(collected.results.map(item => item.text), ["Detail 1", "Detail 2", "Detail 3"]);
		// Collection success items strip redundant metadata (single fetch keeps it all --
		// strictResult above still carries outcome/origin/chain): no outcome/origin, no
		// restating single-hop chain, no false truncated/partial, while payload evidence stays.
		// Intermediate pages keep partial:true with their next link; the last page omits it.
		for (const [itemIndex, item] of collected.results.entries()) {
			assert.ok(!("outcome" in item) && !("origin" in item) && !("chain" in item) && !("truncated" in item), JSON.stringify(item));
			assert.equal(item.status, 200);
			assert.equal(item.format, "html");
			assert.match(item.effectiveUrl, /\/list5\?page=\d$/);
			if (itemIndex < 2) assert.equal(item.partial, true);
			else assert.ok(!("partial" in item), JSON.stringify(item));
		}
		assert.equal(strictResult.origin, origin, "standalone single fetch response is unchanged");
		assert.deepEqual(collectionHits, ["1", "2", "3"]);
		assert.equal(approvals.prompts.length, 3);
		const capped = await call("blink_fetch", { ...pages, maxPages: 1 }, approvals.ctx);
		assert.equal(capped.stopped, "page-limit");
		assert.equal(capped.partial, true);
		assert.equal(capped.results[0].next, "/list5?page=2");
		for (const page of ["loop", "unsafe", "secret"]) {
			const stopped = await call("blink_fetch", { ...pages, url: `/list5?page=${page}` }, approvals.ctx);
			assert.equal(stopped.stopped, page === "loop" ? "loop" : "error");
			assert.doesNotMatch(JSON.stringify(stopped), /PRIVATE_MARKER/);
		}
		const items = { urls: ["/list5?page=3", "/list5?page=1"], query: "Detail" };
		for (const invalid of [{ ...pages, maxPages: 21 }, { ...items, ...pages }, { ...items, urls: [pages.url, pages.url] }]) {
			assert.ok((await call("blink_fetch", invalid, approvals.ctx)).error);
		}
		const details = await call("blink_fetch", items, approvals.ctx);
		assert.deepEqual(details.results.map(item => item.text), ["Detail 3", "Detail 1"]);
		assert.equal(details.stopped, "end");
		assert.equal(details.partial, false);
		assert.equal(details.nextIndex, undefined, "a complete urls collection carries no nextIndex");
		const invalid = await call("blink_fetch", { urls: [pages.url, "https://example.org/"] }, approvals.ctx);
		assert.match(invalid.error, /same-origin/);
		const deniedList = await call("blink_fetch", items, recordConfirm(false).ctx);
		assert.equal(deniedList.stopped, "error");
		assert.equal(deniedList.results.length, 1, "the denied item's sanitized error is kept, not discarded");
		assert.match(deniedList.results[0].error, /did not approve/);
		assert.deepEqual(deniedList.results[0].chain, []);
		assert.match(deniedList.results[0].effectiveUrl, /\/list5\?page=3$/);
		assert.equal(deniedList.nextIndex, 1);
		assert.deepEqual(collectionHits, ["1", "2", "3", "1", "loop", "unsafe", "secret", "3", "1"]);

		// Strict shows the known chain before each next hop: denying the second prompt
		// dispatches the first hop only; approving every prompt follows both redirects.
		const chainHitsBefore = chainHits;
		const midHitsBefore = redirectMidHits;
		const hopPrompts = [];
		let hopAnswers = [true, false];
		const hopCtx = { hasUI: true, ui: { confirm: async (_title, message) => { hopPrompts.push(message); return hopAnswers.shift() ?? true; } } };
		const deniedHop = await call("blink_fetch", { url: "/redirect-chain" }, hopCtx);
		assert.match(deniedHop.error, /did not approve/);
		assert.equal(hopPrompts.length, 2);
		assert.ok(hopPrompts[1].includes("Known chain:"), hopPrompts[1]);
		assert.ok(hopPrompts[1].includes(`${origin}/redirect-mid`), hopPrompts[1]);
		for (const prompt of hopPrompts) assert.ok(!prompt.includes("SECRET_REDIR_X"), prompt);
		assert.equal(chainHits, chainHitsBefore + 1);
		assert.equal(redirectMidHits, midHitsBefore);
		assert.deepEqual(deniedHop.chain.map(hop => hop.status), [302]);
		assert.equal(deniedHop.effectiveUrl, `${origin}/redirect-chain`);
		hopAnswers = [true, true, true];
		hopPrompts.length = 0;
		const followedStrict = await call("blink_fetch", { url: "/redirect-chain", path: "items" }, hopCtx);
		assert.equal(followedStrict.outcome, "fetched");
		assert.deepEqual(followedStrict.data, [{ course: "Math", grade: "A" }]);
		assert.equal(hopPrompts.length, 3);
		assert.deepEqual(followedStrict.chain.map(hop => hop.status), [302, 302, 200]);
		assert.equal(followedStrict.chain[0].location, `${origin}/redirect-mid?step=1`);
		assert.equal(followedStrict.effectiveUrl, `${origin}/api/grades`);
		absent(followedStrict, "SECRET_REDIR_X", "FETCH_COOKIE_SECRET_X");
		for (const prompt of hopPrompts) assert.ok(!prompt.includes("SECRET_REDIR_X"), prompt);

		// Full also skips confirmation, even with no UI. Restore balanced afterwards.
		await command("config", "permissions full");
		const fullNoUi = await call("blink_fetch", { url: "/api/grades", path: "items" }, { hasUI: false, ui: { confirm: async () => false } });
		assert.equal(fullNoUi.outcome, "fetched");
		await command("config", "permissions balanced");

		// Cross-origin, protocol-relative and credentialed URLs fail before any prompt.
		for (const url of [`${otherBase}api/grades`, `//127.0.0.1:${otherServer.address().port}/api/grades`,
			`http://user:SECRET_PASS_X@127.0.0.1:${fetchServer.address().port}/api/grades`]) {
			const probe = recordConfirm(true);
			const rejected = await call("blink_fetch", { url }, probe.ctx);
			assert.match(rejected.error, /active page's origin|Invalid fetch request/);
			assert.equal(probe.prompts.length, 0);
			absent(rejected, "SECRET_PASS_X", "SECRET_OTHER_X");
		}
		assert.equal(otherHits, 0);

		// Extra keys (user headers) are rejected; same-origin redirects are followed once.
		const gradeHitsBeforeHeaders = gradeHits;
		const withHeaders = await call("blink_fetch", { url: "/api/grades", headers: { cookie: "session=SECRET_HEADER_X" } });
		assert.match(withHeaders.error, /Invalid fetch request/);
		absent(withHeaders, "SECRET_HEADER_X");
		assert.ok(gradeHits > hitsBeforeDeny, "strict/balanced segments above fetched grades");
		assert.equal(gradeHits, gradeHitsBeforeHeaders);
		const redirected = await call("blink_fetch", { url: "/fetch-redirect" });
		assert.equal(redirected.outcome, "fetched");
		assert.equal(redirected.format, "text");
		assert.equal(redirected.text, "SECRET_REDIRECT_TARGET_X");
		assert.equal(redirectTargetHits, 1);
		assert.deepEqual(redirected.chain.map(hop => hop.status), [302, 200]);
		assert.equal(redirected.chain[0].location, `${origin}/redirect-target`);
		assert.equal(redirected.effectiveUrl, `${origin}/redirect-target`);
		absent(redirected, "FETCH_COOKIE_SECRET_X");

		// Cross-origin, credentialed, looping, Location-less and error redirects dispatch
		// no unsafe/out-of-budget hop, and errors still carry the sanitized chain so far.
		const otherHitsBefore = otherHits;
		const crossRedirect = await call("blink_fetch", { url: "/redirect-cross" });
		assert.match(crossRedirect.error, /outside the active page's origin|unsafe/i);
		assert.deepEqual(crossRedirect.chain.map(hop => hop.status), [302]);
		assert.equal(crossRedirect.chain[0].location, undefined);
		assert.equal(crossRedirect.effectiveUrl, `${origin}/redirect-cross`);
		assert.equal(otherHits, otherHitsBefore);
		absent(crossRedirect, "SECRET_OTHER_X", otherBase);
		const gradeHitsBeforeCreds = gradeHits;
		const credsRedirect = await call("blink_fetch", { url: "/redirect-creds" });
		assert.match(credsRedirect.error, /outside the active page's origin|unsafe/i);
		assert.equal(credsRedirect.chain[0].location, undefined);
		assert.equal(gradeHits, gradeHitsBeforeCreds);
		absent(credsRedirect, "SECRET_REDIR_PASS_X");
		const loopHitsBefore = loopHits;
		const loopRedirect = await call("blink_fetch", { url: "/redirect-loop" });
		assert.match(loopRedirect.error, /redirect limit/i);
		assert.equal(loopHits, loopHitsBefore + 6);
		assert.deepEqual(loopRedirect.chain.map(hop => hop.status), [302, 302, 302, 302, 302, 302]);
		const noLocation = await call("blink_fetch", { url: "/redirect-nolocation" });
		assert.match(noLocation.error, /redirected/i);
		assert.deepEqual(noLocation.chain.map(hop => hop.status), [302]);
		const missingRedirect = await call("blink_fetch", { url: "/redirect-missing" });
		assert.match(missingRedirect.error, /status 404/);
		assert.deepEqual(missingRedirect.chain.map(hop => hop.status), [302, 404]);
		assert.equal(missingRedirect.effectiveUrl, `${origin}/missing-fetch`);
		absent(missingRedirect, "SECRET_NOT_FOUND_X");

		// Effective URLs are sanitized: sensitive query params drop, secret path segments redact.
		const secretQuery = await call("blink_fetch", { url: "/api/grades?token=SECRET_Q_X&page=2", path: "items" });
		assert.deepEqual(secretQuery.data, [{ course: "History", grade: "B+" }]);
		assert.equal(secretQuery.effectiveUrl, `${origin}/api/grades?page=2`);
		absent(secretQuery, "SECRET_Q_X");
		const secretSegment = await call("blink_fetch", { url: "/token/SECRET_PATHSEG_X" });
		assert.match(secretSegment.error, /status 404/);
		assert.equal(secretSegment.effectiveUrl, `${origin}/token/[redacted]`);
		absent(secretSegment, "SECRET_PATHSEG_X", "SECRET_NOT_FOUND_X");

		// A format mismatch returns no body at all.
		const mismatched = await call("blink_fetch", { url: "/api/secret-data", format: "html" });
		assert.match(mismatched.error, /not in the requested format/);
		assert.deepEqual(mismatched.chain.map(hop => hop.status), [200]);
		assert.equal(mismatched.effectiveUrl, `${origin}/api/[redacted]`);
		absent(mismatched, "SECRET_APIKEY_X", "SECRET_SESSION_X");

		// HTML text and tables are inert: no resources fetched, fields/scripts/hidden gone.
		const htmlText = await call("blink_fetch", { url: "/grades.html", format: "html" });
		assert.equal(htmlText.format, "html");
		assert.match(htmlText.text, /Grades/);
		assert.match(htmlText.text, /Math \| A/);
		assert.match(htmlText.text, /History&Art \| B\+/);
		assert.match(htmlText.text, /Fish & Chips/);
		assert.equal(htmlText.partial, false);
		absent(htmlText, "SECRET_TITLE_X", "SECRET_HIDDEN_ROW_X", "SECRET_HIDDEN_DIV_X", "SECRET_DISPLAY_NONE_X",
			"SECRET_ARIA_HIDDEN_X", "SECRET_SCRIPT_X", "SECRET_STYLE_CLASS_X", "SECRET_TEXTAREA_X",
			"SECRET_INPUT_X", "SECRET_OPTION_X", "SECRET_ALT_X", "SECRET_HREF_X", "<table", "<script", "<textarea");
		const htmlTables = await call("blink_fetch", { url: "/grades.html", format: "html", mode: "tables" });
		assert.equal(htmlTables.tables.length, 1);
		assert.equal(htmlTables.tables[0].caption, "TERM_GRADES");
		assert.deepEqual(htmlTables.tables[0].headings, ["Course", "Grade"]);
		assert.deepEqual(htmlTables.tables[0].rows, ["Math | A", "History&Art | B+"]);
		assert.equal(htmlTables.tables[0].mergedCells, false);
		absent(htmlTables, "SECRET_HIDDEN_ROW_X", "SECRET_SCRIPT_X", "<table", "<td>");
		assert.equal(resourceHits, 0, "fetched HTML must not fetch its linked resources");

		// Oversize JSON output and oversize HTML downloads report explicit partial/truncated.
		const bigJson = await call("blink_fetch", { url: "/api/big", path: "items" });
		assert.equal(bigJson.outcome, "fetched");
		assert.equal(bigJson.partial, true);
		assert.equal(bigJson.truncated, true);
		assert.ok(bigJson.data.length > 0 && bigJson.data.length < 160);
		assert.ok(JSON.stringify(bigJson).length <= 8100, JSON.stringify(bigJson).length);
		const bigHtml = await call("blink_fetch", { url: "/big.html", format: "html" });
		assert.equal(bigHtml.partial, true);
		assert.equal(bigHtml.truncated, true);
		assert.match(bigHtml.text, /BBB/);
		assert.ok(JSON.stringify(bigHtml).length <= 8100, JSON.stringify(bigHtml).length);
		const bigJsonBytes = await call("blink_fetch", { url: "/big.json", format: "json" });
		assert.equal(bigJsonBytes.outcome, "fetched");
		assert.equal(bigJsonBytes.format, "json");
		assert.equal(bigJsonBytes.partial, true);
		assert.equal(bigJsonBytes.truncated, true);
		assert.equal(bigJsonBytes.data, undefined);
		const badCombo = await call("blink_fetch", { url: "/api/grades", format: "text", path: "items" });
		assert.match(badCombo.error, /Invalid fetch request/);

		// The browser-context transport sends the signed-in cookies itself, redirects included.
		const viaBrowser = await call("blink_fetch", { url: "/api/grades", path: "items", transport: "browser" });
		assert.equal(viaBrowser.outcome, "fetched");
		assert.deepEqual(viaBrowser.data, [{ course: "Math", grade: "A" }]);
		const viaBrowserRedirect = await call("blink_fetch", { url: "/redirect-chain", path: "items", transport: "browser" });
		assert.equal(viaBrowserRedirect.outcome, "fetched");
		assert.deepEqual(viaBrowserRedirect.data, [{ course: "Math", grade: "A" }]);
		assert.deepEqual(viaBrowserRedirect.chain.map(hop => hop.status), [302, 302, 200]);
		absent(viaBrowserRedirect, "SECRET_REDIR_X", "FETCH_COOKIE_SECRET_X");
		const badTransport = await call("blink_fetch", { url: "/api/grades", transport: "page-script" });
		assert.match(badTransport.error, /Invalid fetch request/);
		const browserBig = await call("blink_fetch", { url: "/big.json", format: "json", transport: "browser" });
		assert.equal(browserBig.outcome, "fetched");
		assert.equal(browserBig.truncated, true);
		assert.equal(browserBig.data, undefined);

		// offset/limit slice JSON arrays and HTML table rows, retaining the safe server next.
		const slice1 = await call("blink_fetch", { url: "/api/list", path: "items", offset: 1, limit: 2 });
		assert.deepEqual(slice1.data, [{ n: 1 }, { n: 2 }]);
		assert.equal(slice1.nextOffset, 3);
		assert.equal(slice1.next, "/api/list?page=2");
		assert.equal(slice1.partial, true);
		assert.equal(slice1.truncated, false);
		absent(slice1, "SECRET_LISTNEXT_X", "FETCH_COOKIE_SECRET_X");
		const slice2 = await call("blink_fetch", { url: "/api/list", path: "items", offset: slice1.nextOffset, limit: 2 });
		assert.deepEqual(slice2.data, [{ n: 3 }, { n: 4 }]);
		assert.equal(slice2.nextOffset, undefined);
		assert.equal(slice2.next, "/api/list?page=2");
		const sliceObject = await call("blink_fetch", { url: "/api/secret-data", format: "json", offset: 1 });
		assert.match(sliceObject.error, /offset\/limit apply only to JSON arrays or HTML tables/);
		absent(sliceObject, "SECRET_APIKEY_X");
		assert.deepEqual(sliceObject.chain.map(hop => hop.status), [200]);
		for (const bad of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 1001 }, { offset: "1" }]) {
			const rejectedSlice = await call("blink_fetch", { url: "/api/list", path: "items", ...bad });
			assert.match(rejectedSlice.error, /Invalid fetch request/, JSON.stringify(bad));
		}
		const many1 = await call("blink_fetch", { url: "/grades-many.html", format: "html", mode: "tables", offset: 1, limit: 2 });
		assert.deepEqual(many1.tables.map(table => table.rows), [["B | 2", "C | 3"]]);
		assert.equal(many1.nextOffset, 3);
		assert.equal(many1.partial, true);
		const many2 = await call("blink_fetch", { url: "/grades-many.html", format: "html", mode: "tables", offset: many1.nextOffset, limit: 2 });
		assert.deepEqual(many2.tables.map(table => table.rows), [["D | 4", "E | 5"]]);
		assert.equal(many2.nextOffset, undefined);
		const textSlice = await call("blink_fetch", { url: "/grades.html", format: "html", offset: 1, limit: 1 });
		assert.match(textSlice.error, /offset\/limit apply only to JSON arrays or HTML tables/);
		assert.deepEqual(textSlice.chain.map(hop => hop.status), [200]);

		// rowQuery/columns cut sanitized cells before slicing/fitting: a late match with the
		// bulky feedback column projected out returns only that row, headings/caption kept.
		const projected = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "NEEDLETARGET", columns: [0, 2] });
		assert.equal(projected.outcome, "fetched");
		assert.equal(projected.tables.length, 1);
		assert.equal(projected.tables[0].caption, "GRADEBOOK_PROJECTED");
		assert.deepEqual(projected.tables[0].headings, ["Course", "Grade"]);
		assert.deepEqual(projected.tables[0].rows, ["NeedleTarget | A-"]);
		assert.equal(projected.tables[0].mergedCells, false);
		assert.equal(projected.partial, false);
		assert.equal(projected.nextOffset, undefined);
		absent(projected, "FEEDBACK_FILLER_X", "TARGET_FEEDBACK_X", "Early0", "N203");
		// Case-insensitive literal match in a non-returned column still finds the row.
		const byCode = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "n203", columns: [2] });
		assert.deepEqual(byCode.tables[0].headings, ["Grade"]);
		assert.deepEqual(byCode.tables[0].rows, ["A-"]);
		absent(byCode, "NeedleTarget", "FEEDBACK_FILLER_X");
		// Pagination runs over the filtered stream: needle rows sit late in the source table.
		const needlePage1 = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "needle", columns: [0, 2], offset: 0, limit: 2 });
		assert.deepEqual(needlePage1.tables.map(table => table.rows), [["NeedleAlpha | A", "NeedleBeta | B+"]]);
		assert.equal(needlePage1.nextOffset, 2);
		assert.equal(needlePage1.partial, true);
		absent(needlePage1, "FEEDBACK_FILLER_X", "HiddenNeedle_X");
		const needlePage2 = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "needle", columns: [0, 2], offset: needlePage1.nextOffset, limit: 2 });
		assert.deepEqual(needlePage2.tables.map(table => table.rows), [["NeedleTarget | A-"]]);
		assert.equal(needlePage2.nextOffset, undefined);
		assert.equal(needlePage2.partial, false);
		// Columns alone keep the caller's order; no-match keeps headings/caption with rows [].
		const reordered = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", columns: [1, 0], limit: 1 });
		assert.deepEqual(reordered.tables[0].headings, ["Code", "Course"]);
		assert.deepEqual(reordered.tables[0].rows, ["E100 | Early0"]);
		absent(reordered, "FEEDBACK_FILLER_X");
		const noMatch = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "nomatchcourse", columns: [0, 2], offset: 0, limit: 1 });
		assert.deepEqual(noMatch.tables, [{ caption: "GRADEBOOK_PROJECTED", headings: ["Course", "Grade"], rows: [], mergedCells: false }]);
		assert.equal(noMatch.partial, false);
		assert.equal(noMatch.nextOffset, undefined);
		// Hidden markup and scrubbed secrets never match: both read as no rows, leaking nothing.
		for (const probe of ["hiddenneedle", "secretjwtsig"]) {
			const miss = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: probe });
			assert.deepEqual(miss.tables, [{ caption: "GRADEBOOK_PROJECTED", headings: ["Course", "Code", "Grade", "Feedback"], rows: [], mergedCells: false }], probe);
		}
		const secretMiss = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", rowQuery: "secretjwtsig" });
		absent(secretMiss, "SECRETJWTsig_X", "SECRETJWT", "JwtRow");
		// Strict validation: bad shapes fail before any payload, wrong-surface misuse errors in build.
		for (const bad of [{ rowQuery: "" }, { rowQuery: "   " }, { rowQuery: "x".repeat(161) }, { rowQuery: "<needle>" }, { rowQuery: 7 },
			{ columns: [] }, { columns: [0, 0] }, { columns: [-1] }, { columns: [1.5] }, { columns: ["1"] }, { columns: [1000] },
			{ columns: "0" }, { columns: Array.from({ length: 33 }, (_, index) => index) }]) {
			const rejected = await call("blink_fetch", { url: "/grades-projected.html", format: "html", mode: "tables", ...bad });
			assert.match(rejected.error, /Invalid fetch request/, JSON.stringify(bad));
		}
		for (const misuse of [{ format: "json", rowQuery: "needle" }, { format: "html", mode: "text", columns: [0] },
			{ path: "items", rowQuery: "needle" }]) {
			const rejected = await call("blink_fetch", { url: "/grades-projected.html", ...misuse });
			assert.match(rejected.error, /Invalid fetch request/, JSON.stringify(misuse));
		}
		for (const misuse of [{ url: "/grades-projected.html", format: "html", rowQuery: "needle" },
			{ url: "/api/list", rowQuery: "needle" }, { url: "/api/list", columns: [0] }]) {
			const rejected = await call("blink_fetch", misuse);
			assert.match(rejected.error, /rowQuery\/columns apply only to HTML tables/, JSON.stringify(misuse));
			assert.equal(rejected.data, undefined);
			assert.equal(rejected.tables, undefined);
			absent(rejected, "FEEDBACK_FILLER_X");
		}

		// Cancellation aborts the in-flight request and returns only a generic error.
		const controller = new AbortController();
		const slowReply = extension.tools.get("blink_fetch").definition.execute("fixture", { url: "/slow-fetch", format: "json" }, controller.signal, undefined, {
			hasUI: true, ui: { confirm: async () => true },
		});
		// Let the request reach the server, then cancel.
		for (let attempt = 0; slowHits === 0 && attempt < 100; attempt++) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		assert.ok(slowHits > 0, "slow fetch never reached the server");
		controller.abort();
		const slowResult = JSON.parse((await slowReply).content[0].text);
		assert.match(slowResult.error, /cancelled/i);
		assert.deepEqual(slowResult.chain, []);
		assert.equal(slowResult.effectiveUrl, `${origin}/slow-fetch`);
		absent(slowResult, '"slow":true');
	} finally {
		otherServer.closeAllConnections?.();
		fetchServer.closeAllConnections?.();
		otherServer.close();
		fetchServer.close();
	}
});

test("blink_fetch collections share one outputLimit budget without discarding fetched items (urls keep a flagged prefix with nextOffset + nextIndex resuming every record exactly once, nextLabel stops before unfetched hops and mid-page with its page link retained after the remainder, strict prompts only for dispatched hops)", async () => {
	await command("config", "permissions balanced");
	await command("config", "outputLimit 8000");
	const apiHits = [];
	const pageHits = [];
	const bigPageHits = [];
	const ccServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		if (parsed.pathname === "/cc-home") {
			res.setHeader("Content-Type", "text/html");
			res.end("<h1>Collection budget home</h1>");
		} else if (parsed.pathname === "/cc-api") {
			const item = Number(parsed.searchParams.get("item") ?? 0);
			apiHits.push(item);
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ items: Array.from({ length: 4 }, (_, k) => ({ id: item * 10 + k, note: "n".repeat(200) })) }));
		} else if (parsed.pathname === "/cc-pages") {
			const page = Number(parsed.searchParams.get("page") ?? 1);
			pageHits.push(page);
			res.setHeader("Content-Type", "text/html");
			res.end(`<p>CCPage${page} ${"p".repeat(700)}</p>` + (page < 4 ? `<a href="/cc-pages?page=${page + 1}">Next</a>` : ""));
		} else if (parsed.pathname === "/cc-big-pages") {
			const page = Number(parsed.searchParams.get("page") ?? 1);
			bigPageHits.push(page);
			res.setHeader("Content-Type", "text/html");
			if (page === 1) res.end(`<p>CCBig1 ${"a".repeat(250)}</p><a href="/cc-big-pages?page=2">Next</a>`);
			else if (page === 2) res.end(Array.from({ length: 8 }, (_, k) => `<p>CCBig2L${k} ${"b".repeat(180)}</p>`).join("") + `<a href="/cc-big-pages?page=3">Next</a>`);
			else res.end("<p>CCBig3 end</p>");
		} else { res.statusCode = 404; res.end("no"); }
	});
	try {
		await new Promise(resolve => ccServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${ccServer.address().port}/`;
		await call("blink_open", { url: `${base}cc-home` });
		const itemUrl = item => `/cc-api?item=${item}`;
		const urls = [0, 1, 2].map(itemUrl);
		// Explicit urls: the second item is fetched, shrunk to a complete-record prefix
		// under the shared budget (never fetched-then-popped), and the third is not fetched.
		await command("config", "outputLimit 2000");
		const collectedUrls = await call("blink_fetch", { urls, format: "json", path: "items" });
		assert.equal(collectedUrls.stopped, "output-limit", JSON.stringify(collectedUrls).slice(0, 400));
		assert.equal(collectedUrls.partial, true);
		assert.equal(collectedUrls.nextIndex, 2, "nextIndex is the first explicit url not started");
		assert.deepEqual(apiHits, [0, 1], "the third url was never fetched");
		assert.ok(JSON.stringify(collectedUrls).length <= 2000, `shared budget exceeded: ${JSON.stringify(collectedUrls).length}B`);
		assert.equal(collectedUrls.results.length, 2, "the fetched second item is kept, not popped");
		assert.deepEqual(collectedUrls.results[0].data.map(record => record.id), [0, 1, 2, 3]);
		assert.ok(!("truncated" in collectedUrls.results[0]) && !("outcome" in collectedUrls.results[0]) && !("origin" in collectedUrls.results[0]) && !("chain" in collectedUrls.results[0]));
		const prefix = collectedUrls.results[1];
		assert.deepEqual(prefix.data.map(record => record.id), [10, 11], "a complete-record prefix of the second item");
		assert.ok(prefix.data.every(record => record.note.length === 200), "prefix records are complete, not cut inside");
		assert.equal(prefix.truncated, true);
		assert.equal(prefix.partial, true);
		assert.equal(prefix.nextOffset, 2, "nextOffset = request offset 0 + kept records");
		// Resume exactly once: finish item 1 from its nextOffset (a single fetch, whose
		// full metadata shape is unchanged), then resume the list at nextIndex.
		const remainder = await call("blink_fetch", { url: urls[1], format: "json", path: "items", offset: prefix.nextOffset });
		assert.equal(remainder.outcome, "fetched", "standalone single fetch keeps its full response");
		assert.ok("origin" in remainder && "chain" in remainder && remainder.truncated === false);
		assert.deepEqual(remainder.data.map(record => record.id), [12, 13]);
		const resumedUrls = await call("blink_fetch", { urls: urls.slice(collectedUrls.nextIndex), format: "json", path: "items" });
		assert.equal(resumedUrls.stopped, "end");
		assert.deepEqual(resumedUrls.results[0].data.map(record => record.id), [20, 21, 22, 23]);
		assert.deepEqual(apiHits, [0, 1, 1, 2]);
		const everyId = [...collectedUrls.results[0].data, ...prefix.data, ...remainder.data, ...resumedUrls.results[0].data].map(record => record.id);
		assert.deepEqual(everyId, [0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23], "every record exactly once across prefix, remainder and resumed list");
		// Strict mode prompts only for hops actually dispatched: the unfetched third
		// url gets no prompt and no request.
		await command("config", "permissions strict");
		apiHits.length = 0;
		const prompts = [];
		const strictReply = await extension.tools.get("blink_fetch").definition.execute("fixture", { urls, format: "json", path: "items" }, AbortSignal.timeout(30_000), undefined, {
			hasUI: true, ui: { confirm: async title => { prompts.push(title); return true; } },
		});
		const strictCollected = JSON.parse(strictReply.content[0].text);
		assert.equal(strictCollected.stopped, "output-limit");
		assert.equal(prompts.length, 2, "strict prompts stop with the budget, before the unfetched third url");
		assert.deepEqual(apiHits, [0, 1]);
		await command("config", "permissions balanced");
		// nextLabel pages: a complete page is kept with its next link, and the walk
		// stops before fetching a page that cannot fit a minimal item beside it.
		await command("config", "outputLimit 1000");
		const firstPage = await call("blink_fetch", { url: "/cc-pages?page=1", nextLabel: "Next" });
		assert.equal(firstPage.stopped, "output-limit", JSON.stringify(firstPage).slice(0, 300));
		assert.equal(firstPage.partial, true);
		assert.deepEqual(pageHits, [1], "no unnecessary page request was dispatched");
		assert.equal(firstPage.results.length, 1);
		assert.ok(!("truncated" in firstPage.results[0]), "the retained page is complete");
		assert.match(firstPage.results[0].text, /CCPage1/);
		assert.equal(firstPage.results[0].next, "/cc-pages?page=2", "the last retained next resumes the walk");
		assert.ok(JSON.stringify(firstPage).length <= 1000);
		const pageTexts = [firstPage.results[0].text];
		let cursor = firstPage.results[0].next;
		for (let follows = 0; cursor && follows++ < 6;) {
			const page = await call("blink_fetch", { url: cursor, nextLabel: "Next" });
			pageTexts.push(page.results[0].text);
			if (page.stopped === "end") { cursor = undefined; break; }
			assert.equal(page.stopped, "output-limit", JSON.stringify(page).slice(0, 300));
			cursor = page.results[0].next;
			assert.ok(cursor, "each capped walk retains the next page link");
		}
		assert.deepEqual(pageTexts.join("\n").match(/CCPage\d/g), ["CCPage1", "CCPage2", "CCPage3", "CCPage4"], "every page exactly once");
		assert.deepEqual(pageHits, [1, 2, 3, 4], "resuming never refetched a retained page");
		// A page cut mid-way by the shared budget is kept flagged with its page link
		// retained for after the remainder, and later pages are not fetched in this walk.
		const bigWalk = await call("blink_fetch", { url: "/cc-big-pages?page=1", nextLabel: "Next" });
		assert.equal(bigWalk.stopped, "output-limit", JSON.stringify(bigWalk).slice(0, 300));
		assert.equal(bigWalk.partial, true);
		assert.deepEqual(bigPageHits, [1, 2], "page 3 was never fetched past the cut page");
		assert.match(bigWalk.results[0].text, /CCBig1/);
		assert.equal(bigWalk.results[1].truncated, true);
		assert.equal(bigWalk.results[1].partial, true);
		assert.equal(bigWalk.results[1].next, "/cc-big-pages?page=3", "the cut page retains its next-page link for after its remainder");
		assert.ok(bigWalk.results[1].text.length > 0 && !bigWalk.results[1].text.includes("CCBig3"));
		assert.ok(JSON.stringify(bigWalk).length <= 1000, `shared budget exceeded: ${JSON.stringify(bigWalk).length}B`);
		// Finishing that page (one-page collection) returns the text prefix source and its page link again.
		const page2Single = await call("blink_fetch", { url: "/cc-big-pages?page=2", nextLabel: "Next", maxPages: 1 });
		assert.equal(page2Single.stopped, "incomplete-page", "the page itself is still cut at the single-fetch limit");
		assert.ok(page2Single.results[0].text.startsWith(bigWalk.results[1].text), "the kept cut text is a prefix of the page's one-page text");
		assert.equal(page2Single.results[0].next, "/cc-big-pages?page=3");
		const page3 = await call("blink_fetch", { url: page2Single.results[0].next });
		assert.match(page3.text, /CCBig3 end/);
	} finally {
		await command("config", "permissions balanced");
		await command("config", "outputLimit 8000");
		ccServer.closeAllConnections?.();
		ccServer.close();
	}
});

test("incomplete lone records are marked partialRecord with no advancing nextOffset across fetch, batch and collections (fetch-layer single-record shrink, collection prefix-to-one then inside, one-row table)", async () => {
	await command("config", "permissions balanced");
	await command("config", "outputLimit 1000");
	const prServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		const item = Number(parsed.searchParams.get("item") ?? 0);
		if (parsed.pathname === "/pr-home") { res.setHeader("Content-Type", "text/html"); res.end("<h1>Partial records</h1>"); }
		else if (parsed.pathname === "/pr-api/items") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ items: Array.from({ length: 3 }, (_, id) => ({ id, note: "n".repeat(900) })) })); }
		else if (parsed.pathname === "/pr-api/pair") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ items: [{ id: item * 10, note: "n".repeat(250) }, { id: item * 10 + 1, note: "n".repeat(250) }] })); }
		else if (parsed.pathname === "/pr-tables") { res.setHeader("Content-Type", "text/html"); res.end(`<table><tr><th>Id</th><th>Val</th></tr><tr><td>${item}a</td><td>${"y".repeat(200)}</td></tr><tr><td>${item}b</td><td>${"y".repeat(200)}</td></tr></table>`); }
		else { res.statusCode = 404; res.end("no"); }
	});
	try {
		await new Promise(resolve => prServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${prServer.address().port}/`;
		await call("blink_open", { url: `${base}pr-home` });
		// Existing fetch input: a limit=1, fields-projected window over 3 records whose lone
		// record the fetch layer itself shortens from inside must not claim a cursor past it.
		const lone = await call("blink_fetch", { url: "/pr-api/items", format: "json", path: "items", limit: 1, fields: ["id", "note"] });
		assert.equal(lone.partialRecord, true, JSON.stringify(lone).slice(0, 300));
		assert.equal(lone.nextOffset, undefined, "partial record must not offer an advancing cursor");
		assert.equal(lone.truncated, true);
		assert.equal(lone.partial, true);
		assert.equal(lone.data.length, 1);
		assert.equal(lone.data[0].id, 0);
		assert.ok(lone.data[0].note.length > 0 && lone.data[0].note.length < 900 && /^n*$/.test(lone.data[0].note), "lone record shortened from inside");
		// The same view projects into batch steps, full and compact, without regaining a cursor.
		const tabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId;
		const loneStep = { op: "fetch", tabId, url: "/pr-api/items", format: "json", path: "items", limit: 1, fields: ["id", "note"] };
		const loneFull = await call("blink_batch", { steps: [loneStep], compact: false });
		assert.equal(loneFull.steps[0].fetch.partialRecord, true, JSON.stringify(loneFull).slice(0, 300));
		assert.equal(loneFull.steps[0].fetch.nextOffset, undefined);
		assert.deepEqual(loneFull.steps[0].fetch.data, lone.data);
		const loneCompact = await call("blink_batch", { steps: [loneStep], compact: true });
		assert.equal(loneCompact.steps[0].partialRecord, true, JSON.stringify(loneCompact).slice(0, 300));
		assert.equal(loneCompact.steps[0].nextOffset, undefined);
		assert.deepEqual(loneCompact.steps[0].data, lone.data);
		// Collection fitter: a two-record item prefix-fits to one complete record, then the
		// shared budget cuts inside that record — the corrected nextOffset must be revoked.
		const collected = await call("blink_fetch", { urls: [0, 1].map(item => `/pr-api/pair?item=${item}`), format: "json", path: "items" });
		assert.equal(collected.stopped, "output-limit", JSON.stringify(collected).slice(0, 300));
		assert.ok(JSON.stringify(collected).length <= 1000, `shared budget exceeded: ${JSON.stringify(collected).length}B`);
		assert.deepEqual(collected.results[0].data.map(record => record.id), [0, 1], "first item stays complete");
		const prefix = collected.results[1];
		assert.equal(prefix.partialRecord, true, JSON.stringify(prefix).slice(0, 300));
		assert.equal(prefix.nextOffset, undefined, "collection must not resume past an incomplete record");
		assert.equal(prefix.truncated, true);
		assert.equal(prefix.partial, true);
		assert.equal(prefix.data.length, 1);
		assert.equal(prefix.data[0].id, 10);
		assert.ok(prefix.data[0].note.length > 0 && prefix.data[0].note.length < 250 && /^n*$/.test(prefix.data[0].note), "kept record shortened from inside");
		// Same path for a one-row table: prefix to a single complete row, then cut inside it.
		// The existing single-fetch input entering the collection is two complete rows.
		const singleTable = await call("blink_fetch", { url: "/pr-tables?item=1", format: "html", mode: "tables" });
		assert.equal(singleTable.outcome, "fetched", JSON.stringify(singleTable).slice(0, 300));
		assert.deepEqual(singleTable.tables.flatMap(table => table.rows).map(row => row.split(" | ")[0]), ["1a", "1b"]);
		assert.equal(singleTable.partialRecord, undefined);
		const tables = await call("blink_fetch", { urls: [0, 1].map(item => `/pr-tables?item=${item}`), format: "html", mode: "tables" });
		assert.equal(tables.stopped, "output-limit", JSON.stringify(tables).slice(0, 300));
		assert.ok(JSON.stringify(tables).length <= 1000, `shared budget exceeded: ${JSON.stringify(tables).length}B`);
		assert.deepEqual(tables.results[0].tables.flatMap(table => table.rows).map(row => row.split(" | ")[0]), ["0a", "0b"], "first table stays complete");
		const rowItem = tables.results[1];
		assert.equal(rowItem.partialRecord, true, JSON.stringify(rowItem).slice(0, 300));
		assert.equal(rowItem.nextOffset, undefined, "collection must not resume past an incomplete row");
		assert.equal(rowItem.truncated, true);
		assert.equal(rowItem.partial, true);
		const rows = rowItem.tables.flatMap(table => table.rows);
		assert.equal(rows.length, 1);
		assert.ok(rows[0].startsWith("1a | y"), `row prefix kept: ${rows[0].slice(0, 40)}`);
		assert.ok(rows[0].length > 5 && rows[0].length < 205, `row shortened from inside: ${rows[0].length}B`);
	} finally {
		await command("config", "permissions balanced");
		await command("config", "outputLimit 8000");
		prServer.closeAllConnections?.();
		prServer.close();
	}
});

// Minimal one-page PDF with a large marker line, for the rendered-viewer check.
function visionPdf() {
	const content = "BT /F1 36 Tf 72 700 Td (VISIONPDFMARKER42) Tj ET\nBT /F1 20 Tf 72 640 Td (second line here) Tj ET\n";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${content.length} >>\nstream\n${content}endstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = [];
	objects.forEach((body, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf, "latin1");
}

test("blink_batch fetch steps run same-origin cookie-authenticated GETs on existing and non-active tabs (strict stops approval-required, cross-origin/invalid fail safely, timeout cancels without replay) and standalone click/press/select take one bounded adaptive post-action wait without extra waits elsewhere", async () => {
	assert.ok(extension.tools.has("blink_batch"), "installed package must expose blink_batch");
	await command("config", "outputLimit 8000");
	await command("config", "permissions balanced");
	let g1Hits = 0, g2Hits = 0, slowHits = 0, beaconHits = 0, signedHits = 0;
	const bfServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		const signedIn = (req.headers.cookie ?? "").includes("bf_session=BF_COOKIE_SECRET_X");
		if (parsed.pathname === "/bf-home") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<button id="go">Go</button><button id="go2">Second</button><button id="busy">Busy</button><input id="name" aria-label="Name"><select id="choice" aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select><div id="out"></div><script>document.getElementById('go').addEventListener('click',()=>{fetch('/bf-beacon').catch(()=>{});setTimeout(()=>{document.getElementById('out').textContent='ClickedText';},250);});let busyTimer=0,busyN=0;document.getElementById('go2').addEventListener('click',()=>{clearInterval(busyTimer);busyTimer=0;document.getElementById('out').textContent='SecondText';});document.getElementById('busy').addEventListener('click',()=>{fetch('/bf-beacon').catch(()=>{});if(!busyTimer)busyTimer=setInterval(()=>{document.getElementById('out').textContent='Busy'+(++busyN);},50);});</script>`);
		} else if (parsed.pathname === "/bf-set") {
			res.setHeader("Set-Cookie", "bf_session=BF_COOKIE_SECRET_X; Path=/; HttpOnly");
			res.setHeader("Content-Type", "text/html");
			res.end("<h1>Ready</h1>");
		} else if (parsed.pathname === "/bf-beacon") {
			beaconHits++;
			res.end("ok");
		} else if (parsed.pathname === "/bf-api/grades1") {
			g1Hits++;
			if (signedIn) signedHits++;
			res.setHeader("Content-Type", "application/json");
			res.statusCode = signedIn ? 200 : 401;
			res.end(JSON.stringify(signedIn ? { items: [{ course: "Math", grade: "A" }] } : { detail: "no" }));
		} else if (parsed.pathname === "/bf-api/grades2") {
			g2Hits++;
			if (signedIn) signedHits++;
			res.setHeader("Content-Type", "text/html");
			res.statusCode = signedIn ? 200 : 401;
			res.end("<table><tr><th>Course</th><th>Grade</th><th>Feedback</th></tr><tr><td>Math</td><td>A</td><td>BULK_FEEDBACK_X</td></tr><tr><td>History</td><td>B</td><td>other</td></tr></table>");
		} else if (parsed.pathname === "/bf-slow") {
			slowHits++;
			const timer = setTimeout(() => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ slow: true })); }, 1_500);
			res.on("close", () => clearTimeout(timer));
		} else { res.statusCode = 404; res.end("no"); }
	});
	try {
		await new Promise(resolve => bfServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${bfServer.address().port}/`;
		const port = bfServer.address().port;
		await call("blink_open", { url: `${base}bf-home` });
		await call("blink_open", { url: `${base}bf-set` });
		await call("blink_open", { url: `${base}bf-home` });
		const tabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId;
		const refFor = (snapshot, pattern) => { const ref = snapshot.match(pattern)?.[1]; assert.ok(ref, `missing ref for ${pattern}`); return ref; };
		const observed = await call("blink_observe", {});
		const keptGo2Ref = refFor(observed.snapshot, /\[(e\d+)\] button Second/);
		// A second tab becomes active; batch fetches must still run on tabId without switching to it.
		const otherTabId = (await call("blink_tabs", { action: "open", url: `${base}bf-home` })).tabId;
		const mainBatch = await call("blink_batch", { compact: false, steps: [
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "items" },
			{ op: "fetch", tabId, url: "/bf-api/grades2", mode: "tables", rowQuery: "Math", columns: [0, 1] },
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "items", transport: "browser" },
		] });
		assert.equal(mainBatch.outcome, "completed", JSON.stringify(mainBatch));
		assert.deepEqual(mainBatch.steps[0].fetch.data, [{ course: "Math", grade: "A" }]);
		assert.equal(mainBatch.steps[0].fetch.status, 200);
		assert.deepEqual(mainBatch.steps[1].fetch.tables[0].rows, ["Math | A"]);
		assert.deepEqual(mainBatch.steps[1].fetch.tables[0].headings, ["Course", "Grade"]);
		assert.equal(mainBatch.steps[2].status, "ok");
		assert.equal(signedHits, 3, "every batch fetch hop carried the session cookie");
		assert.ok(!JSON.stringify(mainBatch).includes("BULK_FEEDBACK_X"), "rowQuery/columns cut bulk cells before output");
		assert.ok(!JSON.stringify(mainBatch).includes("BF_COOKIE_SECRET_X"));
		assert.equal((await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId, otherTabId, "batch fetch did not switch the active tab");
		// Invalid fetch params reject the whole batch before any dispatch.
		const beforeInvalid = g1Hits;
		const invalidBatch = await call("blink_batch", { steps: [
			{ op: "fetch", tabId, url: "/bf-api/grades1" },
			{ op: "fetch", tabId, url: "/bf-api/grades1", offset: -1 },
		] });
		assert.match(invalidBatch.error, /Invalid fetch/);
		assert.equal(g1Hits, beforeInvalid, "invalid batch dispatched nothing");
		// v0.1.8 batch fetch fields/preview/missing-hint steps through the registered tool.
		const shapedBatch = await call("blink_batch", { compact: false, steps: [
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "items", fields: ["grade"] },
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", preview: true },
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "nope.deeper" },
		] });
		assert.equal(shapedBatch.outcome, "partial", JSON.stringify(shapedBatch));
		assert.deepEqual(shapedBatch.steps[0].fetch.data, [{ grade: "A" }]);
		assert.ok(!JSON.stringify(shapedBatch.steps[0]).includes("Math"), "batch fields dropped the course sibling");
		assert.deepEqual(shapedBatch.steps[1].fetch.data, { items: { type: "array", length: 1, items: { course: "string", grade: "string" } } });
		assert.ok(!JSON.stringify(shapedBatch.steps[1]).includes("Math"), "batch preview carried no values");
		assert.equal(shapedBatch.steps[2].status, "failed");
		assert.match(shapedBatch.steps[2].cause, /JSON path was not found.*Available keys: items/);
		// Invalid fields/preview combinations reject the whole batch before dispatch.
		const beforeShapeBatch = g1Hits;
		for (const badStep of [{ preview: true, offset: 1 }, { fields: ["course"], preview: true }, { fields: ["__proto__"] }]) {
			const badBatch = await call("blink_batch", { steps: [
				{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "items", fields: ["course"] },
				{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", ...badStep },
			] });
			assert.match(badBatch.error, /Invalid fetch/, JSON.stringify(badStep));
		}
		assert.equal(g1Hits, beforeShapeBatch, "invalid shaped batch dispatched nothing");
		// Cross-origin fetch fails its step (undispatched) while its same-tab group-mate still runs.
		const beforeCross = g1Hits;
		const crossBatch = await call("blink_batch", { steps: [
			{ op: "fetch", tabId, url: `http://localhost:${port}/bf-api/grades1` },
			{ op: "fetch", tabId, url: "/bf-api/grades1", format: "json", path: "items" },
		] });
		assert.equal(crossBatch.outcome, "partial", JSON.stringify(crossBatch));
		assert.match(crossBatch.steps[0].cause, /origin/);
		assert.equal(crossBatch.steps[0].retrySafe, false);
		assert.equal(crossBatch.steps[1].status, "ok");
		assert.equal(g1Hits, beforeCross + 1, "cross-origin hop was never dispatched");
		// Strict mode: fetch steps stop approval-required before dispatch and later steps are skipped.
		await command("config", "permissions strict");
		const beforeStrict = g1Hits + g2Hits;
		const strictBatch = await call("blink_batch", { steps: [
			{ op: "fetch", tabId, url: "/bf-api/grades1" },
			{ op: "act", tabId, request: { action: "wait", milliseconds: 10 } },
		] });
		await command("config", "permissions balanced");
		assert.equal(strictBatch.steps[0].status, "approval-required", JSON.stringify(strictBatch));
		assert.match(strictBatch.steps[0].nextAction, /blink_fetch/);
		assert.equal(strictBatch.steps[1].status, "skipped");
		assert.equal(g1Hits + g2Hits, beforeStrict, "strict batch fetch dispatched nothing");
		// Batch deadline cancels a slow fetch hop once (no replay).
		const timedBatch = await call("blink_batch", { timeoutMs: 200, steps: [{ op: "fetch", tabId, url: "/bf-slow" }] });
		assert.equal(timedBatch.outcome, "cancelled", JSON.stringify(timedBatch));
		assert.match(timedBatch.steps[0].cause, /deadline|cancelled/i);
		assert.equal(slowHits, 1);
		// Fetches left the tab's refs intact: the pre-batch sibling ref still acts after switching back.
		await call("blink_tabs", { action: "switch", tabId });
		assert.equal((await call("blink_act", { action: "hover", ref: keptGo2Ref })).outcome, "performed");
		const freshRefs = async () => {
			const snap = (await call("blink_observe", {})).snapshot;
			return { go: refFor(snap, /\[(e\d+)\] button Go/), go2: refFor(snap, /\[(e\d+)\] button Second/), busy: refFor(snap, /\[(e\d+)\] button Busy/), name: refFor(snap, /\[(e\d+)\] textbox Name/), choice: refFor(snap, /\[(e\d+)\] combobox Choice/) };
		};
		const timed = async params => { const start = Date.now(); const result = await call("blink_act", params); return { result, elapsed: Date.now() - start }; };
		// Click without verification: the one adaptive wait returns early once load
		// plus a short DOM-quiet period are seen, well under the old fixed 2s settle,
		// and makes no claim that the page's later 250ms timer already fired.
		let refs = await freshRefs();
		const clicked = await timed({ action: "click", ref: refs.go });
		assert.equal(clicked.result.outcome, "performed");
		assert.ok(clicked.elapsed < 2_000, `click adaptive wait elapsed ${clicked.elapsed}ms`);
		assert.equal((await call("blink_act", { action: "wait", expectText: "ClickedText" })).outcome, "verified", "the 250ms timer text is reachable by an explicit wait");
		// Explicit verification, hover and fill get no extra adaptive wait.
		refs = await freshRefs();
		const verified = await timed({ action: "click", ref: refs.go2, expectText: "SecondText" });
		assert.equal(verified.result.outcome, "verified");
		assert.ok(verified.elapsed < 2_000, `verified click elapsed ${verified.elapsed}ms`);
		refs = await freshRefs();
		const hovered = await timed({ action: "hover", ref: refs.go });
		assert.equal(hovered.result.outcome, "performed");
		assert.ok(hovered.elapsed < 2_000, `hover elapsed ${hovered.elapsed}ms`);
		refs = await freshRefs();
		const filled = await timed({ action: "fill", ref: refs.name, value: "Alice" });
		assert.equal(filled.result.outcome, "performed");
		assert.ok(filled.elapsed < 2_000, `fill elapsed ${filled.elapsed}ms`);
		// Select keeps its internal chosen-option check and masked selection, with
		// the same early adaptive wait instead of a fixed settle.
		refs = await freshRefs();
		const selected = await timed({ action: "select", ref: refs.choice, value: "Beta" });
		assert.equal(selected.result.outcome, "performed");
		assert.match(selected.result.selection ?? "", /Beta/);
		assert.ok(selected.elapsed < 2_000, `select adaptive wait elapsed ${selected.elapsed}ms`);
		// A page that never goes quiet bounds the adaptive wait at its 5s cap:
		// performed, single dispatch, well under the old 2s + 30s stacking.
		refs = await freshRefs();
		const busied = await timed({ action: "click", ref: refs.busy });
		assert.equal(busied.result.outcome, "performed");
		assert.ok(busied.elapsed >= 4_500 && busied.elapsed < 7_000, `bounded adaptive wait elapsed ${busied.elapsed}ms`);
		assert.match((await call("blink_act", { action: "click", ref: refs.busy })).error ?? "", /missing or changed/, "busy ref consumed exactly once");
		// Cancelling during the adaptive wait still reports performed promptly,
		// consumes only the acted ref, and keeps siblings.
		refs = await freshRefs();
		const beaconBefore = beaconHits;
		const controller = new AbortController();
		const cancelStart = Date.now();
		const pending = extension.tools.get("blink_act").definition.execute("fixture", { action: "click", ref: refs.busy }, controller.signal, undefined, { hasUI: true, ui: { confirm: async () => true } });
		while (beaconHits === beaconBefore) await new Promise(resolve => setTimeout(resolve, 5));
		// The beacon fires inside the click handler, and the never-quiet page keeps
		// the adaptive wait open, so the abort lands inside it, not at a boundary.
		controller.abort();
		const abortedReply = JSON.parse((await pending).content[0].text);
		assert.equal(abortedReply.outcome, "performed", JSON.stringify(abortedReply));
		assert.ok(Date.now() - cancelStart < 2_500, `adaptive cancellation elapsed ${Date.now() - cancelStart}ms`);
		assert.match((await call("blink_act", { action: "click", ref: refs.busy })).error ?? "", /missing or changed/);
		assert.equal((await call("blink_act", { action: "click", ref: refs.go2 })).outcome, "performed", "sibling ref survived an adaptive-wait cancellation");
	} finally {
		await command("config", "permissions balanced");
		bfServer.closeAllConnections?.();
		bfServer.close();
	}
});

test("blink_batch compact defaults to true (omitted equals compact:true, explicit compact:false is the full reply) and shrinks successful fetch/extract/read results without losing evidence (full vs compact bytes, partial/error steps keep every field, invalid compact dispatches nothing)", async () => {
	assert.equal(extension.tools.get("blink_batch").definition.parameters.properties.compact.type, "boolean", "registered schema exposes compact");
	await command("config", "outputLimit 8000");
	await command("config", "permissions balanced");
	let itemsHits = 0, trackedHits = 0;
	const cbServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		if (parsed.pathname === "/cb-home") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main><h1>CompactBatchHome</h1><button id="cbbtn">Compact Button</button><input id="cbcode" aria-label="Code"><p id="cbecho"></p><table><caption>Plan fees</caption><thead><tr><th>Plan</th><th>Fee</th></tr></thead><tbody><tr><td>Basic</td><td>$10</td></tr><tr><td>Pro</td><td>$20</td></tr><tr><td>Team</td><td>$30</td></tr></tbody></table><a href="/cb-a">Alpha guide</a><a href="/cb-b">Beta guide</a><a href="/cb-c">Gamma guide</a><a href="/cb-d">Delta guide</a><a href="/cb-e">Epsilon guide</a><a href="/cb-f">Zeta guide</a><p>CompactEvidenceMarker</p><script>const i=document.getElementById('cbcode');i.value='EchoSecret7';document.getElementById('cbecho').textContent='EchoSecret7 visible';</script></main>`);
		} else if (parsed.pathname === "/cb-tracked") {
			trackedHits++;
			res.setHeader("Content-Type", "text/html");
			res.end("<h1> tracked </h1>");
		} else if (parsed.pathname === "/cb-api/items") {
			itemsHits++;
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ items: [{ course: "Math", grade: "A" }] }));
		} else if (parsed.pathname === "/cb-api/paged") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ items: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }] }));
		} else if (parsed.pathname === "/cb-api/table") {
			res.setHeader("Content-Type", "text/html");
			res.end("<table><caption>Grades</caption><tr><th>Course</th><th>Grade</th></tr><tr><td>Math</td><td>A</td></tr><tr><td>History</td><td>B</td></tr></table>");
		} else if (parsed.pathname === "/cb-big") {
			res.setHeader("Content-Type", "text/plain");
			res.end(`BigFetchMarker ${"filler ".repeat(1400)}`);
		} else { res.statusCode = 404; res.end("no"); }
	});
	try {
		await new Promise(resolve => cbServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${cbServer.address().port}/`;
		const port = cbServer.address().port;
		await call("blink_open", { url: `${base}cb-home` });
		const tabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId;
		const rawCall = async params => {
			const reply = await extension.tools.get("blink_batch").definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, { hasUI: true, ui: { confirm: async () => true } });
			assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER|EchoSecret7/i);
			return reply;
		};
		const steps = [
			{ op: "read", tabId },
			{ op: "extract", tabId, mode: "tables" },
			{ op: "extract", tabId, mode: "links" },
			{ op: "extract", tabId, mode: "text" },
			{ op: "fetch", tabId, url: "/cb-api/paged", format: "json", path: "items", limit: 2 },
			{ op: "fetch", tabId, url: "/cb-api/table", mode: "tables" },
			{ op: "act", tabId, request: { action: "wait", milliseconds: 10 } },
		];
		const fullReply = await rawCall({ steps, compact: false });
		const fullText = fullReply.content[0].text;
		const full = JSON.parse(fullText);
		// Ref numbering advances on every read, so compare texts with ref numbers normalized.
		const normRefs = text => text.replace(/\[e\d+\]/g, "[eN]");
		// Explicit false is the unchanged full reply; omitted defaults to compact:true.
		const falseText = (await rawCall({ steps, compact: false })).content[0].text;
		assert.equal(normRefs(falseText), normRefs(fullText), "compact:false must leave the response exactly unchanged");
		assert.ok(!falseText.includes('"compact"'), "compact:false adds no marker");
		const compactReply = await rawCall({ steps, compact: true });
		const compactText = compactReply.content[0].text;
		const defaultText = (await rawCall({ steps })).content[0].text;
		assert.equal(normRefs(defaultText), normRefs(compactText), "omitted compact must equal compact:true (the default)");
		assert.equal(JSON.parse(defaultText).compact, true, "omitted compact carries the compact marker");
		const compact = JSON.parse(compactText);
		const fullBytes = Buffer.byteLength(fullText);
		const compactBytes = Buffer.byteLength(compactText);
		assert.ok(compactBytes < fullBytes, `compact ${compactBytes}B must be smaller than full ${fullBytes}B`);
		assert.ok(compactBytes * 100 <= fullBytes * 85, `compact must be materially smaller: ${compactBytes}B vs full ${fullBytes}B`);
		for (const reply of [fullReply, compactReply]) assert.deepEqual(Object.keys(reply.details).sort(), ["elapsedMs", "retries"], "details carry metrics only, never a duplicate payload");
		assert.equal(full.outcome, "completed", JSON.stringify(full));
		assert.equal(compact.outcome, "completed");
		assert.equal(compact.compact, true);
		assert.equal(compact.untrustedPage, true);
		assert.ok(!("compact" in full));
		assert.deepEqual(compact.steps.map(step => step.op), full.steps.map(step => step.op), "stable step order");
		assert.deepEqual(compact.steps.map(step => step.tabId), full.steps.map(step => step.tabId), "tab identity kept");
		// Read: snapshot and refs identical, defaults omitted, true retrySafe kept.
		assert.equal(normRefs(compact.steps[0].snapshot), normRefs(full.steps[0].snapshot));
		assert.equal(compact.steps[0].refs, full.steps[0].refs);
		assert.ok(compact.steps[0].refs > 0 && compact.steps[0].snapshot.includes("CompactEvidenceMarker"));
		assert.equal(compact.steps[0].retrySafe, true);
		assert.ok(!("truncated" in compact.steps[0]) && full.steps[0].truncated === false);
		// Extract tables: same caption/headings/rows/source; mergedCells/sourceExact defaults omitted.
		assert.equal(compact.steps[1].mode, "tables");
		assert.equal(compact.steps[1].source, full.steps[1].data.source);
		assert.deepEqual(compact.steps[1].tables.map(table => table.rows), full.steps[1].data.tables.map(table => table.rows));
		assert.deepEqual(compact.steps[1].tables.map(table => table.headings), full.steps[1].data.tables.map(table => table.headings));
		assert.equal(compact.steps[1].tables[0].caption, full.steps[1].data.tables[0].caption);
		assert.ok(compact.steps[1].tables.every(table => !("mergedCells" in table)) && full.steps[1].data.tables.every(table => table.mergedCells === false));
		assert.ok(!("sourceExact" in compact.steps[1]) && full.steps[1].data.sourceExact === true);
		// Extract links: same labels/urls; exact:true omitted per link.
		assert.equal(compact.steps[2].links.length, full.steps[2].data.links.length);
		assert.deepEqual(compact.steps[2].links.map(link => [link.label, link.url]), full.steps[2].data.links.map(link => [link.label, link.url]));
		assert.ok(compact.steps[2].links.every(link => !("exact" in link)) && full.steps[2].data.links.every(link => link.exact === true));
		// Extract text: same text, redaction count kept, secret never shown.
		assert.equal(compact.steps[3].text, full.steps[3].data.text);
		assert.ok(full.steps[3].data.redacted >= 1, JSON.stringify(full.steps[3].data));
		assert.equal(compact.steps[3].redacted, full.steps[3].data.redacted);
		assert.match(compact.steps[3].text, /\[redacted\]/);
		// Fetch JSON: same data/effectiveUrl, HTTP status flattened, continuation kept, single-hop chain dropped.
		assert.deepEqual(compact.steps[4].data, full.steps[4].fetch.data);
		assert.equal(compact.steps[4].fetchStatus, 200);
		assert.equal(compact.steps[4].format, "json");
		assert.equal(compact.steps[4].effectiveUrl, full.steps[4].fetch.effectiveUrl);
		assert.equal(compact.steps[4].nextOffset, 2);
		assert.equal(compact.steps[4].nextOffset, full.steps[4].fetch.nextOffset);
		assert.ok(!("chain" in compact.steps[4]) && full.steps[4].fetch.chain.length === 1);
		assert.ok(!("truncated" in compact.steps[4]) && full.steps[4].fetch.truncated === false);
		assert.equal(compact.steps[4].partial, true, "nextOffset remaining keeps partial:true");
		assert.equal(compact.steps[4].partial, full.steps[4].fetch.partial);
		// Fetch tables: same headings/rows.
		assert.deepEqual(compact.steps[5].tables.map(table => table.rows), full.steps[5].fetch.tables.map(table => table.rows));
		assert.deepEqual(compact.steps[5].tables.map(table => table.headings), full.steps[5].fetch.tables.map(table => table.headings));
		// Act: performed outcome kept.
		assert.equal(compact.steps[6].outcome, "performed");
		assert.equal(compact.steps[6].outcome, full.steps[6].outcome);
		// Successful compact steps carry no index or constant retry counters.
		for (const step of compact.steps) {
			assert.equal(step.status, "ok");
			assert.ok(!("index" in step) && !("attempts" in step) && !("retries" in step), JSON.stringify(step));
		}
		assert.ok(!("retrySafe" in compact.steps[1]) && !("retrySafe" in compact.steps[4]));
		// Partial batch: ok steps compact, the failed step keeps every field.
		const partialSteps = [
			{ op: "fetch", tabId, url: "/cb-api/items", format: "json", path: "items" },
			{ op: "fetch", tabId, url: `http://localhost:${port}/cb-api/items` },
			{ op: "extract", tabId, mode: "text", query: "CompactEvidenceMarker" },
		];
		const partialFull = await call("blink_batch", { steps: partialSteps, compact: false });
		const partialCompact = await call("blink_batch", { steps: partialSteps, compact: true });
		const partialDefault = await call("blink_batch", { steps: partialSteps });
		assert.equal(partialDefault.compact, true, "omitted compact defaults to true on a partial batch");
		assert.equal(partialDefault.steps[0].op, "fetch");
		assert.ok(!("fetch" in partialDefault.steps[0]) && "data" in partialDefault.steps[0], "default batch flattens fetch payloads");
		assert.equal(partialCompact.outcome, "partial", JSON.stringify(partialCompact));
		assert.deepEqual(partialCompact.steps[0].data, partialFull.steps[0].fetch.data);
		assert.deepEqual(partialCompact.steps[1], partialFull.steps[1], "failed step unchanged incl. cause/retrySafe/nextAction");
		assert.match(partialCompact.steps[1].cause, /origin/);
		assert.match(partialCompact.steps[1].nextAction, /blink_fetch|Observe/);
		assert.equal(partialCompact.steps[2].text, partialFull.steps[2].data.text);
		// Truncated fetch: truncated/partial flags and the same text survive compacting.
		const bigSteps = [{ op: "fetch", tabId, url: "/cb-big", format: "text" }];
		const bigFull = await call("blink_batch", { steps: bigSteps, compact: false });
		const bigCompact = await call("blink_batch", { steps: bigSteps, compact: true });
		assert.equal(bigFull.steps[0].fetch.truncated, true);
		assert.equal(bigCompact.steps[0].truncated, true);
		assert.equal(bigCompact.steps[0].partial, true);
		assert.equal(bigCompact.steps[0].text, bigFull.steps[0].fetch.text);
		// Invalid compact rejects the whole batch before any dispatch.
		for (const bad of ["yes", 1]) {
			const hitsBefore = itemsHits + trackedHits;
			const invalid = await call("blink_batch", { compact: bad, steps: [{ op: "read", url: `${base}cb-tracked` }, { op: "fetch", tabId, url: "/cb-api/items" }] });
			assert.match(invalid.error, /compact must be true or false/, JSON.stringify(invalid));
			assert.equal(itemsHits + trackedHits, hitsBefore, "invalid compact dispatched nothing");
		}
	} finally {
		await command("config", "permissions balanced");
		await command("config", "outputLimit 8000");
		cbServer.closeAllConnections?.();
		cbServer.close();
	}
});

test("blink_batch compact:true shares one outputLimit budget across steps (uneven projected JSON and multi-table prefixes keep corrected nextOffset, following it returns every row exactly once, oversized single records and non-pageable payloads truncate with guidance instead of zero-progress cursors)", async t => {
	await command("config", "permissions balanced");
	const lbItems = Array.from({ length: 24 }, (_, id) => ({ id, note: "n".repeat(500 + (id % 4) * 37), extra: `drop-${id}` }));
	const lbRow = (prefix, index, ch) => `<tr><td>${prefix}${index}</td><td>${ch.repeat(480 + (index % 3) * 40)}</td></tr>`;
	const lbTables = `<table><caption>Alpha</caption><tr><th>Id</th><th>Val</th></tr>${Array.from({ length: 10 }, (_, i) => lbRow("a", i, "y")).join("")}</table><table><caption>Beta</caption><tr><th>Id</th><th>Val</th></tr>${Array.from({ length: 10 }, (_, i) => lbRow("b", i, "z")).join("")}</table>`;
	const lbServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		if (parsed.pathname === "/lb-home") { res.setHeader("Content-Type", "text/html"); res.end("<h1>Layer3Budget</h1>"); }
		else if (parsed.pathname === "/lb-api/items") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ items: lbItems })); }
		else if (parsed.pathname === "/lb-api/small") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ items: [{ id: 100 }, { id: 101 }] })); }
		else if (parsed.pathname === "/lb-api/tables") { res.setHeader("Content-Type", "text/html"); res.end(lbTables); }
		else if (parsed.pathname === "/lb-api/huge") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ items: [{ id: 99, blob: "z".repeat(5000) }] })); }
		else if (parsed.pathname === "/lb-api/mid") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ name: "x".repeat(350) })); }
		else if (parsed.pathname === "/lb-api/object") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ id: 7, summary: "s".repeat(900), detail: "d".repeat(900) })); }
		else if (parsed.pathname === "/lb-api/shorttext") { res.setHeader("Content-Type", "text/plain"); res.end(`ShortMarker ${"f".repeat(300)}`); }
		else if (parsed.pathname === "/lb-api/bigtext") { res.setHeader("Content-Type", "text/plain"); res.end(`BigTextMarker ${"f".repeat(4000)}`); }
		else { res.statusCode = 404; res.end("no"); }
	});
	const rawText = async params => {
		const reply = await extension.tools.get("blink_batch").definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, { hasUI: true, ui: { confirm: async () => true } });
		assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER/i);
		return reply.content[0].text;
	};
	try {
		await new Promise(resolve => lbServer.listen(0, "127.0.0.1", resolve));
		await command("config", "outputLimit 8000");
		await call("blink_open", { url: `http://127.0.0.1:${lbServer.address().port}/lb-home` });
		const tabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId;
		const fetchItems = extra => ({ op: "fetch", tabId, url: "/lb-api/items", format: "json", path: "items", fields: ["id", "note"], ...extra });
		const fetchTables = extra => ({ op: "fetch", tabId, url: "/lb-api/tables", mode: "tables", ...extra });
		// Uneven projected JSON: two large windows (second already paged) plus a tiny step.
		const stepsA = [fetchItems({ limit: 8 }), fetchItems({ offset: 8, limit: 8 }), { op: "fetch", tabId, url: "/lb-api/small", format: "json", path: "items" }];
		const fullA = await call("blink_batch", { steps: stepsA, compact: false });
		assert.equal(fullA.outcome, "completed", JSON.stringify(fullA));
		const compactTextA = await rawText({ steps: stepsA, compact: true });
		const compactA = JSON.parse(compactTextA);
		const bytesA = Buffer.byteLength(compactTextA);
		t.diagnostic(`layer3 uneven JSON compact ${bytesA}B <= 8000B license`);
		assert.ok(bytesA <= 8000, `shared budget exceeded: ${bytesA}B`);
		assert.deepEqual(compactA.steps[2].data, fullA.steps[2].fetch.data, "small step keeps its full space while large steps give theirs back");
		let trimmedA = 0;
		for (const [index, requestOffset] of [[0, 0], [1, 8]]) {
			const got = compactA.steps[index].data;
			const full = fullA.steps[index].fetch.data;
			assert.ok(got.length >= 1 && got.length <= full.length, `step ${index} prefix length`);
			got.forEach((record, at) => assert.deepEqual(record, full[at], `step ${index} record ${at} is the contiguous prefix`));
			if (got.length < full.length) {
				trimmedA++;
				assert.equal(compactA.steps[index].nextOffset, requestOffset + got.length, `step ${index} nextOffset = request offset + returned`);
				assert.equal(compactA.steps[index].truncated, true);
			} else assert.equal(compactA.steps[index].nextOffset, fullA.steps[index].fetch.nextOffset);
		}
		assert.ok(trimmedA >= 1, "shared budget must actually trim a large step");
		// Follow the first cursor: every projected row exactly once, no hang, no repeat.
		const collected = [...compactA.steps[0].data];
		let cursor = compactA.steps[0].nextOffset;
		let follows = 0;
		while (cursor !== undefined && follows++ < 10) {
			const page = await call("blink_batch", { steps: [fetchItems({ offset: cursor, limit: 8 })], compact: true });
			assert.equal(page.steps[0].status, "ok", JSON.stringify(page));
			collected.push(...page.steps[0].data);
			const next = page.steps[0].nextOffset;
			if (next !== undefined) assert.ok(next > cursor, "nextOffset must progress");
			cursor = next;
		}
		assert.ok(follows < 10, "JSON paging terminated");
		assert.deepEqual(collected.map(record => record.id), Array.from({ length: 24 }, (_, id) => id), "all projected rows exactly once");
		assert.ok(collected.every(record => !("extra" in record) && record.note === "n".repeat(500 + (record.id % 4) * 37)));
		// Multi-table concatenated rows: JSON steps force the shared trim onto table prefixes.
		const stepsB = [fetchItems({ limit: 8 }), fetchItems({ offset: 8, limit: 8 }), fetchTables({ limit: 6 }), fetchTables({ offset: 6, limit: 6 })];
		const fullB = await call("blink_batch", { steps: stepsB, compact: false });
		assert.equal(fullB.outcome, "completed", JSON.stringify(fullB));
		const compactTextB = await rawText({ steps: stepsB, compact: true });
		const compactB = JSON.parse(compactTextB);
		const bytesB = Buffer.byteLength(compactTextB);
		t.diagnostic(`layer3 multi-table compact ${bytesB}B <= 8000B license`);
		assert.ok(bytesB <= 8000, `shared budget exceeded: ${bytesB}B`);
		const rowsOf = step => (step.tables ?? step.fetch?.tables ?? []).flatMap(table => table.rows);
		let trimmedB = 0;
		for (const [index, requestOffset] of [[2, 0], [3, 6]]) {
			const got = rowsOf(compactB.steps[index]);
			const full = rowsOf(fullB.steps[index]);
			assert.ok(got.length >= 1 && got.length <= full.length, `table step ${index} prefix length`);
			got.forEach((row, at) => assert.equal(row, full[at], `table step ${index} row ${at} is the concatenated prefix`));
			assert.deepEqual(compactB.steps[index].tables[0].headings, ["Id", "Val"]);
			if (got.length < full.length) {
				trimmedB++;
				assert.equal(compactB.steps[index].nextOffset, requestOffset + got.length, `table step ${index} nextOffset counts concatenated rows`);
			} else assert.equal(compactB.steps[index].nextOffset, fullB.steps[index].fetch.nextOffset);
		}
		assert.ok(trimmedB >= 1, "shared budget must trim a table step");
		const collectedRows = [...rowsOf(compactB.steps[2])];
		let tableCursor = compactB.steps[2].nextOffset;
		let tableFollows = 0;
		while (tableCursor !== undefined && tableFollows++ < 20) {
			const page = await call("blink_batch", { steps: [fetchTables({ offset: tableCursor, limit: 6 })], compact: true });
			assert.equal(page.steps[0].status, "ok", JSON.stringify(page));
			collectedRows.push(...rowsOf(page.steps[0]));
			const next = page.steps[0].nextOffset;
			if (next !== undefined) assert.ok(next > tableCursor, "table nextOffset must progress");
			tableCursor = next;
		}
		assert.ok(tableFollows < 20, "table paging terminated");
		assert.deepEqual(collectedRows.map(row => row.split(" | ")[0]), [...Array.from({ length: 10 }, (_, i) => `a${i}`), ...Array.from({ length: 10 }, (_, i) => `b${i}`)], "all table rows exactly once across tables");
		// Oversized lone record: shrunk in place, present once, no zero-progress cursor.
		await command("config", "outputLimit 1000");
		const stepsC = [{ op: "fetch", tabId, url: "/lb-api/huge", format: "json", path: "items" }, { op: "fetch", tabId, url: "/lb-api/bigtext", format: "text" }];
		const compactTextC = await rawText({ steps: stepsC, compact: true });
		const compactC = JSON.parse(compactTextC);
		const bytesC = Buffer.byteLength(compactTextC);
		t.diagnostic(`layer3 oversized-record compact ${bytesC}B <= 1000B license`);
		assert.ok(bytesC <= 1000, `shared budget exceeded: ${bytesC}B`);
		const huge = compactC.steps[0];
		assert.ok(Array.isArray(huge.data) && huge.data.length === 1 && huge.data[0].id === 99, JSON.stringify(huge).slice(0, 200));
		assert.ok(huge.data[0].blob.length > 0 && huge.data[0].blob.length < 5000 && /^z*$/.test(huge.data[0].blob));
		assert.equal(huge.nextOffset, undefined, "lone record must not offer a zero-progress cursor");
		assert.equal(huge.truncated, true);
		assert.equal(huge.partial, true);
		// Non-pageable JSON object: truncated with narrowing guidance, no fake pagination.
		await command("config", "outputLimit 2000");
		const stepsD = [{ op: "fetch", tabId, url: "/lb-api/object", format: "json" }, { op: "fetch", tabId, url: "/lb-api/shorttext", format: "text" }];
		const fullD = await call("blink_batch", { steps: stepsD, compact: false });
		assert.equal(fullD.outcome, "completed", JSON.stringify(fullD));
		const compactTextD = await rawText({ steps: stepsD, compact: true });
		const compactD = JSON.parse(compactTextD);
		const bytesD = Buffer.byteLength(compactTextD);
		t.diagnostic(`layer3 non-pageable compact ${bytesD}B <= 2000B license`);
		assert.ok(bytesD <= 2000, `shared budget exceeded: ${bytesD}B`);
		const object = compactD.steps[0];
		assert.equal(object.data.id, 7);
		assert.ok(object.data.summary.length > 0 && object.data.summary.length <= 900 && /^s*$/.test(object.data.summary));
		assert.ok(object.data.detail.length > 0 && object.data.detail.length <= 900 && /^d*$/.test(object.data.detail));
		assert.ok(object.data.summary.length + object.data.detail.length < 1800, "object payload was compact-trimmed");
		assert.equal(object.truncated, true);
		assert.equal(object.partial, true);
		assert.ok(!("nextOffset" in object), "no fake pagination for a non-pageable object");
		assert.match(object.nextAction, /Truncated to budget/);
		assert.equal(compactD.steps[1].text, fullD.steps[1].fetch.text, "small text step untouched");
		// Several mid-sized non-pageable records: the first trim adds guidance, but payload
		// must keep shrinking until the whole reply fits (no early stall, no silent drops).
		await command("config", "outputLimit 1000");
		const stepsE = Array.from({ length: 4 }, () => ({ op: "fetch", tabId, url: "/lb-api/mid", format: "json" }));
		const compactTextE = await rawText({ steps: stepsE, compact: true });
		const compactE = JSON.parse(compactTextE);
		const bytesE = Buffer.byteLength(compactTextE);
		t.diagnostic(`layer3 mid-sized records compact ${bytesE}B <= 1000B license`);
		assert.ok(bytesE <= 1000, `shared budget exceeded: ${bytesE}B`);
		let trimmedE = 0;
		let guidanceE = 0;
		for (const step of compactE.steps) {
			assert.equal(step.status, "ok", JSON.stringify(step));
			if (step.nextAction) guidanceE++;
			if (step.data?.name === undefined) {
				trimmedE++;
				assert.equal(step.truncated, true, "dropped payload is flagged, never silent");
			} else {
				assert.ok(/^x*$/.test(step.data.name) && step.data.name.length <= 350, JSON.stringify(step.data));
				if (step.data.name.length < 350) {
					trimmedE++;
					assert.equal(step.truncated, true);
					assert.equal(step.partial, true);
				}
			}
		}
		assert.ok(trimmedE >= 1, "mid-sized records were actually trimmed to fit");
		assert.ok(guidanceE >= 1, "narrowing guidance carried once, not repeated per step");
	} finally {
		await command("config", "permissions balanced");
		await command("config", "outputLimit 8000");
		lbServer.closeAllConnections?.();
		lbServer.close();
	}
});

test("blink_batch same-tab cookie fetches overlap up to the concurrency cap (server-measured peak in-flight), results stay in step order, and browser-transport fetches on one tab stay serialized", async () => {
	await command("config", "concurrency 3");
	await command("config", "permissions balanced");
	await command("config", "outputLimit 8000");
	let inFlight = 0, peak = 0;
	const concServer = createServer((req, res) => {
		const parsed = new URL(req.url, "http://127.0.0.1");
		if (parsed.pathname === "/conc-home") {
			res.setHeader("Content-Type", "text/html");
			res.end("<h1>Concurrency</h1>");
		} else if (parsed.pathname === "/conc-api") {
			inFlight++;
			peak = Math.max(peak, inFlight);
			let settled = false;
			const finish = () => { if (!settled) { settled = true; clearTimeout(timer); inFlight--; } };
			const timer = setTimeout(() => {
				res.setHeader("Content-Type", "application/json");
				res.end(JSON.stringify({ i: Number(parsed.searchParams.get("i") ?? 0) }));
				finish();
			}, Number(parsed.searchParams.get("delay") ?? 500));
			res.on("close", finish);
		} else { res.statusCode = 404; res.end("no"); }
	});
	try {
		await new Promise(resolve => concServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${concServer.address().port}/`;
		await call("blink_open", { url: `${base}conc-home` });
		const tabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active).tabId;
		const fetchStep = (i, delay, transport) => ({ op: "fetch", tabId, url: `/conc-api?i=${i}&delay=${delay}`, format: "json", path: "i", ...(transport ? { transport } : {}) });
		// Three delayed cookie fetches on ONE tab: staggered delays mean completion order
		// (2,3,1) differs from step order, yet results must come back in step order.
		peak = 0;
		const overlap = await call("blink_batch", { compact: false, steps: [fetchStep(1, 700), fetchStep(2, 500), fetchStep(3, 600)] });
		assert.equal(overlap.outcome, "completed", JSON.stringify(overlap));
		assert.deepEqual(overlap.steps.map(step => step.fetch.data), [1, 2, 3]);
		assert.ok(peak > 1, `same-tab cookie fetches peaked at ${peak} in flight`);
		assert.ok(peak <= 3, `same-tab cookie fetches peaked at ${peak}, above the concurrency cap 3`);
		assert.equal(peak, 3);
		// Five same-tab cookie fetches still respect the cap of 3.
		peak = 0;
		const capped = await call("blink_batch", { compact: false, steps: [1, 2, 3, 4, 5].map(i => fetchStep(i, 500)) });
		assert.equal(capped.outcome, "completed", JSON.stringify(capped));
		assert.deepEqual(capped.steps.map(step => step.fetch.data), [1, 2, 3, 4, 5]);
		assert.equal(peak, 3, `five same-tab fetches peaked at ${peak}`);
		// Browser-transport fetches on one tab stay serialized (shared context guard).
		peak = 0;
		const browserSerial = await call("blink_batch", { compact: false, steps: [fetchStep(1, 400, "browser"), fetchStep(2, 400, "browser")] });
		assert.equal(browserSerial.outcome, "completed", JSON.stringify(browserSerial));
		assert.equal(peak, 1, `browser-transport same-tab fetches peaked at ${peak}`);
	} finally {
		concServer.closeAllConnections?.();
		concServer.close();
	}
});

test("blink_vision sends a strict-approved viewport PNG (balanced/full skip the prompt; bounded fullPage optional) as image content (never details or disk), including a rendered PDF, and sends nothing on strict denial, strict no UI, invalid input, cancellation or a login challenge", async () => {
	assert.ok(extension.tools.has("blink_vision"), "installed package must expose blink_vision");
	const pdf = visionPdf();
	const visionServer = createServer((req, res) => {
		if (req.url === "/vision-home") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<h1>Vision home</h1><button id="b">VisionButton</button>` +
				`<div style="width:600px;height:500px;background:#204060;color:#fff;font-size:40px">VISIONHOME</div>` +
				`<div style="width:600px;height:500px;background:#806020;color:#fff;font-size:40px">SECOND BLOCK</div>`);
		} else if (req.url === "/vision-login") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<h1>Vision login</h1><label>Password <input type="password"></label>`);
		} else if (req.url === "/vision.pdf") {
			res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length });
			res.end(pdf);
		} else { res.writeHead(404); res.end(); }
	});
	const execVision = async (params, ctx, signal) => {
		const reply = await extension.tools.get("blink_vision").definition.execute("fixture", params, signal ?? AbortSignal.timeout(30_000), undefined, ctx);
		assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER/i);
		return reply;
	};
	const visionCtx = (decide, messages = []) => ({
		hasUI: true,
		ui: { confirm: async (_title, message) => { messages.push(message); return decide(message); } },
	});
	const imageOf = reply => reply.content.find(part => part.type === "image");
	const textOf = reply => JSON.parse(reply.content[0].text);
	const exportsDir = join(home, ".pi", "blink", "exports");
	const listing = async () => { try { return (await readdir(exportsDir)).sort(); } catch { return []; } };
	try {
		await new Promise(resolve => visionServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${visionServer.address().port}/`;
		const origin = new URL(base).origin;
		const exportsBefore = await listing();
		await call("blink_open", { url: `${base}vision-home` });
		const snapshot = await call("blink_observe", {});
		const buttonRef = snapshot.snapshot.match(/\[(e\d+)\] button VisionButton/)?.[1];
		assert.ok(buttonRef, "vision fixture button ref");
		// Balanced (the default) skips this confirmation entirely, like
		// blink_fetch: the callback is never invoked, even when it would refuse
		// or no UI exists, and the image still returns. Default capture is the
		// viewport (the context's default 1280x720), never details or disk.
		assert.match(await command("config", "permissions balanced"), /balanced/);
		const balancedMessages = [];
		const balanced = await execVision({}, visionCtx(() => false, balancedMessages));
		assert.equal(balancedMessages.length, 0, "balanced mode must not prompt for blink_vision");
		assert.equal(balanced.isError, false);
		const balancedImage = imageOf(balanced);
		assert.ok(balancedImage, "balanced vision must return Pi image content");
		assert.equal(balancedImage.mimeType, "image/png");
		const png = Buffer.from(balancedImage.data, "base64");
		assert.equal(png.subarray(0, 4).toString("hex"), "89504e47");
		assert.equal(png.readUInt32BE(16), 1280, "viewport PNG width");
		assert.equal(png.readUInt32BE(20), 720, "viewport PNG height");
		const summary = textOf(balanced);
		assert.equal(summary.outcome, "seen");
		assert.equal(summary.origin, origin);
		assert.equal(summary.bytes, png.byteLength);
		assert.equal(summary.fullPage, false);
		assert.equal(summary.untrustedPage, true);
		// Privacy: the base64 pixels travel only in the image content — never in the
		// text summary or in details.
		assert.ok(!JSON.stringify(summary).includes(balancedImage.data));
		assert.ok(!JSON.stringify(balanced.details).includes(balancedImage.data));
		assert.deepEqual(Object.keys(balanced.details), ["elapsedMs"]);
		const noUi = await execVision({}, { hasUI: false, ui: { confirm: async () => true } });
		assert.ok(imageOf(noUi), "balanced mode needs no UI to send vision");
		// Invalid arguments likewise send nothing and never prompt.
		const invalidMessages = [];
		const invalid = await execVision({ path: "C:/evil.png" }, visionCtx(() => true, invalidMessages));
		assert.equal(imageOf(invalid), undefined);
		assert.match(textOf(invalid).error, /fullPage/);
		assert.equal(invalidMessages.length, 0);
		const badFullPage = await execVision({ fullPage: "yes" }, visionCtx(() => true, invalidMessages));
		assert.equal(imageOf(badFullPage), undefined);
		assert.match(textOf(badFullPage).error, /fullPage/);
		assert.equal(invalidMessages.length, 0);
		// An already-cancelled caller sends nothing.
		const cancelled = new AbortController();
		cancelled.abort();
		const cancelledReply = await execVision({}, visionCtx(() => true), cancelled.signal);
		assert.equal(imageOf(cancelledReply), undefined);
		assert.match(textOf(cancelledReply).error, /cancelled/i);
		// Strict permission mode prompts on every call: denial or no UI sends
		// nothing, and the prompt names the origin, the unredacted pixels going
		// to the model/provider, and that nothing is saved to disk.
		assert.match(await command("config", "permissions strict"), /strict/);
		const deniedMessages = [];
		const denied = await execVision({}, visionCtx(() => false, deniedMessages));
		assert.equal(imageOf(denied), undefined);
		assert.equal(denied.isError, true);
		assert.match(textOf(denied).error, /did not approve/);
		assert.equal(deniedMessages.length, 1);
		assert.ok(deniedMessages[0].includes(origin), deniedMessages[0]);
		assert.match(deniedMessages[0], /unredacted/);
		assert.match(deniedMessages[0], /model\/provider/);
		assert.match(deniedMessages[0], /Nothing is saved to disk/);
		const strictNoUi = await execVision({}, { hasUI: false, ui: { confirm: async () => true } });
		assert.equal(imageOf(strictNoUi), undefined);
		assert.match(textOf(strictNoUi).error, /did not approve/);
		const okMessages = [];
		const seen = await execVision({}, visionCtx(() => true, okMessages));
		assert.equal(okMessages.length, 1);
		assert.equal(seen.isError, false);
		const image = imageOf(seen);
		assert.ok(image, "strict-approved vision must return Pi image content");
		const seenPng = Buffer.from(image.data, "base64");
		assert.equal(seenPng.readUInt32BE(16), 1280, "strict viewport PNG width");
		assert.equal(seenPng.readUInt32BE(20), 720, "strict viewport PNG height");
		assert.equal(textOf(seen).fullPage, false);
		// Optional bounded full-page capture: the strict prompt names it and the
		// PNG is taller than the viewport while keeping its width.
		const fullPageMessages = [];
		const fullPageSeen = await execVision({ fullPage: true }, visionCtx(() => true, fullPageMessages));
		assert.equal(fullPageMessages.length, 1);
		assert.match(fullPageMessages[0], /full-page/);
		assert.equal(fullPageSeen.isError, false);
		const fullImage = imageOf(fullPageSeen);
		assert.ok(fullImage, "full-page vision must return Pi image content");
		const fullPng = Buffer.from(fullImage.data, "base64");
		// Full-page width is the content width (the viewport minus its scrollbar),
		// so assert the band rather than the viewport's exact 1280.
		assert.ok(fullPng.readUInt32BE(16) >= 1200 && fullPng.readUInt32BE(16) <= 1280, `full-page PNG width ${fullPng.readUInt32BE(16)}`);
		assert.ok(fullPng.readUInt32BE(20) > 720, `full-page PNG height ${fullPng.readUInt32BE(20)} must exceed the viewport`);
		assert.equal(textOf(fullPageSeen).fullPage, true);
		assert.ok(!JSON.stringify(fullPageSeen.details).includes(fullImage.data));
		// Full permission mode likewise skips the prompt entirely.
		assert.match(await command("config", "permissions full"), /full/);
		const fullMessages = [];
		const fullSeen = await execVision({}, visionCtx(() => false, fullMessages));
		assert.equal(fullMessages.length, 0, "full mode must not prompt for blink_vision");
		assert.ok(imageOf(fullSeen), "full-mode vision must return Pi image content");
		// Existing refs survive a screenshot (it issues and clears none).
		assert.equal((await call("blink_act", { action: "scroll", ref: buttonRef })).outcome, "performed");
		// A login challenge sends nothing and never reaches the prompt.
		await call("blink_open", { url: `${base}vision-login` });
		const loginMessages = [];
		const challenged = await execVision({}, visionCtx(() => true, loginMessages));
		assert.equal(imageOf(challenged), undefined);
		assert.match(textOf(challenged).error, /Sign-in required: a sign-in or verification form is visible/);
		assert.equal(loginMessages.length, 0);
		// A PDF in Chromium's built-in viewer renders as its page pixels, not a
		// toolbar-only frame: a real PNG well above a blank-bar size, unlike the
		// HTML shot above. (Viewport only: off-screen pages need scroll/zoom.)
		await call("blink_open", { url: `${base}vision.pdf` });
		await new Promise(resolve => setTimeout(resolve, 1500));
		const pdfReply = await execVision({}, visionCtx(() => true));
		const pdfImage = imageOf(pdfReply);
		assert.ok(pdfImage, `PDF vision failed: ${pdfReply.content[0].text}`);
		const pdfPng = Buffer.from(pdfImage.data, "base64");
		assert.equal(pdfPng.subarray(0, 4).toString("hex"), "89504e47");
		assert.ok(pdfPng.byteLength > 6000, `rendered PDF screenshot suspiciously small: ${pdfPng.byteLength}`);
		assert.ok(!pdfPng.equals(png), "PDF screenshot must differ from the HTML screenshot");
		// Nothing was written to disk by any vision call above.
		assert.deepEqual(await listing(), exportsBefore);
	} finally {
		visionServer.closeAllConnections?.();
		visionServer.close();
		await command("config", "reset");
	}
});

test("scrubbed effectiveUrl (origin+path) rides open, tabs list/open/switch and observe; extracted links keep safe numeric/pagination params and drop secret or unknown values with exact:false", async () => {
	const urlServer = createServer((req, res) => {
		const path = (req.url ?? "").split("?")[0];
		if (path === "/deep/page" || path === "/other" || path === "/plain" || path === "/target") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main><h1>${path}</h1><p>page body</p></main>`);
		} else if (path === "/links") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<main><h1>Links</h1>` +
				`<a href="/target?page=2&offset=20">PageTwo</a>` +
				`<a href="/target?ou=12345">OuNumeric</a>` +
				`<a href="/target?token=PRIVATE_MARKER&page=3">SecretParam</a>` +
				`<a href="/target?session=PRIVATE_MARKER">SessionParam</a>` +
				`<a href="/target?unknown=PRIVATE_MARKER">UnknownRisky</a>` +
				`<a href="/target?foo=barbazqux">UnknownAlpha</a>` +
				`<a href="/target?page=2#frag">FragLink</a>` +
				`<a href="/target?sort=asc&page=1">SortPage</a>` +
				`<a href="/secret/PRIVATE_MARKER/path">SecretPath</a>` +
				`<a href="/plain">PlainLink</a></main>`);
		} else { res.writeHead(404); res.end(); }
	});
	try {
		await new Promise(resolve => urlServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${urlServer.address().port}/`;
		const origin = new URL(base).origin;
		// blink_open: scrubbed effective origin+path, query/fragment dropped.
		const opened = await call("blink_open", { url: `${base}deep/page?token=PRIVATE_MARKER&page=2#frag` });
		assert.equal(opened.outcome, "navigated", opened.error);
		assert.equal(opened.effectiveUrl, `${origin}/deep/page`);
		assert.equal(opened.exact, false);
		// blink_observe carries the same scrubbed address of the observed page.
		const observed = await call("blink_observe", {});
		assert.equal(observed.outcome, "observed", observed.error);
		assert.equal(observed.effectiveUrl, `${origin}/deep/page`);
		assert.equal(observed.exact, false);
		// blink_tabs list/open/switch expose origin plus the scrubbed path.
		const listed = await call("blink_tabs", { action: "list" });
		const active = listed.tabs.find(tab => tab.active);
		assert.ok(active, "an active tab must be listed");
		assert.equal(active.origin, origin);
		assert.equal(active.effectiveUrl, `${origin}/deep/page`);
		assert.equal(active.exact, false);
		const openedTab = await call("blink_tabs", { action: "open", url: `${base}other?ou=42` });
		assert.equal(openedTab.outcome, "opened", openedTab.error);
		assert.equal(openedTab.origin, origin);
		assert.equal(openedTab.effectiveUrl, `${origin}/other`);
		assert.equal(openedTab.exact, false);
		const switched = await call("blink_tabs", { action: "switch", tabId: active.tabId });
		assert.equal(switched.outcome, "switched", switched.error);
		assert.equal(switched.effectiveUrl, `${origin}/deep/page`);
		assert.equal(switched.exact, false);
		// A clean path carries effectiveUrl with no exact marker at all.
		await call("blink_open", { url: `${base}plain` });
		const plainObserved = await call("blink_observe", {});
		assert.equal(plainObserved.effectiveUrl, `${origin}/plain`);
		assert.equal("exact" in plainObserved, false);
		// Extracted links: safe numeric/pagination params survive exactly;
		// secret, unknown and fragment parts are dropped with exact:false.
		await call("blink_open", { url: `${base}links` });
		const links = await call("blink_extract", { mode: "links" });
		assert.equal(links.outcome, "extracted", links.error);
		const byLabel = new Map(links.data.links.map(link => [link.label, link]));
		assert.equal(byLabel.get("PageTwo")?.url, `${origin}/target?page=2&offset=20`);
		assert.equal(byLabel.get("PageTwo")?.exact, true);
		assert.equal(byLabel.get("OuNumeric")?.url, `${origin}/target?ou=12345`);
		assert.equal(byLabel.get("OuNumeric")?.exact, true);
		assert.equal(byLabel.get("SortPage")?.url, `${origin}/target?sort=asc&page=1`);
		assert.equal(byLabel.get("SortPage")?.exact, true);
		assert.equal(byLabel.get("SecretParam")?.url, `${origin}/target?page=3`);
		assert.equal(byLabel.get("SecretParam")?.exact, false);
		assert.equal(byLabel.get("SessionParam")?.url, `${origin}/target`);
		assert.equal(byLabel.get("SessionParam")?.exact, false);
		assert.equal(byLabel.get("UnknownRisky")?.url, `${origin}/target`);
		assert.equal(byLabel.get("UnknownRisky")?.exact, false);
		assert.equal(byLabel.get("UnknownAlpha")?.url, `${origin}/target`);
		assert.equal(byLabel.get("UnknownAlpha")?.exact, false);
		assert.equal(byLabel.get("FragLink")?.url, `${origin}/target?page=2`);
		assert.equal(byLabel.get("FragLink")?.exact, false);
		assert.equal(byLabel.get("SecretPath")?.url, `${origin}/secret/[redacted]/[redacted]`);
		assert.equal(byLabel.get("SecretPath")?.exact, false);
		assert.equal(byLabel.get("PlainLink")?.url, `${origin}/plain`);
		assert.equal(byLabel.get("PlainLink")?.exact, true);
		assert.doesNotMatch(JSON.stringify(links), /PRIVATE_MARKER/);
		// blink_fetch keeps its prior scrubbed effectiveUrl: the sensitive param
		// is dropped, the pagination param survives, in result and chain alike.
		const fetched = await call("blink_fetch", { url: `${base}target?page=2&token=PRIVATE_MARKER` });
		assert.equal(fetched.outcome, "fetched", fetched.error);
		assert.equal(fetched.effectiveUrl, `${origin}/target?page=2`);
		assert.equal(fetched.chain[0]?.url, `${origin}/target?page=2`);
	} finally {
		urlServer.closeAllConnections?.();
		urlServer.close();
	}
});

// Minimal three-page PDF: each page is a full-page distinct colour fill plus a large
// marker, so a screenshot's dominant page colour proves which page's content is visible
// (a toolbar-only change cannot move these counts by thousands of samples).
function layer5Pdf() {
	const pages = [
		["1 0.85 0.85 rg", "PAGEONEMARKER"],
		["0.85 1 0.85 rg", "PAGETWOMARKER"],
		["0.85 0.85 1 rg", "PAGETHREEMARKER"],
	];
	const streams = pages.map(([colour, text]) => `${colour}\n0 0 612 792 re f\n0 0 0 rg\nBT /F1 44 Tf 72 700 Td (${text}) Tj ET\n`);
	const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 6 0 R 9 0 R] /Count 3 >>"];
	pages.forEach((_page, index) => {
		const first = 3 + index * 3;
		objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${first + 1} 0 R /Resources << /Font << /F1 ${first + 2} 0 R >> >> >>`);
		objects.push(`<< /Length ${streams[index].length} >>\nstream\n${streams[index]}endstream`);
		objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	});
	let pdf = "%PDF-1.4\n";
	const offsets = [];
	objects.forEach((body, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf, "latin1");
}

// Count sampled pixels of each synthetic page colour in a Chromium screenshot PNG:
// decode IDAT with zlib and undo the per-row PNG filters (8-bit RGB/RGBA only).
function layer5PageColours(png) {
	assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
	let width = 0, height = 0, colourType = 0;
	const idat = [];
	for (let off = 8; off < png.length;) {
		const length = png.readUInt32BE(off);
		const type = png.subarray(off + 4, off + 8).toString("latin1");
		if (type === "IHDR") { width = png.readUInt32BE(off + 8); height = png.readUInt32BE(off + 12); assert.equal(png[off + 16], 8); colourType = png[off + 17]; }
		else if (type === "IDAT") idat.push(png.subarray(off + 8, off + 8 + length));
		if (type === "IEND") break;
		off += 12 + length;
	}
	const bpp = colourType === 6 ? 4 : 3;
	assert.ok(colourType === 2 || colourType === 6, "screenshot PNG colour type");
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * bpp;
	const rows = Buffer.alloc(height * stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const cur = rows.subarray(y * stride, (y + 1) * stride);
		const prev = y ? rows.subarray((y - 1) * stride, y * stride) : null;
		for (let x = 0; x < stride; x++) {
			const a = x >= bpp ? cur[x - bpp] : 0, b = prev ? prev[x] : 0, c = prev && x >= bpp ? prev[x - bpp] : 0;
			let p = 0;
			if (filter === 1) p = a;
			else if (filter === 2) p = b;
			else if (filter === 3) p = (a + b) >> 1;
			else if (filter === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c); }
			cur[x] = (src[x] + p) & 255;
		}
	}
	const counts = [0, 0, 0, 0, 0, 0];
	for (let y = 0; y < height; y += 4) for (let x = 0; x < width; x += 4) {
		const i = (y * width + x) * bpp, r = rows[i], g = rows[i + 1], b = rows[i + 2];
		if (r > 240 && g > 190 && g < 235 && b > 190 && b < 235) counts[0]++;
		else if (g > 240 && r > 190 && r < 235 && b > 190 && b < 235) counts[1]++;
		else if (b > 240 && r > 190 && r < 235 && g > 190 && g < 235) counts[2]++;
		else if (r > 240 && g < 20 && b < 20) counts[3]++;
		else if (g > 240 && r < 20 && b < 20) counts[4]++;
		else if (b > 240 && r < 20 && g < 20) counts[5]++;
	}
	return counts;
}

test("Layer 5 ref-less pixel scroll moves the HTML viewport both ways, steps a synthetic multi-page PDF to distinct visible pages, preserves refs and batch parity, and rejects unbounded or mixed shapes before dispatch", async () => {
	const pdf = layer5Pdf();
	const layer5Server = createServer((req, res) => {
		if (req.url === "/scroll5") {
			res.setHeader("Content-Type", "text/html");
			res.end(`<style>div{height:800px;font-size:48px}</style><div style="background:#f00">TOPMARKER5</div><div style="background:#0f0">MIDMARKER5</div><div style="background:#00f">BOTMARKER5</div><button id="bottom5">BottomTarget5</button>`);
		} else if (req.url === "/doc5.pdf") {
			res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length });
			res.end(pdf);
		} else { res.writeHead(404); res.end(); }
	});
	const visionPng = async () => {
		const reply = await extension.tools.get("blink_vision").definition.execute("fixture", {}, AbortSignal.timeout(30_000), undefined, { hasUI: true, ui: { confirm: async () => true } });
		const image = reply.content.find(part => part.type === "image");
		assert.ok(image, `vision failed: ${reply.content[0].text}`);
		return Buffer.from(image.data, "base64");
	};
	// The PDF viewer scrolls smoothly after a wheel step, so poll screenshots until the
	// expected page's colour dominates instead of sampling mid-animation once.
	const settleOnPage = async index => {
			let counts = [0, 0, 0, 0, 0, 0];
		for (let attempt = 0; attempt < 20; attempt++) {
			counts = layer5PageColours(await visionPng());
			if (counts[index] > 10_000) break;
			await new Promise(resolve => setTimeout(resolve, 400));
		}
		return counts;
	};
	try {
		await new Promise(resolve => layer5Server.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${layer5Server.address().port}/`;
		assert.match(await command("config", "permissions balanced"), /balanced/);
		await call("blink_open", { url: `${base}scroll5` });
		const observed5 = await call("blink_observe", {});
		const bottomRef5 = observed5.snapshot.match(/\[(e\d+)\] button BottomTarget5/)?.[1];
		assert.ok(bottomRef5, "bottom button ref");
		// Invalid pixel shapes are rejected before dispatch and consume no refs.
		for (const [params, pattern] of [
			[{ action: "scroll" }, /Scroll needs a ref or nonzero pixels/],
			[{ action: "scroll", pixels: 0 }, /pixels must be a nonzero/],
			[{ action: "scroll", pixels: 5001 }, /pixels must be a nonzero/],
			[{ action: "scroll", pixels: -5001 }, /pixels must be a nonzero/],
			[{ action: "scroll", pixels: 1.5 }, /pixels must be a nonzero/],
			[{ action: "scroll", pixels: "600" }, /pixels must be a nonzero/],
			[{ action: "scroll", ref: bottomRef5, pixels: 100 }, /Pixel scroll takes no ref/],
			[{ action: "scroll", pixels: 100, value: "x" }, /does not take a value/],
			[{ action: "click", ref: bottomRef5, pixels: 100 }, /pixels is only for scroll/],
			[{ action: "wait", pixels: 100 }, /pixels is only for scroll/],
		]) {
			const rejected = await call("blink_act", params);
			assert.match(rejected.error ?? "", pattern, JSON.stringify(params));
		}
		// Signed pixel scroll without a ref moves the real viewport (screenshot colour
		// counts are the ground truth: pure red/green/blue blocks are 800px tall each).
		const settleOnPure = async index => {
			let counts = [0, 0, 0, 0, 0, 0];
			for (let attempt = 0; attempt < 10; attempt++) {
				counts = layer5PageColours(await visionPng());
				if (counts[3 + index] > 10_000) break;
				await new Promise(resolve => setTimeout(resolve, 300));
			}
			return counts;
		};
		let pure = await settleOnPure(0);
		assert.ok(pure[3] > 10_000 && pure[4] < 1_000, `top block visible at start: ${pure}`);
		assert.equal((await call("blink_act", { action: "scroll", pixels: 800 })).outcome, "performed");
		pure = await settleOnPure(1);
		assert.ok(pure[4] > 10_000 && pure[3] < 1_000, `mid block visible after scrolling down: ${pure}`);
		assert.equal((await call("blink_act", { action: "scroll", pixels: -800 })).outcome, "performed");
		pure = await settleOnPure(0);
		assert.ok(pure[3] > 10_000 && pure[4] < 1_000, `top block visible again after scrolling up: ${pure}`);
		// Batch parity: the same ref-less form runs as an ordered act step, and an invalid
		// pixels value rejects the whole batch before anything runs.
		const tabId5 = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active)?.tabId;
		assert.ok(tabId5);
		const batchScroll = await call("blink_batch", { steps: [{ op: "act", tabId: tabId5, request: { action: "scroll", pixels: 1600 } }] });
		assert.equal(batchScroll.outcome, "completed");
		assert.equal(batchScroll.steps[0].status, "ok");
		assert.equal(batchScroll.steps[0].outcome, "performed");
		pure = await settleOnPure(2);
		assert.ok(pure[5] > 10_000 && pure[4] < 1_000, `bottom block visible after batch pixel scroll: ${pure}`);
		const batchBadPixels = await call("blink_batch", { steps: [{ op: "act", tabId: tabId5, request: { action: "scroll", pixels: 0 } }] });
		assert.match(batchBadPixels.error ?? "", /pixels must be a nonzero/);
		assert.equal(batchBadPixels.steps.length, 0);
		assert.equal((await call("blink_act", { action: "scroll", pixels: -1600 })).outcome, "performed");
		pure = await settleOnPure(0);
		assert.ok(pure[3] > 10_000 && pure[4] < 1_000, `top block visible again after batch and back: ${pure}`);
		// Existing ref scroll is preserved: the bottom ref survived every pixel scroll.
		assert.equal((await call("blink_act", { action: "scroll", ref: bottomRef5 })).outcome, "performed");
		// PDF: repeated pixel steps move the visible page itself. Page-colour counts prove
		// distinct rendered pages (full-page fills), not a URL fragment or the toolbar.
		await call("blink_open", { url: `${base}doc5.pdf` });
		await new Promise(resolve => setTimeout(resolve, 1500));
		let counts = await settleOnPage(0);
		assert.ok(counts[0] > 10_000 && counts[1] < 1_000 && counts[2] < 1_000, `first PDF page visible: ${counts}`);
		assert.equal((await call("blink_act", { action: "scroll", pixels: 1500 })).outcome, "performed");
		counts = await settleOnPage(1);
		assert.ok(counts[1] > 10_000 && counts[0] < 1_000, `second PDF page visible after pixel step: ${counts}`);
		assert.equal((await call("blink_act", { action: "scroll", pixels: 1500 })).outcome, "performed");
		counts = await settleOnPage(2);
		assert.ok(counts[2] > 10_000 && counts[1] < 1_000, `third PDF page visible after pixel step: ${counts}`);
		assert.equal((await call("blink_act", { action: "scroll", pixels: -1500 })).outcome, "performed");
		counts = await settleOnPage(1);
		assert.ok(counts[1] > 10_000 && counts[2] < 1_000, `second PDF page visible again after scrolling up: ${counts}`);
	} finally {
		layer5Server.closeAllConnections?.();
		layer5Server.close();
		await command("config", "reset");
	}
});

test("Layer 6 diagnostics: login gates name the observed reason without claiming sign-in from the origin, extraction distinguishes empty from no-match and frame limits, and a PDF viewer says it has no readable controls or text", async () => {
	const pdf = visionPdf();
	const diagServer = createServer((req, res) => {
		const path = (req.url ?? "").split("?")[0];
		const html = body => { res.setHeader("Content-Type", "text/html"); res.end(body); };
		if (path === "/diag-login") html(`<main><h1>Sign in 6</h1><label>Password <input type="password"></label><button>Sign in</button></main>`);
		else if (path === "/diag-empty") html(`<main></main>`);
		else if (path === "/diag-frames") html(`<main><h1>Diag main</h1><p>MAINONLY6 text</p>` +
			`<iframe name="same6" src="/diag-frame-a"></iframe>` +
			`<iframe name="cross6" src="http://localhost:${diagServer.address().port}/diag-frame-b"></iframe></main>`);
		else if (path === "/diag-frame-a") html(`<p>FRAMEONLY6 same-origin text</p>`);
		else if (path === "/diag-frame-b") html(`<p>CROSSONLY6 cross-origin text</p>`);
		else if (path === "/diag-loop" || path === "/diag-loop-b") {
			const next = path === "/diag-loop" ? "/diag-loop-b" : "/diag-loop";
			html(`<main><p>looping</p><script>setInterval(() => { location.href = "${next}"; }, 10);</script></main>`);
		}
		else if (path === "/diag.pdf") { res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length }); res.end(pdf); }
		else { res.writeHead(404); res.end(); }
	});
	try {
		await new Promise(resolve => diagServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${diagServer.address().port}/`;
		assert.match(await command("config", "permissions balanced"), /balanced/);
		// Observed challenge: every gate names the visible form, never an unverified guess.
		const loginOpen = await call("blink_open", { url: `${base}diag-login` });
		assert.match(loginOpen.error ?? "", /Sign-in required: a sign-in or verification form is visible/);
		assert.doesNotMatch(loginOpen.error, /could not be checked|kept changing/);
		assert.match((await call("blink_observe", {})).error ?? "", /verification form is visible/);
		assert.match((await call("blink_extract", { mode: "text" })).error ?? "", /verification form is visible/);
		// Unstable page: sign-in verification never confirms access and never claims a
		// form was seen; it stops with a no-access-verified reason instead.
		const authMessages = [];
		await extension.commands.get("blink").handler(`auth ${base}diag-loop`, {
			hasUI: true,
			ui: { confirm: async () => true, notify: text => authMessages.push(text) },
		});
		const authText = authMessages.join("\n");
		assert.match(authText, /No access was verified/);
		assert.doesNotMatch(authText, /Access checked|form is still visible/);
		// Empty scope versus a query that missed existing content.
		const emptyOpen = await call("blink_open", { url: `${base}diag-empty` });
		assert.equal(emptyOpen.outcome, "navigated", emptyOpen.error);
		const emptyScope = await call("blink_extract", { mode: "text", query: "zzz6" });
		assert.equal(emptyScope.outcome, "extracted", emptyScope.error);
		assert.equal(emptyScope.data.availability, "empty", JSON.stringify(emptyScope.data));
		const framesOpen = await call("blink_open", { url: `${base}diag-frames` });
		assert.equal(framesOpen.outcome, "navigated", framesOpen.error);
		const mainMiss = await call("blink_extract", { mode: "text", query: "FRAMEONLY6" });
		assert.equal(mainMiss.outcome, "extracted", mainMiss.error);
		assert.equal(mainMiss.data.availability, "no-match", JSON.stringify(mainMiss.data));
		assert.equal(mainMiss.frames?.length, 2);
		assert.ok(mainMiss.frames.every(frame => !frame.selected), "default read never selects a frame");
		// An explicitly named cross-origin frame reads fine: accessible:false is same-origin
		// information, never a blocked claim.
		const crossRead = await call("blink_extract", { mode: "text", frame: "cross6" });
		assert.equal(crossRead.outcome, "extracted", crossRead.error);
		assert.match(crossRead.data.text, /CROSSONLY6/);
		assert.equal(crossRead.frames[1].selected, true);
		assert.equal(crossRead.frames[1].accessible, false);
		// PDF viewer: observe finds no document controls and extraction covers viewer text
		// at most; both say so and point at the rendered view. The viewer frame loads
		// asynchronously: the open's probe can legitimately report inconclusive while it
		// settles (navigation still happened), so settle first and retry only the read.
		const pdfOpen = await call("blink_open", { url: `${base}diag.pdf` });
		assert.ok(pdfOpen.outcome === "navigated" || /could not be checked/.test(pdfOpen.error ?? ""), pdfOpen.error);
		await new Promise(resolve => setTimeout(resolve, 2000));
		let pdfObserved = await call("blink_observe", {});
		for (let attempt = 0; pdfObserved.outcome !== "observed" && attempt < 3; attempt++) {
			await new Promise(resolve => setTimeout(resolve, 700));
			pdfObserved = await call("blink_observe", {});
		}
		assert.equal(pdfObserved.outcome, "observed", pdfObserved.error);
		assert.equal(pdfObserved.refs, 0, pdfObserved.snapshot);
		assert.match(pdfObserved.omitted ?? "", /PDF viewer/);
		const pdfExtracted = await call("blink_extract", { mode: "text" });
		assert.equal(pdfExtracted.outcome, "extracted", pdfExtracted.error);
		assert.match(pdfExtracted.data.omitted ?? "", /PDF viewer/);
		assert.equal(pdfExtracted.data.availability, "partial", JSON.stringify(pdfExtracted.data));
	} finally {
		diagServer.closeAllConnections?.();
		diagServer.close();
		await command("config", "reset");
	}
});

test("blink_act standalone after runs observe/extract on the same tab only after success (wait readiness included), invalid after never acts, a failed after read preserves the outcome, and batch/grouped never take after", async () => {
	let delayedHits = 0;
	let busyHits = 0;
	let observeRetryHits7 = 0;
	const cancelRetryCtl7 = new AbortController();
	let extractRetryHits7 = 0;
	const afterServer = createServer((req, res) => {
		res.setHeader("Content-Type", "text/html");
		if (req.url === "/after7") {
			res.end("<main><h1>After7</h1>" +
				'<style>@keyframes fadeAfter7{to{opacity:0;visibility:hidden}} #loading-indicator7{width:24px;height:24px;background:#123} #loading-indicator7.active{animation:fadeAfter7 1300ms linear forwards}</style>' +
				'<div id="hidden-loader7" class="spinner" role="progressbar" hidden></div>' +
				'<div id="loading-indicator7" class="spinner" role="progressbar" hidden></div>' +
				'<label>Name7 <input id="name7"></label>' +
				'<button id="go7">Go7</button><button id="slow7">Slow7</button><button id="busy7">Busy7</button><button id="loading7">Loading7</button>' +
				'<a href="/delayed7" id="delayed7">Delayed7</a>' +
				'<p id="status7">Idle7</p>' +
				'<article><h2><a href="/post?token=private7">News7</a></h2><time>June 10</time><p>Details7</p></article>' +
				'<article><h2>Update7</h2><span hidden class="date">Hidden7</span></article>' +
				"<script>" +
				"let clicks7 = 0;" +
				"document.getElementById('go7').addEventListener('click', () => { clicks7++; document.getElementById('status7').textContent = 'Clicked7:' + clicks7; });" +
				"document.getElementById('loading7').addEventListener('click', () => { document.getElementById('status7').textContent = 'IndicatorReady7'; const loader = document.getElementById('loading-indicator7'); loader.hidden = false; loader.classList.add('active'); });" +
				"document.getElementById('slow7').addEventListener('click', () => { document.getElementById('status7').textContent = 'SlowLoading7'; setTimeout(() => { document.getElementById('status7').textContent = 'SlowReady7'; }, 600); });" +
				"let busyTimer7 = 0, busyN7 = 0;" +
				"document.getElementById('busy7').addEventListener('click', () => { fetch('/busy7-beacon').catch(() => {}); if (!busyTimer7) busyTimer7 = setInterval(() => { document.getElementById('status7').textContent = 'Busy7:' + (++busyN7); }, 50); });" +
				"</script></main>");
		} else if (req.url === "/long7") {
			res.end("<main><p>Long7Start " + "x".repeat(35_000) + " Long7End</p></main>");
		} else if (req.url === "/items7") {
			res.end("<main>" + Array.from({ length: 240 }, (_, i) =>
				`<article><h2>${i % 2 ? "Evening" : "Morning"} ${i}</h2><p>${"x".repeat(100)}</p></article>`).join("") + "</main>");
		} else if (req.url === "/retry-after7") {
			res.end(`<main><button id="observe-fire7">ObserveFire7</button><button id="extract-fire7">ExtractFire7</button></main><script>
				document.getElementById('observe-fire7').addEventListener('click', event => {
					fetch('/observe-after-beacon7').catch(() => {});
					event.currentTarget.textContent = 'ObserveTriggered7';
					setTimeout(() => { const button = document.createElement('button'); button.textContent = 'RetryObserveTarget7'; document.querySelector('main').append(button); }, 150);
				});
				document.getElementById('extract-fire7').addEventListener('click', event => {
					fetch('/extract-after-beacon7').catch(() => {});
					event.currentTarget.textContent = 'ExtractTriggered7';
					setTimeout(() => { const paragraph = document.createElement('p'); paragraph.textContent = 'RetryExtractReady7'; document.querySelector('main').append(paragraph); }, 150);
				});
			</script>`);
		} else if (req.url === "/observe-after-beacon7") {
			observeRetryHits7++;
			// Start the cancellation clock from the actual click, not approval or dispatch.
			if (observeRetryHits7 === 2) setTimeout(() => cancelRetryCtl7.abort(), 100);
			res.end("ok");
		} else if (req.url === "/extract-after-beacon7") {
			extractRetryHits7++;
			res.end("ok");
		} else if (req.url === "/delayed7") {
			delayedHits++;
			res.end(`<h1>Delayed7</h1><p id="loadmark7">pending7</p><img src="/delayed7-resource" alt="" onload="document.getElementById('loadmark7').textContent='LOAD7_DONE'">`);
		} else if (req.url === "/busy7-beacon") {
			busyHits++;
			res.end("ok");
		} else if (req.url === "/delayed7-resource") {
			res.setHeader("Content-Type", "image/svg+xml");
			setTimeout(() => res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'), 2_800);
		} else { res.writeHead(404); res.end(); }
	});
	try {
		await new Promise(resolve => afterServer.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${afterServer.address().port}/`;
		assert.match(await command("config", "permissions balanced"), /balanced/);
		assert.match(extension.tools.get("blink_act").definition.description, /after:\{mode:'observe'/);
		assert.match(extension.tools.get("blink_act").definition.description, /after:\{mode:'extract',type:'text'\|'tables'\|'links'/);
		assert.match(extension.tools.get("blink_act").definition.description, /500ms DOM-quiet/);
		assert.match(extension.tools.get("blink_act").definition.description, /after reads retry once, never the action/);
		assert.match(extension.tools.get("blink_act").definition.promptGuidelines.join("\n"), /after:\{mode:'observe'/);
		assert.match(extension.tools.get("blink_batch").definition.description, /after reads are not batch steps/);
		const refFor7 = (snapshot, pattern) => { const ref = snapshot.match(pattern)?.[1]; assert.ok(ref, `missing ref for ${pattern} in ${snapshot}`); return ref; };
		const trackedAct = async params => {
			const messages = [];
			const reply = await extension.tools.get("blink_act").definition.execute("fixture", params, AbortSignal.timeout(30_000), undefined, {
				hasUI: true,
				ui: { confirm: async (_title, message) => { messages.push(message); return true; } },
			});
			return { result: JSON.parse(reply.content[0].text), messages, reply };
		};
		const opened7 = await call("blink_open", { url: `${base}after7` });
		assert.equal(opened7.outcome, "navigated", opened7.error);
		const observed7 = await call("blink_observe", {});
		assert.equal(observed7.outcome, "observed", observed7.error);
		const goRef = refFor7(observed7.snapshot, /\[(e\d+)\] button Go7/);
		const slowRef = refFor7(observed7.snapshot, /\[(e\d+)\] button Slow7/);
		const nameRef = refFor7(observed7.snapshot, /\[(e\d+)\] textbox Name7/);
		// Invalid after shapes are preflighted before approval or dispatch: no prompt,
		// no click, and the clicked ref stays live for the valid call below.
		for (const badAfter of [
			{ mode: "observe", ref: "e1" },
			{ mode: "observe", controlsOnly: true, query: "Go7" },
			{ mode: "extract", type: "items", fields: ["title", "title"] },
			{ mode: "extract", type: "text", fields: ["title"] },
			{ mode: "observe", controlsOnly: "yes" },
			{ mode: "observe", query: "x".repeat(161) },
			{ mode: "extract", type: "bogus" },
			{ mode: "extract", type: "text", maxChars: 999 },
			{ mode: "extract", type: "text", maxChars: 48001 },
			{ mode: "extract", type: "text", maxChars: 1.5 },
			{ mode: "extract" },
			{ mode: "extract", type: "text", bogus: 1 },
			{ mode: "extract", type: "text", frame: "#0" },
			{ mode: "nope" },
			"observe",
		]) {
			const failed = await trackedAct({ action: "click", ref: goRef, after: badAfter });
			assert.match(failed.result.error ?? "", /after/i, JSON.stringify(badAfter));
			assert.equal(failed.result.after, undefined, JSON.stringify(badAfter));
			assert.deepEqual(failed.messages, [], `invalid after must never reach approval: ${JSON.stringify(badAfter)}`);
		}
		const groupedBad = await trackedAct({ fields: [{ ref: nameRef, value: "Nope7" }], after: { mode: "observe" } });
		assert.match(groupedBad.result.error ?? "", /after/);
		assert.deepEqual(groupedBad.result.results, []);
		assert.deepEqual(groupedBad.messages, []);
		assert.match((await call("blink_extract", { mode: "text", query: "Idle7" })).data.text, /Idle7/, "invalid after dispatched nothing");
		// Batch act steps never take after either: the whole batch is rejected up front.
		const tabId7 = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active)?.tabId;
		assert.ok(tabId7);
		const projection = { mode: "items", fields: ["title", "date"] };
		const news = await call("blink_extract", projection);
		assert.deepEqual(news.data.items, [{ title: "News7", date: "June 10" }, { title: "Update7", date: null }]);
		const filtered = await call("blink_extract", { mode: "items", query: "private7", fields: ["url"] });
		assert.deepEqual(filtered.data.items, []);
		const page = await call("blink_batch", { compact: true, steps: [{ op: "extract", tabId: tabId7, ...projection, offset: 1 }] });
		assert.deepEqual(page.steps[0].items, news.data.items.slice(1));
		const read = await call("blink_act", { action: "wait", milliseconds: 10, after: { mode: "extract", type: "items", fields: ["body"], query: "Details7" } });
		assert.deepEqual(read.after.data.items, [{ body: "Details7" }]);
		const batchAfter = await call("blink_batch", { steps: [{ op: "act", tabId: tabId7, request: { action: "wait", milliseconds: 10, after: { mode: "observe" } } }] });
		assert.match(batchAfter.error ?? "", /Unsupported action/);
		assert.equal(batchAfter.steps.length, 0);
		// Observe after: the click lands first, then the same-tab snapshot (fresh refs) is nested.
		// The hidden progressbar on this page is not a reason to run to the 5s cap, and the
		// quiet interval itself is now 500ms.
		const clickStart7 = Date.now();
		const clicked = await trackedAct({ action: "click", ref: goRef, after: { mode: "observe" } });
		const clickElapsed7 = Date.now() - clickStart7;
		assert.ok(clickElapsed7 >= 450 && clickElapsed7 < 2_000, `hidden-loader click settled at ${clickElapsed7}ms`);
		assert.equal(clicked.result.outcome, "performed", clicked.result.error);
		assert.equal(clicked.messages.length, 1);
		assert.equal(clicked.result.after.outcome, "observed");
		assert.equal(clicked.result.after.untrustedPage, true);
		assert.match(clicked.result.after.snapshot, /Clicked7:1/);
		const goRef1 = refFor7(clicked.result.after.snapshot, /\[(e\d+)\] button Go7/);
		const slowRef1 = refFor7(clicked.result.after.snapshot, /\[(e\d+)\] button Slow7/);
		const loaderRef7 = refFor7(clicked.result.after.snapshot, /\[(e\d+)\] button Loading7/);
		const loaderStart7 = Date.now();
		assert.equal((await call("blink_act", { action: "click", ref: loaderRef7 })).outcome, "performed");
		const loaderElapsed7 = Date.now() - loaderStart7;
		assert.ok(loaderElapsed7 >= 1_000 && loaderElapsed7 < 2_500, `visible loader was waited out at ${loaderElapsed7}ms`);
		// Extract after: nested extracted data and no ref replacement (the Slow sibling
		// ref from the observe-after snapshot still acts below).
		const clickedExtract = await trackedAct({ action: "click", ref: goRef1, after: { mode: "extract", type: "text", query: "Clicked7" } });
		assert.equal(clickedExtract.result.outcome, "performed", clickedExtract.result.error);
		assert.equal(clickedExtract.result.after.outcome, "extracted");
		assert.equal(clickedExtract.result.after.untrustedPage, true);
		assert.equal(clickedExtract.result.after.data.mode, "text");
		assert.match(clickedExtract.result.after.data.text, /Clicked7:2/);
		// Wait readiness: the conditional wait polls to SlowReady7, and only then does
		// its extract after read see it.
		assert.equal((await call("blink_act", { action: "click", ref: slowRef1 })).outcome, "performed");
		const waited = await call("blink_act", { action: "wait", expectText: "SlowReady7", after: { mode: "extract", type: "text", query: "SlowReady7" } });
		assert.equal(waited.outcome, "verified", waited.error);
		assert.match(waited.after.data.text, /SlowReady7/);
		// controlsOnly and query observe-after forms keep their standalone semantics.
		const waitedControls = await call("blink_act", { action: "wait", milliseconds: 20, after: { mode: "observe", controlsOnly: true } });
		assert.equal(waitedControls.outcome, "performed", waitedControls.error);
		assert.match(waitedControls.after.snapshot, /button Go7/);
		assert.doesNotMatch(waitedControls.after.snapshot, /Clicked7:2|SlowReady7/);
		const goRef3 = refFor7(waitedControls.after.snapshot, /\[(e\d+)\] button Go7/);
		// A failing after read (valid shape, missing region) preserves the performed
		// outcome, flags the call, and the click fired exactly once: no replay.
		const failedRead = await trackedAct({ action: "click", ref: goRef3, after: { mode: "extract", type: "text", region: "Missing7" } });
		assert.equal(failedRead.result.outcome, "performed", JSON.stringify(failedRead.result));
		assert.equal(failedRead.result.error, undefined);
		assert.match(failedRead.result.after.error ?? "", /Region not found/);
		assert.equal(failedRead.reply.isError, true);
		assert.equal(failedRead.messages.length, 1);
		assert.match((await call("blink_extract", { mode: "text", query: "Clicked7:3" })).data.text, /Clicked7:3/, "click dispatched exactly once despite the after error");
		const queried = await call("blink_act", { action: "wait", milliseconds: 20, after: { mode: "observe", query: "Slow7" } });
		assert.equal(queried.outcome, "performed", queried.error);
		assert.equal(queried.after.matches, 1);
		assert.match(queried.after.snapshot, /button Slow7/);
		assert.doesNotMatch(queried.after.snapshot, /button Go7/);
		// Empty/no-match bundled after reads get one read-only retry: both delayed
		// controls and text arrive after the first immediate read, but each click fires once.
		await call("blink_open", { url: `${base}retry-after7` });
		const retryControls7 = await call("blink_observe", {});
		const retryObserveRef7 = refFor7(retryControls7.snapshot, /\[(e\d+)\] button ObserveFire7/);
		const retryObserved7 = await call("blink_act", {
			action: "click", ref: retryObserveRef7, expectText: "ObserveTriggered7",
			after: { mode: "observe", query: "RetryObserveTarget7" },
		});
		assert.equal(retryObserved7.outcome, "verified", retryObserved7.error);
		assert.equal(retryObserved7.after.matches, 1, JSON.stringify(retryObserved7.after));
		assert.match(retryObserved7.after.snapshot, /button RetryObserveTarget7/);
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(observeRetryHits7, 1, "empty observe-after retry never replays the click");
		const retryControlsAgain7 = await call("blink_observe", {});
		const retryExtractRef7 = refFor7(retryControlsAgain7.snapshot, /\[(e\d+)\] button ExtractFire7/);
		const retryExtractStart7 = Date.now();
		const retryExtracted7 = await call("blink_act", {
			action: "click", ref: retryExtractRef7, expectText: "ExtractTriggered7",
			after: { mode: "extract", type: "text" },
		});
		assert.ok(Date.now() - retryExtractStart7 >= 200, "empty extract-after took the bounded retry delay");
		assert.equal(retryExtracted7.outcome, "verified", retryExtracted7.error);
		assert.equal(retryExtracted7.after.data.availability, undefined);
		assert.match(retryExtracted7.after.data.text, /RetryExtractReady7/);
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(extractRetryHits7, 1, "empty extract-after retry never replays the click");
		// Cancelling during the bounded retry delay prevents a second read and keeps the
		// already-performed action intact; the action's single click beacon remains one.
		await call("blink_open", { url: `${base}retry-after7` });
		const cancelRetryControls7 = await call("blink_observe", {});
		const cancelRetryRef7 = refFor7(cancelRetryControls7.snapshot, /\[(e\d+)\] button ObserveFire7/);
		const cancelRetryPending7 = extension.tools.get("blink_act").definition.execute("fixture", {
			action: "click", ref: cancelRetryRef7, expectText: "ObserveTriggered7",
			after: { mode: "observe", query: "NeverMatches7" },
		}, cancelRetryCtl7.signal, undefined, { hasUI: true, ui: { confirm: async () => true } });
		const cancelRetry7 = JSON.parse((await cancelRetryPending7).content[0].text);
		assert.equal(cancelRetry7.outcome, "verified", JSON.stringify(cancelRetry7));
		assert.match(cancelRetry7.after?.error ?? "", /cancelled/i);
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(observeRetryHits7, 2, "cancelled read retry never replays the click");
		await call("blink_open", { url: `${base}items7` });
		const options = { mode: "items", fields: ["title", "body"], query: "Evening" };
		const titles = [];
		let offset = 0;
		do {
			const { data } = await call("blink_extract", { ...options, offset });
			titles.push(...data.items.map(row => row.title));
			if (data.nextOffset === undefined) break;
			assert.ok(data.nextOffset > offset && data.nextOffset < 240);
			offset = data.nextOffset;
		} while (true);
		assert.deepEqual(titles, Array.from({ length: 120 }, (_, i) => `Evening ${2 * i + 1}`));
		// Load-waited after reads: click-navigate to a page whose load-blocking
		// image holds window load for 2.8s and only then swaps in LOAD7_DONE via
		// img onload. The one adaptive wait covers the load plus the onload DOM
		// mutation (no fixed settle stacked on a 30s load wait), and both after
		// flavours must see the loaded text, never the pre-load "pending7" shell.
		await call("blink_open", { url: `${base}after7` });
		const delayedRef = refFor7((await call("blink_observe", {})).snapshot, /\[(e\d+)\] link Delayed7/);
		const delayedStart = Date.now();
		const delayedObserved = await call("blink_act", { action: "click", ref: delayedRef, after: { mode: "observe" } });
		const delayedElapsed = Date.now() - delayedStart;
		assert.equal(delayedObserved.outcome, "performed", delayedObserved.error);
		assert.match(delayedObserved.after.snapshot, /LOAD7_DONE/);
		assert.doesNotMatch(delayedObserved.after.snapshot, /pending7/);
		assert.ok(delayedElapsed >= 2_500 && delayedElapsed < 6_000, `delayed-load after elapsed ${delayedElapsed}ms (waited for the 2.8s load, bounded well under 30s)`);
		// Extract flavour of the same click navigation (re-open: the first click
		// navigated away from the link, so its ref is gone).
		await call("blink_open", { url: `${base}after7` });
		const delayedRef2 = refFor7((await call("blink_observe", {})).snapshot, /\[(e\d+)\] link Delayed7/);
		const delayedExtracted = await call("blink_act", { action: "click", ref: delayedRef2, after: { mode: "extract", type: "text", query: "LOAD7_DONE" } });
		assert.equal(delayedExtracted.outcome, "performed", delayedExtracted.error);
		assert.match(delayedExtracted.after.data.text, /LOAD7_DONE/);
		assert.equal(delayedHits, 2, "each delayed-load click navigation dispatched exactly once");
		// Cancelling during the adaptive wait before an after read keeps the
		// performed outcome with an after error, returns promptly, and never
		// replays the action. The never-quiet Busy7 page (50ms interval) holds
		// the adaptive wait open; an abort during Playwright's own click dispatch
		// would instead be an uncertain "may have run", so aim inside the wait
		// the way the beacon test above does, preserving the click outcome.
		await call("blink_open", { url: `${base}after7` });
		const busySnap7 = (await call("blink_observe", {})).snapshot;
		const busyRef7 = refFor7(busySnap7, /\[(e\d+)\] button Busy7/);
		const busyBefore = busyHits;
		const cancelCtl7 = new AbortController();
		const cancelStart7 = Date.now();
		const pending7 = extension.tools.get("blink_act").definition.execute("fixture", { action: "click", ref: busyRef7, after: { mode: "observe" } }, cancelCtl7.signal, undefined, { hasUI: true, ui: { confirm: async () => true } });
		while (busyHits === busyBefore) await new Promise(resolve => setTimeout(resolve, 5));
		// Let that dispatch return into the adaptive wait (held open by the busy
		// page) before aborting, so the abort lands inside the wait, not dispatch.
		await new Promise(resolve => setTimeout(resolve, 250));
		cancelCtl7.abort();
		const cancelled7 = JSON.parse((await pending7).content[0].text);
		assert.equal(cancelled7.outcome, "performed", JSON.stringify(cancelled7));
		assert.ok(cancelled7.after?.error, JSON.stringify(cancelled7));
		assert.ok(Date.now() - cancelStart7 < 2_500, `adaptive-wait cancellation elapsed ${Date.now() - cancelStart7}ms`);
		assert.equal(busyHits, busyBefore + 1, "busy click dispatched exactly once despite cancellation");
		// The cancelled observe-after clears the old refs as any snapshot attempt
		// does, so recovery is a fresh observe -- never a replay of the click.
		assert.match((await call("blink_observe", {})).snapshot, /button Busy7/);
		assert.equal(busyHits, busyBefore + 1, "no replay after the cancelled after read");
		// Extract maxChars: default 16000 regardless of outputLimit, explicit caps to
		// 48000, and the same cap through wait-after and compact batch extracts.
		await call("blink_open", { url: `${base}long7` });
		await command("config", "outputLimit 1000");
		const longDefault = await call("blink_extract", { mode: "text" });
		assert.equal(longDefault.outcome, "extracted", longDefault.error);
		assert.equal(longDefault.data.truncated, true);
		assert.ok(longDefault.data.text.length > 8000 && longDefault.data.text.length <= 16000, `default extract ${longDefault.data.text.length} chars`);
		assert.doesNotMatch(longDefault.data.text, /Long7End/);
		const longFull = await call("blink_extract", { mode: "text", maxChars: 48000 });
		assert.equal(longFull.outcome, "extracted", longFull.error);
		assert.equal(longFull.data.truncated, false);
		assert.match(longFull.data.text, /Long7Start x+ Long7End/);
		assert.ok(longFull.data.text.length >= 35000);
		const longSmall = await call("blink_extract", { mode: "text", maxChars: 2000 });
		assert.equal(longSmall.data.truncated, true);
		assert.ok(longSmall.data.text.length <= 2000 && longSmall.data.text.length > 1000, `explicit cap ${longSmall.data.text.length} chars`);
		assert.doesNotMatch(longSmall.data.text, /Long7End/);
		for (const badMax of [999, 48001, 1.5, "16000"]) {
			const failedMax = await call("blink_extract", { mode: "text", maxChars: badMax });
			assert.match(failedMax.error ?? "", /Invalid extract|maxChars/i, JSON.stringify(badMax));
		}
		await command("config", "outputLimit 8000");
		const longTabId = (await call("blink_tabs", { action: "list" })).tabs.find(tab => tab.active)?.tabId;
		assert.ok(longTabId);
		const delayedBeforeLong = delayedHits;
		const badBatchLong = await call("blink_batch", { steps: [
			{ op: "extract", url: `${base}delayed7`, mode: "text" },
			{ op: "extract", tabId: longTabId, mode: "text", maxChars: 48001 },
		] });
		assert.ok(badBatchLong.error);
		assert.equal(delayedHits, delayedBeforeLong, "invalid batch maxChars dispatched nothing");
		const longWaitAfter = await call("blink_act", { action: "wait", milliseconds: 10, after: { mode: "extract", type: "text", maxChars: 20000 } });
		assert.equal(longWaitAfter.outcome, "performed", longWaitAfter.error);
		assert.ok(longWaitAfter.after.data.text.length > 8000, `wait-after extract ${longWaitAfter.after.data.text.length} chars`);
		assert.equal(longWaitAfter.after.data.truncated, true);
		const longCompact = await call("blink_batch", { compact: true, steps: [{ op: "extract", tabId: longTabId, mode: "text", maxChars: 20000 }] });
		assert.equal(longCompact.outcome, "completed", longCompact.error);
		assert.equal(longCompact.steps[0].status, "ok");
		assert.ok(longCompact.steps[0].text.length > 8000, `compact batch extract ${longCompact.steps[0].text.length} chars`);
		assert.equal(longCompact.steps[0].truncated, true);
	} finally {
		afterServer.closeAllConnections?.();
		afterServer.close();
		await command("config", "reset");
	}
});
