# auth/ — sign-in detection and handback

Parent map: [`../folder_desc.md`](../folder_desc.md). Caller: [`../browser/browser.ts`](../../../pi_blink_browser/browser/browser.ts). No subfolders.

## Direct files

- [`auth.ts`](../../../pi_blink_browser/auth/auth.ts) — The only code file here. Responsible APIs: `safeOrigin` and `safePageOrigin` return origin-only site strings; `loginScreen(page, signal?)` checks across open shadow roots and frames for a likely login screen and reports the observed outcome — `"challenge"` (a form or verification prompt was seen), `"none"`, or `"inconclusive"` (inspection failure, abort or closed page; the signal abandons waiting on the probe in [`../browser/abortable.ts`](../../../pi_blink_browser/browser/abortable.ts)) — and `hasLoginChallenge` is its fail-closed boolean form (anything but `"none"` blocks). The probe's sibling constants `LOGIN_CHALLENGE`/`LOGIN_UNVERIFIED`/`LOGIN_UNSTABLE`/`LOGIN_UNAUTHENTICATED` are the short safe stop reasons the browser gates return, so a blocked request never claims more than was observed; `waitForHandback(page, handback, signal)` waits for explicit user confirmation, cancellation or tab close; `verifyAuthPage(page, expectedOrigin, signal)` returns `access-confirmed` or a sanitized error naming the observed stop: a form still visible, a page not usable, the wrong site, a page that redirected or kept changing during the check, or a page that could not be checked.
- [`folder_desc.md`](folder_desc.md) — This guide.

## Inputs, sequence and output

Inputs are a Playwright `Page`, an expected origin, an `AbortSignal` and the handback callback supplied through [`../browser/browser.ts`](../../../pi_blink_browser/browser/browser.ts) from [`../tools/commands.ts`](../../../pi_blink_browser/tools/commands.ts). Detection inspects hints in all frames — field types and attributes, OTP/MFA/CAPTCHA clues, large captcha frames and sign-in forms — never typed values. Verification rechecks origin, page usability and absence of a challenge after handback.

## Invariants and where to change

Inspection failure is inconclusive, not a seen challenge, but automation still fails closed on it — the browser likewise refuses snapshot, action and extract work on a challenged or unchecked page, and names which of the two stopped it (an inconclusive check that raced a navigation is reported as unstable instead). `access-confirmed` means only explicit handback plus expected origin plus a usable page with no detected challenge; it never proves durable account access. Change detection heuristics or handback racing here; change when sign-in starts, pauses tools or verified access is used in [`../browser/browser.ts`](../../../pi_blink_browser/browser/browser.ts).
