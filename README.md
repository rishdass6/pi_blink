# pi_blink

Give [Pi](https://pi.dev/) a dedicated browser for everyday tasks. Ask it to check course deadlines, compare prices, or fill out a form for you to review. Blink uses a separate browser profile, so it won’t take over your personal tabs or inherit your sign-ins.

## Get started

You’ll need the Pi CLI, Node.js 22.19 or newer, npm and, for manual sign-in or a visible browser, a graphical desktop. Installation downloads Playwright’s Chromium. Linux also needs [Chromium’s system libraries](https://playwright.dev/docs/browsers#install-system-dependencies).

**Install from [GitHub](https://github.com/rishdass6/pi_blink):** With Git installed, run:

```sh
pi install git:github.com/rishdass6/pi_blink
```

**From a local checkout:** In the folder containing `package-lock.json`, run:

```sh
npm ci
pi install .
```

In Windows PowerShell, use `npm.cmd` if script execution is restricted. If your package manager skips install scripts, run `npm run browser:install` from the package folder. Keep a local checkout in place after installation.

Start Pi or run `/reload`, then check `pi list` in your terminal to confirm registration.

Type **`/blink`** to open the menu. On first use, choose bundled Chromium or installed Google Chrome and review the defaults. You can skip setup. The browser opens when needed; the footer shows whether it’s connected, not whether you’re signed in.

### Show or hide the browser

Blink starts **headless** (no window) by default. To see it work, run `/blink stop` if it’s running, then choose **Settings → Browser window → Headed (visible)**. You can also use `/blink config headless false` for a window or `/blink config headless true` for background operation. The selection persists across sessions.

## Try it

Paste one of these requests into Pi. For private sites, sign in first.

- **Plan your week:** “Check Brightspace for assignments due in the next seven days. List the course, deadline and link. Flag any course you couldn’t check.”
- **Compare products:** “Compare these two laptops using the product pages I linked. Show the price, RAM and return window. Don’t add anything to the cart.”
- **Prepare a form:** “Fill in the event registration form using the details I provided. Stop before submitting so I can review it.”

### Sign in privately

Run `/blink auth` for the current page or `/blink auth https://example.com` with your site’s address. Enter passwords and verification codes **in the dedicated browser, never in chat**.

- **Chromium:** Sign-in needs a visible window. If Chromium is running headless, Blink asks before closing all its tabs and reopening the sign-in page. Save work first. Leave the window open and confirm in Pi after signing in. It stays visible until `/blink stop`; the next launch uses your saved setting.
- **Google Chrome:** Fully quit the dedicated Blink Chrome window before confirming in Pi. Blink reopens the profile to check access.

Use `/blink sites` to revisit saved sites. If you switch browsers, you’ll need to sign in separately.

## Choose what Blink can do

Open **`/blink` → Settings**. Use ↑/↓ to see descriptions, Enter to edit and Esc to go back. Changes save immediately. Three independent settings default to **Balanced**:

| Setting | Strict | Balanced | Full or None |
| --- | --- | --- | --- |
| **Permissions** — when to ask | Ask before clicks, edits, fetches and screenshots sent to the model | Ask before edits and most clicks; skip routine navigation, fetch and screenshot prompts | **Full:** skip ordinary approvals, including purchases and submissions |
| **Interaction** — which targets are allowed | Block sensitive fields, rich-text editors and unidentified origins | Allow verified editors, including embedded ones; block sensitive fields | **Full:** also allow sensitive targets, including password and payment fields |
| **Redaction** — what text Pi sees | Mask more ambiguous values, even some scores or prices | Mask recognized secrets and protected field values while preserving more ordinary text | **None:** disable masking of read content |

For example, to let Pi work with supported editors but ask before each edit, keep **Interaction** on Balanced and set **Permissions** to Strict. To inspect your current choices, run `/blink status`.

**Avoid combining Full permissions with Full interaction.** That combination can allow sensitive edits without a prompt. Full interaction does not add support for every website or bypass sign-in challenges.

## What stays private?

- **Text reads:** Page content can reach the model and its provider. Redaction is best-effort, not a guarantee. With **None**, passwords, tokens, session cookies or MFA codes present in read content can be sent unmasked.
- **Screenshots:** Redaction does **not** cover images. `blink_vision` sends unredacted pixels to the model. Choose Strict permissions to require approval each time. For a local copy instead, ask for `blink_capture`, which saves a PNG or PDF after approval without sending the image to the model.
- **Local data:** Protect `~/.pi/blink/`. Profiles can contain reusable sessions. Saved sites and exported files remain on disk after logout.

## Manage your session

| Command | What it does |
| --- | --- |
| `/blink status` | Check the browser, tabs and safety settings |
| `/blink stop` | Close the dedicated browser but keep its profile |
| `/blink reset` | Cancel work and close managed tabs without erasing the profile |
| `/blink logout` | After confirmation, erase the selected browser’s profile for **all sites** |

If Blink loses its connection, run `/blink start`. If an action’s result is uncertain, ask Pi to check the page **before trying again** so you don’t submit twice.

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Technical reference](docs/reference.md) · [Source map](docs/pi_blink_browser/folder_desc.md) · [MIT license](LICENSE)
