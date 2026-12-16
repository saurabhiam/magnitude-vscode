<p align="center">
  <img src="media/icon.png" alt="Magnitude Provider for GitHub Copilot" width="128" height="128">
</p>

<h1 align="center">Magnitude Provider for GitHub Copilot</h1>

Use models served by your local [Magnitude](https://magnitude.dev) instance directly inside VS Code Chat and GitHub Copilot Chat.

This extension registers **Magnitude** as a language model chat provider (`magnitude`). Models appear in the chat model picker alongside your other Copilot models, with streaming text and reasoning, tool calling, image input, usage reporting and token counting.

## Features

- **Model discovery** — lists every model Magnitude advertises at `GET /inference/v1/models`, including names, context window, maximum output tokens, tool calling, image input and reasoning metadata.
- **Copilot Chat / BYOK integration** — appears as the **Magnitude** provider in **Manage Models** and in the model picker.
- **Streaming responses** — streams text, reasoning and tool calls from Magnitude's OpenAI-compatible `/inference/v1/chat/completions` endpoint.
- **Reasoning effort picker** — models that advertise reasoning efforts get an **Effort Level** picker in the model picker, sent to Magnitude as `reasoning_effort`.
- **Reasoning output** — displayed as thinking parts on VS Code builds that expose `LanguageModelThinkingPart`, including the proper completion marker before text or tool output. On builds without it, reasoning is hidden with a single log warning.
- **Tool calling** — sends VS Code tool definitions, supports required tool mode (`tool_choice: "required"`), and reassembles streamed tool-call arguments by index.
- **Image input** — forwards image attachments as OpenAI-style `image_url` data URLs. Images returned by tools are forwarded to the model in a synthetic user message.
- **Multi-turn tool use** — sends assistant tool calls followed by `role: "tool"` result messages.
- **Usage reporting** — emits the usage data part with prompt, completion, total and cached tokens, and logs a summary to the **Magnitude** output channel.
- **Accurate token counting** — uses Magnitude's Anthropic-compatible `POST /inference/anthropic/v1/messages/count_tokens` endpoint with caching, a calibrated fallback estimator and a short circuit breaker.
- **Long model loads** — a custom HTTP transport avoids Node's default headers timeout because the first load of a model can take minutes. Cancelling chat stops the request immediately.
- **Automatic recovery** — if Magnitude is not running yet, the provider returns cached or empty models and retries discovery in the background, refreshing the model picker when Magnitude becomes available.
- **Secret-safe logging** — API keys and custom header values are never written to logs.

## Requirements

- VS Code **1.106.0 or newer**. The extension targets the stable Language Model Chat Provider API and feature-detects newer optional fields such as `LanguageModelThinkingPart`, `maxContextWindowTokens`, `configurationSchema`, `isBYOK` and `isUserSelectable`.
- A running Magnitude installation. The default endpoint is `http://127.0.0.1:10100`.
- Tested against Magnitude **0.3.28**.

## Installation

### From the Marketplace

Search for **Magnitude Provider for GitHub Copilot** in the Extensions view, or run:

```bash
code --install-extension magnitude-vscode.magnitude-vscode-provider
```

### From a VSIX

```bash
npm install
npm run package
code --install-extension ./magnitude-vscode-provider-0.1.0.vsix
```

## Setup

1. Start Magnitude locally, or make sure it is reachable on your network.
2. Open **Manage Models** in Copilot Chat and select **Magnitude**.
3. Add a provider group:
   - **Magnitude URL** — defaults to `http://127.0.0.1:10100`. URLs copied from Magnitude, such as `http://127.0.0.1:10100/inference/v1`, the Anthropic base URL or `/health`, are normalized to the service root.
   - **API Key** — optional secret, required only when Magnitude runs on another device with network access enabled. Stored in VS Code secret storage. The `MAGNITUDE_API_KEY` environment variable is used as a fallback.
   - **Headers** — optional additional HTTP headers for discovery and chat requests.
   - **Models** — optional allowlist of model IDs or display names. Leave empty to expose every model Magnitude returns.
4. Select a Magnitude model in the chat model picker and start chatting.

Provider-group configuration in **Manage Models** takes precedence over the `magnitude.*` settings below.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `magnitude.endpoint` | `http://127.0.0.1:10100` | Base URL of the Magnitude service. |
| `magnitude.headers` | `{}` | Extra HTTP headers sent to Magnitude. |
| `magnitude.inferenceTimeoutMinutes` | `10` | How long to wait for Magnitude to start responding to a chat request (1–60). Cancelling chat stops the request immediately. |
| `magnitude.reasoningEffortOverrides` | `{}` | Fallback reasoning effort per model ID or display name (`"high"`, `"none"`, …). Prefer the picker in the model picker; unsupported values are ignored. |

## Commands

All commands are in the **Magnitude** category:

- **Magnitude: Refresh Models** — clears cached discovery state and asks VS Code to re-list models from Magnitude.
- **Magnitude: Show Server Status** — queries `/health` and `/inference/v1/models`, writes a diagnostic snapshot to the **Magnitude** output channel and shows a notification.
- **Magnitude: Show Log** — opens the **Magnitude** output channel.

## Usage tips

- The model picker's **Effort Level** reflects Magnitude's `supported_efforts` and `default_effort`. Choosing an effort sends `reasoning_effort` on the next request.
- The first request to a model may take a while while Magnitude loads it. Later requests are fast. Raise `magnitude.inferenceTimeoutMinutes` if you load large models from slow storage.
- If the **Magnitude** provider is empty after starting VS Code before Magnitude, start Magnitude and either wait a few seconds for the automatic retry or run **Magnitude: Refresh Models**.
- To restrict a provider group to a subset of models, set **Models** to exact model IDs or display names, for example `["gemma4:26b", "qwen3.8:latest"]`.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No models under **Magnitude** | Confirm Magnitude is running and `magnitude.endpoint` (or the provider URL) is reachable. Run **Magnitude: Show Server Status**. |
| `Cannot reach Magnitude` | Check the URL and port, and make sure network access is enabled if Magnitude is on another machine. |
| Request times out | The model may still be loading. Raise `magnitude.inferenceTimeoutMinutes` or warm the model in Magnitude first. |
| HTTP 401/403 | Set the provider **API Key** in **Manage Models** or export `MAGNITUDE_API_KEY`. |
| Reasoning not shown | Your VS Code build may not expose `LanguageModelThinkingPart`. The answer still streams normally; check the **Magnitude** log for a one-time notice. |

Use **Magnitude: Show Log** for request timings, model discovery and errors. API keys and header values are redacted by design.

## How it works

### Model metadata and configuration

`provideLanguageModelChatInformation` receives the provider group's configuration (`url`, `apiKey`, `headers`, `models`), resolves it against settings and environment, calls `GET /inference/v1/models`, and returns model information with host-supported fields:

- `maxContextWindowTokens` from the model's context window
- `detail` from the model source (`Magnitude`, `Ollama`, `Hugging Face`)
- `isBYOK: true` and `isUserSelectable: true`
- a `configurationSchema` with an `reasoningEffort` enum picker when the model advertises reasoning efforts
- embedded provider context so chat and token-count calls keep the group configuration and model metadata

Per-model picker values arrive in `provideLanguageModelChatResponse` as `options.modelConfiguration` (with `options.modelOptions` as a fallback). Reasoning effort precedence:

1. An explicit picker value that differs from the schema default.
2. `magnitude.reasoningEffortOverrides` or the schema default.
3. Omitted, so Magnitude uses its own default.

### Chat requests

Requests go to `POST /inference/v1/chat/completions` with `stream: true`, `stream_options: { include_usage: true }`, and `Accept: text/event-stream`.

- **Messages** — user/assistant/system text, assistant tool calls, tool results (`role: "tool"`), tool-result images (forwarded in a synthetic user message), user image parts (data URLs) and textual data parts. Thinking parts and internal data parts (such as `usage`) are not sent back to the model.
- **Tools** — converted to function definitions. Missing or non-object parameter schemas become `{ "type": "object", "properties": {} }`. `tool_choice` is `"required"` in required tool mode when tools are present, otherwise `"auto"`, and is omitted when there are no tools.
- **Sampling** — `temperature`, `top_p` and `max_tokens` are not sent; Magnitude applies the model's own defaults.
- **SSE parsing** — handles LF, CRLF and CR line endings, multi-line `data:` fields, comments, split chunks, `[DONE]`, mid-stream error payloads and non-SSE JSON completions as a fallback.
- **Errors** — connection failures and timeouts become actionable messages; HTTP 401/403 maps to `LanguageModelError.NoPermissions`, HTTP 404 to `LanguageModelError.NotFound`, and cancellation to `CancellationError`.

### Token counting

`provideTokenCount` flattens the message text and calls `POST /inference/anthropic/v1/messages/count_tokens` (`anthropic-version: 2023-06-01`), then adds 1,000 tokens per image. Successful counts are cached by model, text and image count. On failure the estimator falls back to a calibrated chars-per-token ratio (starting at 4 chars/token) and pauses remote counting for 10 seconds. Chat usage with no tools also feeds observations back into calibration.

## Privacy and security

- The extension talks only to the Magnitude endpoint you configure. It has no telemetry and does not call any other service.
- API keys are stored through VS Code secret storage when configured in **Manage Models** and are never written to the output channel.
- Custom header values are stored in VS Code settings, so avoid putting secrets in `magnitude.headers` or the provider **Headers** field; use the API Key field instead.
- URLs must use `http` or `https`.

## Limitations

- Requires a reachable Magnitude server; the extension does not bundle or start Magnitude.
- Only chat/text models with streaming completions are supported (no embeddings, FIM or autocomplete).
- Reasoning content is not sent back to the model on subsequent turns, and reasoning is hidden on VS Code builds without `LanguageModelThinkingPart`.
- Token counting counts message text through the Anthropic-compatible endpoint and uses a fixed per-image estimate; tool schemas and system framing are not included in per-message counts.
- Magnitude may serve an unknown model ID with an already loaded model instead of returning an error; the extension sends model IDs verbatim as returned by `/inference/v1/models`.

## Development

```bash
npm install
npm run compile   # tsc -p ./
npm test          # node --test out/test/*.test.js
npm run package   # build a VSIX with vsce
npm run watch     # incremental compile
```

Unit tests cover the SSE parser, message/tool conversion, model metadata and reasoning resolution, config precedence, stream processing, token estimator, HTTP client against a local server, and the provider with a fake VS Code API.

To run the extension in an Extension Development Host, open the folder in VS Code and press `F5` (see `.vscode/launch.json`).


## License

MIT
