# pi-gpt-6.3-astra-support

**Author: Eric Yu**<br>
**Date: 2026-12-14**

[简体中文](./README.zh-CN.md)

An opt-in persistent reasoning switch for Pi, designed for GPT-6.3 Astra. It uses the OpenAI Responses API request format, not a prompt or a new `/thinking` level.

**Requires a model that supports persistent reasoning and either the official OpenAI Responses API or an endpoint (EP) that implements the same persistent reasoning format.** An “OpenAI-compatible” label alone is not enough. Chat Completions alone will not work.

## What the endpoint must support

Use Pi's `openai-responses` adapter or one that produces the same stateless streaming requests. The endpoint must accept `POST /v1/responses` with the following fields, support the hosted `clock` tool, and return the timing items in the response stream. This is a request fragment, not a Pi configuration file:

```json
{
  "stream": true,
  "store": false,
  "include": ["reasoning.encrypted_content"],
  "reasoning": { "experimental": { "persistent": { "deadline": "24h" } } },
  "tools": [{ "type": "clock" }]
}
```

The extension does not read `models.json`, probe the endpoint, or check model names against an allowlist. There is no per-model plugin flag. A model alias works if the endpoint routes it to a capable model and preserves the request and response fields.

## Installation

Extract the ZIP or TGZ from GitHub Releases to a permanent location. In the directory containing `package.json`, run:

```sh
pi install "$PWD"
```

Pi loads the extension from that directory, so keep it in place. No build or `npm install` is required. To uninstall, run `pi remove "$PWD"` from the same directory.

## Usage

Start Pi with a configured provider and model:

```sh
pi --model openai/gpt-6.3-astra
```

Replace `openai/gpt-6.3-astra` with your provider and model ID if needed. Run `/persistent on` before sending the task, or append `--persistent` to the startup command.

- `/persistent on` requests persistent reasoning starting with the next request. It may increase latency and cost.
- `/persistent status` shows the local switch and the server's UTC deadline, if received.
- `/persistent off` restores normal Pi behavior. Your `/thinking` selection is unchanged.
- `/persistent` toggles the switch. Wait for the current task to finish or press Esc before switching.

Persistent reasoning defaults to off and resets when you change model, provider, session or branch, or reload Pi. The extension stays installed.

## How to tell if it worked

- **Pending (`24h 待确认`):** the local switch is on. A UTC timestamp in the footer comes from a server `reasoning_deadline` item, not a local timer.
- **API error:** if the endpoint rejects the model, tool or parameter, Pi displays the upstream error. The extension does not replace it with a compatibility error or retry at a fixed effort.
- **Unconfirmed (`未确认`):** the first response completed without a deadline. An endpoint can silently drop the fields even with HTTP 200. Warnings go to stderr in non-interactive mode.
- **Different request format:** the extension leaves the request unchanged, warns and switches off. It does not convert Chat Completions into Responses. A normal request may still be sent.

## Tool calls and limits

The extension preserves Pi's tools and removes conflicting fixed `reasoning.effort` settings, including Pi's effort updates in `input`, and incompatible `truncation`. On tool continuations it restores `reasoning_deadline`, `current_time_reminder`, `clock_call` and `clock_call_output` in order alongside encrypted reasoning, message phases and tool calls. The server runs the clock. Returning a tool result does not request a deadline renewal.

`24h` is a time window, not a minimum runtime. The extension does not start a background worker, override network timeouts or renew an expired deadline. It switches off on `response.incomplete` with `reasoning_deadline_exceeded`. Replay state is in memory only. Reloading Pi, restoring a session or removing history during compaction can lose the original deadline. Stored-response chains, Conversations and background polling are outside the scope of this extension.

## Contributing

Fork the repository, make your changes on a branch and open a pull request against `main`. Please run `npm run check` and describe what you changed and how you tested it. The maintainer reviews contributions before merging.

## Development

Test baseline: Node.js 22.19+ and Pi 1.10.0. The extension has no extra runtime dependencies. Run the following from a source checkout, not the install archive:

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run --ignore-scripts
```

The tests run the real Pi CLI against a temporary local server with isolated fixtures. They do not need real credentials or a live endpoint. Before relying on a particular endpoint, verify deadline continuity, new user turns, cancellation, latency and cost on that endpoint with authorization. Never commit credentials, endpoint addresses or personal configuration, including in tests.

## License

[MIT License](./LICENSE) · Copyright (c) 2026 Eric Yu.
