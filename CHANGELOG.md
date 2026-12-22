# Changelog

## Unreleased

- Downloads Chromium during npm installation so Git-based Pi installs need no separate browser command when install scripts are enabled.
- Adds clean-install and browser test jobs for Windows, macOS and Ubuntu.

- Gives Pi a dedicated browser (headless by default, optionally visible) for assisted web tasks, with a separate profile, browser skill and session commands.
- Supports bounded page observation and extraction, same-origin structured fetches and batched work, with approval controls and best-effort text redaction.
- Documents local browser captures and model-visible screenshots, including their privacy limits.

See the [README](README.md) and [technical reference](docs/reference.md) for current setup and behavior.
