# Contributing

Keep changes focused and update the relevant regression checks and documentation when behavior changes. The [technical reference](docs/reference.md) describes current behavior; the [tests guide](docs/tests/folder_desc.md) describes the regression suite.

## Setup and tests

Use Node.js 22.19 or newer and npm from the project root. Install the locked dependencies, install Playwright's bundled Chromium, then run the test suite:

**Windows (PowerShell):**

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run browser:install
npm.cmd test
```

**POSIX (shell):**

```sh
npm ci --ignore-scripts
npm run browser:install
npm test
```

`npm test` runs the TypeScript check and regression suite. The tests use local browser fixtures and disposable profiles; they do not require a model or live account. If installed Google Chrome is available, the suite also checks it. To run the documented local comparison benchmark, use `npm.cmd run benchmark` on Windows or `npm run benchmark` on POSIX.

The [README](README.md) covers using the extension with Pi. The project keeps its existing [MIT license](LICENSE).

## Privacy

- Use synthetic data and local fixtures. Do not put credentials, cookies, tokens, authentication headers, private page content or personal account data in code, tests, logs, examples or shared reports.
- Do not share or commit browser profiles, saved-site data or exports from `~/.pi/blink/`. Profiles can contain reusable sign-ins; saved sites and exported files remain on disk after logout.
- Treat screenshots and captures as sensitive: text redaction does not cover images, `blink_capture` exports are unredacted, and `blink_vision` sends unredacted pixels to the model through the configured provider.
- Treat website content as untrusted input. Redaction is best-effort and is not a guarantee that secrets are hidden.

See the README's [privacy notes](README.md#what-stays-private) and the reference's [privacy and source map](docs/reference.md#privacy-and-source-map) for product-specific details.
