# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-16

### Added

- Language model chat provider (`magnitude`) for VS Code Chat and GitHub Copilot Chat.
- Model discovery from a running Magnitude server, including context windows, output limits, vision, tool calling and reasoning metadata.
- Provider-group configuration in Manage Models (`url`, `apiKey` secret, `headers`, `models` allowlist).
- Streaming chat responses with text, reasoning, tool calls and usage reporting.
- Per-model reasoning effort picker (`Effort Level`) plus `magnitude.reasoningEffortOverrides` fallback.
- Image input and tool-result image forwarding.
- Multi-turn tool calls and tool results.
- Token counting through Magnitude's Anthropic-compatible `count_tokens` endpoint with caching, calibrated fallback estimation and a circuit breaker.
- Resilient HTTP transport with configurable response timeout, cancellation and background discovery retry.
- Commands: **Magnitude: Refresh Models**, **Magnitude: Show Server Status**, **Magnitude: Show Log**.
- Unit test suite covering parser, conversion, model metadata, config, streaming, token estimation, HTTP client and provider behavior.
- Marketplace-ready packaging metadata, extension icon and license.

[0.1.0]: https://github.com/saurabhiam/magnitude-vscode/releases/tag/v0.1.0

[0.1.0]: https://github.com/saurabhiam/magnitude-vscode/releases/tag/v0.1.0
