# pi_blink

pi_blink is a Pi extension for fast, reliable, model-driven browser automation. The model decides how to complete a task, even on unfamiliar websites. Users shouldn't need to configure a workflow for each site.

## Problems we're solving

- Simple tasks take minutes when the model has to decide every click, wait, and retry.
- Large page snapshots and repeated reads waste tokens and bury relevant details.
- Slow-loading pages, embedded documents, and conflicting results across sites can lead to incomplete or incorrect answers.

## What sets pi_blink apart

Giving a model more browser controls or handing the task to a worker can still leave that model managing every interaction. pi_blink aims to keep the model in charge of decisions while reducing how often it needs to intervene. The test is whether a smaller model can finish the same unfamiliar task as a frontier model with comparable speed and accuracy, without a site-specific script.

## Goals

- Complete simple tasks, like playing a requested song on YouTube, in under 10 seconds end to end. Aim for 5 seconds.
- Handle complex tasks accurately, like comparing grades across courses, syllabi, and grading platforms while distinguishing pending work from earned zeros.
- Reduce browser-related token use and model round trips without losing information needed to verify the result.
- Narrow the speed and reliability gap between small and frontier models on the same tasks.
- Measure progress against existing browser tools using task success, elapsed time, token use, and model round trips.

## Proposed architecture

The model decides **what to do next**. pi_blink handles **how to execute it efficiently**. The model can submit a batch of structured actions and specify what information it needs back. The extension runs independent reads concurrently, respects dependencies, and returns compact results with sources and any unresolved failures. When a decision requires interpreting new information, control returns to the model.

### Start small (MVP)

```text
pi_blink/
├── pi_blink_browser/
│   ├── index.ts       # Register Pi tools and validate requests
│   ├── browser.ts     # Launch a persistent profile, handle manual login, and control tabs
│   ├── observe.ts     # Return compact page content and actionable references
│   ├── execute.ts     # Run batches, wait for results, and verify outcomes
│   └── types.ts       # Shared action and result types
├── benchmarks/        # Repeatable tasks and success criteria
├── package.json
├── tsconfig.json
├── PROJECT_GOALS_AND_DESC.md
└── README.md
```

### Build order and MVP checklist

Start with one working loop, not the entire directory tree. Each milestone should leave the extension usable.

1. **Connect and interact.** Register the tools, launch or reuse a visible Chromium session, navigate, return a compact observation with element references like `[e12]`, perform an action, and verify the expected page change. Start timing operations immediately. First smoke test: on a local test page, find a button by reference, click it, and verify the resulting text without a screenshot or fixed sleep.
2. **Manage the session.** Support manual sign-in, reconnect after disconnects, and shut down cleanly. List, open, switch, and close managed tabs without taking over unrelated user tabs. Invalidate stale element references after navigation rather than clicking a different element.
3. **Cover common interactions.** Support clicking, typing, scrolling, selecting, hovering, and keyboard shortcuts. Use automatic waits for actionable elements and expected page changes. Inspect iframes and open shadow roots; offer screenshots when text is insufficient. Report inaccessible content explicitly.
4. **Make batches reliable.** Run independent reads concurrently with bounded parallelism. Preserve dependent action order, support cancellation and timeouts, and return partial results with structured errors: failed step, cause, retry safety, and suggested next action. Retry only safe operations.
5. **Add diagnostics and controls.** Expose settings, execution statistics, and session reset through the commands below. Consider page JavaScript only as an opt-in escape hatch once permission controls are in place.

**Safety from the first interactive build:** Treat page content as data, not instructions. Ask before sensitive or irreversible actions such as sending messages, submitting purchases, or deleting data. A batch must stop at a confirmation boundary. Keep arbitrary JavaScript disabled by default; never let it bypass approval or run during manual sign-in.

### Longer-term layout

Split the MVP files only as responsibilities grow. These are modules in one extension, not separate services or a checklist of files to create immediately.

```text
pi_blink/
├── pi_blink_browser/
│   ├── index.ts                # Pi entry point
│   ├── tools/                  # Model-facing requests and responses
│   │   ├── navigate.ts
│   │   ├── observe.ts
│   │   ├── execute.ts
│   │   └── extract.ts
│   ├── browser/                # Browser connection, tabs, and interactions
│   │   ├── connection.ts      # Launch or reuse the persistent browser
│   │   ├── profiles.ts        # Resolve and isolate local profile directories
│   │   ├── tabs.ts
│   │   └── actions.ts
│   ├── auth/                   # Hand control to the user when sign-in is needed
│   │   ├── login.ts           # Pause automation, wait for sign-in, and resume
│   │   └── detection.ts       # Recognize login prompts and expired sessions
│   ├── execution/              # Coordinate actions and their dependencies
│   │   ├── executor.ts
│   │   └── scheduler.ts
│   ├── observation/            # Turn pages and documents into usable evidence
│   │   ├── snapshot.ts
│   │   ├── extract.ts
│   │   ├── compress.ts
│   │   └── documents.ts
│   ├── state/                  # Track tabs and reuse still-valid observations
│   │   ├── session.ts         # Track the active browser, not credentials
│   │   └── cache.ts
│   ├── recovery/               # Verify outcomes and retry safe operations
│   │   ├── retry.ts
│   │   └── verify.ts
│   └── types.ts
├── tests/
├── benchmarks/
├── docs/
├── package.json
├── tsconfig.json
├── PROJECT_GOALS_AND_DESC.md
├── README.md
└── LICENSE
```

## Authentication and local storage (proposed)

Use Playwright's [launchPersistentContext](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context) with a dedicated Chromium profile. Start with one profile at `~/.pi/blink/profiles/default/`, outside the repository and separate from everyday Chrome. Chromium manages cookies, local storage, and IndexedDB. Reuse the profile across Pi restarts while the site's session remains valid. No separate account service or password database is needed.

### Planned user commands

- `/blink start` — Start or reuse the managed browser. Normal tool use can start it automatically.
- `/blink stop` — Close the managed browser cleanly, preserving the profile.
- `/blink reset` — Cancel pending work and clear managed tabs, cached observations, and element references without deleting saved authentication.
- `/blink config` — View or change non-secret settings such as timeouts and concurrency limits.
- `/blink metrics` — Show the latest task's timing, usage, retries, and verification result.
- `/blink auth <url>` — Open a visible browser for manual sign-in, including MFA or CAPTCHA. Pause agent actions, page observation, screenshots, and recording during sign-in. After the user hands control back, verify access before resuming.
- `/blink status` — Show the active profile and browser connection state, not credentials or a blanket claim that all sites are signed in.
- `/blink logout` — Explain which profile and sites will be affected, then ask for confirmation before clearing local authentication data. This does not revoke sessions on other devices.

If a site requests sign-in mid-task, pause and use the same manual handoff. Recheck the page afterward and continue unfinished reads rather than restarting the task.

Treat the [browser profile as sensitive](https://playwright.dev/docs/auth). Restrict access to the local user, disable password saving, and keep credentials, cookies, tokens, and authentication headers out of model inputs, tool results, logs, and Git. Keep any non-secret preferences in `~/.pi/blink/config.json`.

## Example: estimate a semester GPA

The user signs into Brightspace and Gradescope through `/blink auth` if needed. Start the timed benchmark with both sessions active and report manual login time separately. This is a benchmark, not a workflow to hardcode.

1. **Plan — `index.ts` and `tools/`:** The model asks to open both dashboards and identify current courses.
2. **Navigate — `execution/scheduler.ts` and `browser/`:** Open independent pages concurrently, with a limit on active tabs. Keep actions that depend on the same page state in order.
3. **Observe — `observation/snapshot.ts` and `compress.ts`:** Return course names, links, and usable references rather than two full page snapshots. The model chooses which courses and materials to inspect.
4. **Collect — `execution/executor.ts` and `observation/`:** Follow discovered links in batches. Extract grade tables and accessible syllabus text, preserving weights, dropped items, submission status, and source URLs.
5. **Recover — `state/` and `recovery/`:** Reuse valid results, retry transient read failures, and report blocked documents. Never blindly repeat an action that could submit or change data. The model decides whether to seek another source.
6. **Analyze — `tools/` returns evidence to the model:** The model compares scores across sites, flags unresolved conflicts, and estimates GPA under explicit assumptions. GPA formulas and site-specific navigation do not belong in the browser engine.

## Deliberately out of scope for the MVP

Defer additional browsers, cloud execution, multiple profiles, video recording, network interception or modification, MCP support, autonomous subagents, advanced caching, and predictive prefetching. Keep site-specific integrations out of the core engine.

## How to evaluate it

Compare the same tasks on small and frontier models against existing extensions. Count a run as successful only if it meets the user's goal: a playing video element alone doesn't establish audible output, and a GPA estimate must distinguish missing grades from earned zeros.

For the GPA example, explore a target of **30–60 seconds and 3–6 browser-related model round trips**. These are hypotheses, not measured results. Record end-to-end time, model inference time, browser time, tokens, and tool calls separately. One model turn can issue multiple tool calls.

Instrument the first working loop. For each task, report wall-clock duration, browser execution time, tool calls, retries, and outcome (verified, failed, or unverified). Include model round trips, inference time, and input/output token counts when Pi or the provider exposes them. Mark unavailable metrics as unknown, not zero. Do not add overlapping operation durations or label all non-browser time as inference. Keep raw page content and secrets out of diagnostics.
