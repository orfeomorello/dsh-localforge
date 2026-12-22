# LocalForge for DeepSeek Harness

> A high-performance, MIT-licensed adapter that connects DeepSeek Harness
> (`dsh`) to local LLM servers — primarily LM Studio, but also any other
> OpenAI-compatible or Anthropic-compatible endpoint (Ollama, vLLM,
> llama.cpp's HTTP server, text-generation-inference, etc.).

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node ≥ 22.19](https://img.shields.io/badge/node-%E2%89%A522.19-blue)](https://nodejs.org)
[![Topic: dsh-plugin](https://img.shields.io/github/topics/dsh-plugin)](https://github.com/topics/dsh-plugin)
[![CI](https://img.shields.io/badge/CI-GitHub_Actions-2088ff)](./.github/workflows/ci.yml)
[![HOL Guard Scanner](https://img.shields.io/badge/HOL%20Guard-passing-00a67e)](https://github.com/hashgraph-online/hol-guard)

---

## Why LocalForge?

Three other LM Studio plugins for `dsh` exist (and we read all of them
carefully — see [Inspirations](./docs/INSPIRATIONS.md) and the
[Comparison](./docs/COMPARISON.md)). LocalForge is the one that adds the
things missing from every other adapter:

- **Live discovery cache** — `/v1/models` + native `/api/v0/models` fallback,
  with TTL and explicit invalidation. The other plugins re-probe the server
  on every `resolveModel`.
- **Auto-load** — if the requested model isn't resident on LM Studio, ask
  the server to load it (`POST /api/v0/models/{id}/load`) and poll until
  ready.
- **Native PDF, OCR & Local Folder Vision support** — automatically extracts
  text and embedded/scanned page images from attached `.pdf` files and local
  `.pdf` / `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` files or folders,
  forwarding them directly to LM Studio Vision models as `image_url` /
  `image` base64 blocks without requiring external Python setup in the chat.
- **Per-model concurrency limiter** — LM Studio saturates under parallel
  streams on quantized models; LocalForge serializes them per model id.
- **Model fallback chain** — `fallback: [primary, secondary]`. If the primary
  model returns a recoverable error, the next one is tried automatically.
- **Reasoning budget** — caps how much internal "thinking" the model is
  allowed to do before producing the final answer.
- **Sampling presets** — `code`, `chat`, `creative`, `precise` for sane
  defaults that you can override per request.
- **Token pre-flight** — reject requests that would overflow the context
  window before paying for a round-trip.
- **Prometheus metrics** — `/metrics` with TTFT, TPS, queue depth, error
  rates, and cache hits.
- **Optional health check** — periodic probe with auto-reconnect when enabled;
  the `/metrics` `up` gauge surfaces the state.
- **Anthropic-compatible adapter** — second provider route using
  `/v1/messages`, useful for Claude-style system prompts and tool calls.
- **Structured logging with credential redaction** — every log line is
  safe to ship to Loki / ELK without scrubbing.
- **Strict TypeScript** — `strict` + `noUncheckedIndexedAccess`, full
  test coverage, GitHub Actions CI.

## Install

### Prerequisites

- DeepSeek Harness (`dsh`) with the **web** profile enabled.
- A local LLM server. LM Studio 0.4.8+ with **Developer → Start Server**
  on (default port `1234`) is the most-tested target; any OpenAI- or
  Anthropic-compatible server works.
- Node.js ≥ 22.19 and pnpm ≥ 9.

### From the DSH Plugins page

1. Open **Settings → Plugins → Repository source → Add**.
2. Enter `github:orfeomorello/dsh-localforge#main` and install it.
3. Enable **LocalForge** in the plugin list; if prompted, restart `dsh web`.

The repository installer mounts community plugins immediately. This
repository also includes the compiled `lib/` runtime because the repository
plugin manager imports that entrypoint directly; GitHub's installer does not
build TypeScript source for it. For a bundle-style installation from a
terminal instead, use:

```sh
dsh plugin --profile web add github:orfeomorello/dsh-localforge#main
dsh web --dump-config # verify the dsh-localforge bundle layer
# Restart dsh web after installing the bundle
```

In the model picker at the top of the page you'll now see
**LocalForge** as a provider; pick any model LM Studio has loaded. If the
UI still reports `failed to import`, capture the complete browser console
error or the `dsh web` terminal diagnostic: the short UI message does not
expose the underlying module-resolution error.

## Quick start

Minimal `~/.dsh/settings.yaml` (or profile `cordis.patch.yml` under `- id: llm-localforge` / `config:`) section:

```yaml
llm-localforge:
  defaultConnection:
    baseURL: http://localhost:1234/v1
  models:
    - id: qwen/qwen3-8b
      preset: code
      fallback:
        - qwen/qwen3-4b
        - llama-3.1-8b
```

That's it. Point dsh at any conversation, select "LocalForge" as the
provider, and traffic flows to LM Studio. Your DeepSeek API balance is
untouched.

> **Tip for tool calling on local/quantized models:** set `preset: code` (or
> `precise`) on the model entry in `cordis.patch.yml` / settings if your server
> defaults to a high temperature (`1.0`). LocalForge does not force a global
> temperature override when `tools` are present because `dsh` sends tool schemas
> on every turn.

## PDF, OCR & Vision Support

Unlike LM Studio's desktop GUI (which parses attached PDFs client-side before
sending the prompt), LM Studio's HTTP server endpoints (`/v1/chat/completions`
and `/v1/messages`) only accept text and base64-encoded images. Furthermore,
DeepSeek Harness converts uploaded files into read-only disk handles
(`[File "doc.pdf" (...): verbatim read-only copy saved at "/path/to/doc.pdf"]`).

LocalForge bridges both gaps automatically:

1. **Vision Modality Resolution (`resolveModel` and request serialization)**:
   Both `localforge` and `localforge-anthropic` advertise
   `inputModalities: ['text', 'image']` unless LM Studio reports the model as
   text-only (`type: 'llm'`) or you set `vision: false`. The same capability
   gate decides whether image blocks are attached to the wire request, so a
   text-only model never receives `image_url` / `image` parts.
2. **Automatic PDF Text & Embedded Image Extraction**: When you attach a `.pdf`
   in `dsh` or reference a `.pdf` path on disk, LocalForge extracts selectable
   page text **and** embedded/scanned page images (for Vision OCR on scanned
   PDFs) and attaches them directly to the wire request.
3. **Local Images & Folders**: Referencing local `.png`, `.jpg`, `.jpeg`,
   `.webp`, or `.gif` files — or a local folder containing PDFs and images —
   automatically attaches their extracted text and base64 Vision blocks so the
   model can read them immediately without trying to install Python packages.
4. **`localforge_read_document` tool**: when you just ask the model to read a folder, it can call this tool to get PDF text and Vision images directly instead of using `bash` or `pip install`.

## Configuration

See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) for the full reference
(every section, every field, every default).

## Architecture

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the design notes —
the per-request resolver trick, the dual-endpoint discovery, the SSE
parsing, the Prometheus metric set, and the testing strategy.

## Inspirations

LocalForge is a clean-room reimplementation. We read three existing plugins
to learn the patterns, then wrote everything from scratch with our own
license. The inspirations are:

- [Viktirr/dsh-llm-lmstudio](https://github.com/Viktirr/dsh-llm-lmstudio) —
  the cleanest TypeScript in-tree adapter, the source of the per-request
  resolver pattern.
- [jtc268/deepseek-harness-lmstudio](https://github.com/jtc268/deepseek-harness-lmstudio) —
  the inspiration for Qwen-specific tool-calling robustness.
- [starlightzfy/dsh-plugin-lmstudio](https://github.com/starlightzfy/dsh-plugin-lmstudio) —
  the inspiration for the plugin-bundle discovery UX.

No code was copied. See [docs/COMPARISON.md](./docs/COMPARISON.md) for the
full feature-by-feature matrix.

## License

[MIT](./LICENSE) © 2026 The LocalForge authors.
