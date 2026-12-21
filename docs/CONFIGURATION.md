# Configuration reference

The full reference for the `llm-localforge` settings section. Every
field is optional; defaults are shown. Place this section in
`~/.dsh/settings.yaml` (or in your profile's `cordis.patch.yml` under
`- id: llm-localforge` / `config:`), or write it through the
**Settings → Models** page in the web UI.

## Minimal example

```yaml
llm-localforge:
  defaultConnection:
    baseURL: http://localhost:1234/v1
```

That's enough to talk to LM Studio's default OpenAI-compatible endpoint
with no auth, no model overrides, default timeouts.

## Full example

```yaml
llm-localforge:
  defaultConnection:
    baseURL: http://localhost:1234/v1
    apiKeyEnv: LMSTUDIO_API_KEY
    requestTimeoutMs: 120000
    streamIdleTimeoutMs: 300000
    discoveryTimeoutMs: 10000
    listingCacheMs: 30000
    maxConcurrentPerModel: 1
    retryPolicy:
      maxAttempts: 3
      initialDelayMs: 500
      backoffMultiplier: 2
      maxDelayMs: 5000
      jitterMs: 200
  anthropicConnection:
    baseURL: http://localhost:1234
  tokenizer:
    encoding: cl100k_base
  defaultContextWindow: 32768
  defaultMaxTokens: 16384
  models:
    - id: qwen/qwen3-8b
      name: Qwen3 8B
      contextWindow: 32768
      maxTokens: 8192
      vision: false
      preset: code
      reasoningBudget: 4096
      fallback:
        - qwen/qwen3-4b
        - llama-3.1-8b
    - id: qwen/qwen3-vl-4b
      name: Qwen3 VL 4B
      contextWindow: 16384
      maxTokens: 4096
      vision: true
      preset: chat
  metrics:
    enabled: true
    prefix: dsh_localforge
  healthCheck:
    enabled: false
    intervalMs: 15000
```

## Field reference

### `defaultConnection` and `anthropicConnection`

Both objects share the same shape. The OpenAI route uses
`defaultConnection`; the Anthropic route uses `anthropicConnection`.

| Field | Type | Default (OpenAI) | Default (Anthropic) | Notes |
|-------|------|------------------|---------------------|-------|
| `baseURL` | string | `http://localhost:1234/v1` | `http://localhost:1234` | OpenAI appends `/chat/completions` and `/models`; Anthropic appends `/v1/messages`. |
| `apiKeyEnv` | string | (none) | (none) | Name of an env var that holds the API key. Omit for a keyless local server. |
| `requestTimeoutMs` | int | 120000 | 120000 | Maximum time for one request (autoload + chat). |
| `streamIdleTimeoutMs` | int | 300000 | 300000 | Maximum time between stream chunks before `TIMEOUT`. |
| `discoveryTimeoutMs` | int | 10000 | 10000 | Maximum time for one `GET /v1/models` (or native) probe. |
| `listingCacheMs` | int | 30000 | 30000 | TTL for the listing cache. `0` disables caching. |
| `maxConcurrentPerModel` | int | 1 | 1 | Per-model concurrency. Bump only after observing. |
| `retryPolicy` | object | (upstream defaults) | (upstream defaults) | Standard `dsh` retry policy. |

### `tokenizer`

### `defaultContextWindow` and `defaultMaxTokens`

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `encoding` | enum | (heuristic) | One of `o200k_base`, `cl100k_base`, `p50k_base`, `p50k_edit`, `r50k_base`. The default is picked from the model id: GPT-4o / o-series → `o200k_base`; everything else → `cl100k_base`. |

The encoding is bound once per adapter instance via
[`gpt-tokenizer`](https://github.com/mishushakov/gpt-tokenizer) (MIT,
pure JS, no native bindings). It powers the pre-flight context-overflow
guard and the Prometheus token counter.

| `defaultContextWindow` | int | `32768` | Default context capacity when no override or server listing supplies one. |
| `defaultMaxTokens` | int | `16384` | Default per-request output cap when no override, server listing, or request option supplies one. |

### `models[]`

Optional list of model-specific overrides. The `id` field must match
exactly what LM Studio reports (typically `owner/name`, e.g.
`qwen/qwen3-8b`).

| Field | Type | Notes |
|-------|------|-------|
| `id` | string | **Required.** The wire model id. |
| `name` | string | Display name in the model picker. |
| `description` | string | Optional sub-label. |
| `contextWindow` | int | Override the server-disclosed context. |
| `maxTokens` | int | Default output cap for this model. |
| `vision` | bool | Override the server's vision capability hint. Also controls whether image blocks are attached to the wire request; when omitted, the capability discovered from LM Studio (`type: 'llm'` / `'vlm'`) decides. |
| `preset` | enum | `code`, `chat`, `creative`, `precise`. |
| `reasoningBudget` | int | Max reasoning tokens before the final answer. OpenAI route: mapped to `reasoning_effort` (Qwen3/GPT-OSS/DeepSeek-R1/QwQ/o-series), `think_budget` (Gemma 4), or system reminder. Anthropic route: `thinking.budget_tokens`, clamped at 64 000. |
| `reasoningStyle` | enum | Optional override for how `reasoningBudget` / `reasoningEffort` is sent on the OpenAI route: `auto` (default), `effort`, `think_budget`, `prompt`, or `none`. |
| `enableThinking` | bool | Explicitly enable (`true`) or disable (`false`) thinking on servers that accept `enable_thinking` (such as Gemma 4). |
| `fallback` | string[] | Alternative model ids to try on recoverable errors. |

### `documents` (Automatic PDF, OCR & Local Image Vision Expansion)

DeepSeek Harness converts attached files (such as `.pdf` documents) into read-only disk handles (`[File "name.pdf" (...): verbatim read-only copy saved at "/path/..."]`), while LM Studio's HTTP server (`/v1/chat/completions` and `/v1/messages`) expects extracted text and base64 Vision images (`image_url` / `image` blocks).

LocalForge automatically intercepts attached `dsh` file handles as well as local `.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif` file or directory paths referenced in prompts/tool outputs:
- For **PDFs**, LocalForge extracts both selectable text per page and embedded/scanned page images (for Vision OCR on scanned documents).
- For **images**, LocalForge reads the image from disk and attaches it as a base64 Vision block (`image_url` on OpenAI route, `image` on Anthropic route) whenever the model supports vision: LM Studio's discovered capability, or the per-model `vision` override. Text-only models receive the extracted text only.

### `defaultContextWindow` and `defaultMaxTokens`

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `enabled` | bool | `true` | Enable automatic PDF text/image extraction and local image Vision attachment. |
| `maxFileBytes` | int | `33554432` | Maximum file size in bytes (32 MiB) to expand from disk. |
| `maxPdfImages` | int | `8` | Maximum number of embedded/scanned images to attach per PDF for Vision OCR. |
| `maxPdfTextChars` | int | `100000` | Maximum characters of extracted text per PDF. |

#### The `localforge_read_document` tool

When `documents.enabled` is `true` and the harness tools service is mounted, LocalForge registers a tool the model can call explicitly:

```json
{ "name": "localforge_read_document", "arguments": { "path": "C:\\documenti" } }
```

`path` is a PDF/image file or a folder (up to 20 supported files). The result contains the extracted text; with a LocalForge vision route the page/image pixels are attached too. Use this when you just say "read the files in this folder" and the model would otherwise reach for `bash` or `pip install`.

### `metrics`

### `defaultContextWindow` and `defaultMaxTokens`

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `enabled` | bool | `true` | Expose `/metrics` on the harness HTTP server. |
| `prefix` | string | `dsh_localforge` | Metric name prefix. Sanitized to `[a-zA-Z0-9_]`. |

### `healthCheck`

### `defaultContextWindow` and `defaultMaxTokens`

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `enabled` | bool | `false` | Run the periodic health probe. Enable it when availability monitoring is useful. |
| `intervalMs` | int | 15000 | Probe interval. Min 1000. |

## Provider routes

LocalForge registers two provider routes. Both are visible in the model
picker once the plugin is enabled.

- **`localforge`** — OpenAI-compatible chat completions. Activates as
  soon as the settings section exists.
- **`localforge-anthropic`** — Anthropic-compatible messages.
  Activates when `anthropicConnection` has a base URL.

To use a specific model as the default for new sessions, set
`agent-default-model` in `settings.yaml`:

```yaml
agent-default-model:
  provider: localforge
  model: qwen/qwen3-8b
```

## Per-request overrides

The harness passes `options.temperature`, `options.top_p`,
`options.maxTokens`, `options.stop`, and `options.tools` through to the
adapter. The adapter:

1. Estimates input tokens via the real `gpt-tokenizer` counter.
2. Runs pre-flight; rejects with `OVERFLOW` if input + max_tokens
   exceeds the context window.
3. Tries the auto-load if the model isn't `state: 'loaded'`.
4. Acquires the per-model semaphore (concurrency limit).
5. Applies the model's sampling preset (if any) and the reasoning
   budget (OpenAI: `reasoning_effort` or system reminder; Anthropic:
   `thinking.budget_tokens`).
6. Streams the response.

### OpenAI wire body

```json
{
  "model": "qwen/qwen3-8b",
  "messages": [...],
  "stream": true,
  "stream_options": { "include_usage": true },
  "tools": [...],
  "temperature": 0.2,
  "max_tokens": 8192,
  "reasoning_effort": "medium"
}
```

### Anthropic wire body

```json
{
  "model": "qwen/qwen3-8b",
  "system": "You are helpful.",
  "messages": [...],
  "max_tokens": 8192,
  "stream": true,
  "tools": [...],
  "thinking": { "type": "enabled", "budget_tokens": 4096 }
}
```

## Environment variables

| Variable | Purpose |
|----------|---------|
| `DSH_LOCALFORGE_LOG_LEVEL` | Pino log level. Default `info`. |
| `<apiKeyEnv>` (e.g. `LMSTUDIO_API_KEY`) | API key resolved when `apiKeyEnv: LMSTUDIO_API_KEY` (or any other name you set). |
