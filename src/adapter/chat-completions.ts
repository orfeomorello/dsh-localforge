/**
 * ChatCompletionsAdapter: the `localforge` provider route's transport.
 *
 * Pulls together:
 *  - listing cache + autoload (the model might not be in memory)
 *  - real token pre-flight via `gpt-tokenizer` (no more heuristic)
 *  - per-model concurrency limit (LM Studio serializes better than it
 *    parallelizes on quantized models)
 *  - SSE parsing + translate (eventsource-parser → StreamChunks)
 *  - reasoning budget (as `reasoning_effort` or system reminder)
 *  - sampling preset application (per-model base, per-request override)
 *  - automatic PDF text/image extraction & local Vision image loading
 *  - Prometheus metrics (TTFT, tokens, queue depth, errors)
 *  - model fallback chain on recoverable errors
 *
 * One adapter instance serves the single `localforge` provider route.
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
  LlmError,
  ToolCallId,
  attributionHeaders,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ListingCache, LmStudioLoadedModel } from '../discovery/cache.ts'
import { ensureLoaded } from '../discovery/autoload.ts'
import { Semaphore } from '../lifecycle/semaphore.ts'
import { streamWithFallback } from '../lifecycle/fallback.ts'
import {
  MODEL_REASONING_INFO,
  applyReasoningBudget,
  type ReasoningControlOptions,
} from '../lifecycle/reasoning.ts'
import { fitAndClampContext } from '../lifecycle/token-estimator.ts'
import { counterFor, createTokenizer } from '../lifecycle/tokenizer.ts'
import { applyPreset, type PresetName } from '../config/presets.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  type ReasoningStyle,
} from '../config/schema.ts'
import { modelExposesReasoning, modelSupportsVision } from '../config/model-capabilities.ts'
import type { ResolvedConnection } from '../config/resolve.ts'
import { serializeRequest } from '../streaming/serialize.ts'
import { isFetchTimeoutError, parseSse } from '../streaming/sse.ts'
import { translate } from '../streaming/translate.ts'
import { logger } from '../observability/log.ts'
import { metrics } from '../observability/metrics.ts'
import type { WireRequest } from '../types/wire.ts'

export interface ChatModelOverride {
  id: string
  name?: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  vision?: boolean
  preset?: PresetName
  reasoningBudget?: number
  reasoningStyle?: ReasoningStyle
  enableThinking?: boolean
  fallback?: readonly string[]
}

export interface ChatCompletionsAdapterOptions {
  resolveConn: () => ResolvedConnection
  resolveApiKey: (c: ResolvedConnection) => Promise<string>
  cache: ListingCache
  modelOverrides?: ReadonlyArray<ChatModelOverride>
  resolveModelOverrides?: () => ReadonlyArray<ChatModelOverride>
  resolveAttachments?: () => AttachmentStore | undefined
}

/**
 * One ChatCompletionsAdapter instance serves the single `localforge`
 * provider route. The instance is held for the lifetime of the plugin
 * (cheap — just a per-model semaphore map).
 */
export class ChatCompletionsAdapter extends LlmAdapter {
  private readonly semaphores = new Map<string, Semaphore>()

  constructor(private readonly opts: ChatCompletionsAdapterOptions) {
    super()
  }

  private getModelOverrides(): ReadonlyArray<ChatModelOverride> {
    return this.opts.resolveModelOverrides?.() ?? this.opts.modelOverrides ?? []
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'LocalForge' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.opts.resolveConn().retryPolicy as ResolvedRetryPolicy
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.opts.cache.get()
    const overrides = this.getModelOverrides()
    const byId = new Map(overrides.map(o => [o.id, o]))
    return models.map((m: LmStudioLoadedModel) => {
      const o = byId.get(m.id)
      const contextWindow = o?.contextWindow ?? m.contextWindow
      const defaultMaxTokens = o?.maxTokens ?? m.maxTokens
      return {
        provider,
        id: m.id,
        name: o?.name ?? m.name ?? m.id,
        ...o?.description !== undefined ? { description: o.description } : {},
        ...contextWindow !== undefined ? { context: { contextWindow } } : {},
        ...defaultMaxTokens !== undefined ? { defaultMaxTokens } : {},
        inputModalities: modelSupportsVision(o, m)
          ? (['text', 'image'] as const)
          : (['text'] as const),
      }
    })
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const conn = this.opts.resolveConn()
    const overrides = this.getModelOverrides()
    const override = overrides.find(o => o.id === model)
    let discovered: LmStudioLoadedModel | undefined
    try {
      const models = await this.opts.cache.get()
      discovered = models.find(m => m.id === model)
    } catch { /* best-effort discovery during resolveModel */ }

    const contextWindow = override?.contextWindow
      ?? discovered?.contextWindow
      ?? conn.defaultContextWindow
      ?? DEFAULT_CONTEXT_WINDOW
    const defaultMaxTokens = override?.maxTokens
      ?? discovered?.maxTokens
      ?? conn.defaultMaxTokens
      ?? DEFAULT_MAX_TOKENS
    const exposeReasoning = modelExposesReasoning(model, override, discovered)
    return {
      provider,
      id: model,
      name: override?.name ?? discovered?.name ?? model,
      ...override?.description !== undefined ? { description: override.description } : {},
      context: { contextWindow },
      defaultMaxTokens,
      ...exposeReasoning ? { reasoning: MODEL_REASONING_INFO } : {},
      inputModalities: modelSupportsVision(override, discovered)
        ? (['text', 'image'] as const)
        : (['text'] as const),
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const conn = this.opts.resolveConn()
    const key = await this.opts.resolveApiKey(conn)
    const overrides = this.getModelOverrides()
    const override = overrides.find(o => o.id === options.model)

    // -- 1. resolve context window and output cap
    let discovered: LmStudioLoadedModel | undefined
    try {
      const models = await this.opts.cache.get()
      discovered = models.find(m => m.id === options.model)
    } catch { /* best-effort discovery during stream */ }

    const contextWindow = override?.contextWindow
      ?? discovered?.contextWindow
      ?? conn.defaultContextWindow
      ?? DEFAULT_CONTEXT_WINDOW
    const outputCap = options.maxTokens
      ?? override?.maxTokens
      ?? discovered?.maxTokens
      ?? conn.defaultMaxTokens
      ?? DEFAULT_MAX_TOKENS

    // -- 2. real token pre-flight (gpt-tokenizer), clamping outputCap to remaining headroom
    const counter = createTokenizer(options.model).count
    const preflight = fitAndClampContext(options, counter, contextWindow, outputCap)
    if (!preflight.fits) {
      metrics.errors.inc({ model: options.model, code: CONTEXT_WINDOW_EXCEEDED_CODE })
      throw new LlmError(
        `request exceeds context window: ~${preflight.inputTokens} in + ${outputCap} out > ${contextWindow}`,
        CONTEXT_WINDOW_EXCEEDED_CODE,
      )
    }
    const requestedMaxTokens = options.maxTokens ?? override?.maxTokens ?? discovered?.maxTokens
    const effectiveOptions = preflight.clamped
      ? { ...options, maxTokens: preflight.effectiveOutputCap }
      : (requestedMaxTokens !== undefined && options.maxTokens === undefined
        ? { ...options, maxTokens: requestedMaxTokens }
        : options)

    // -- 3. per-model concurrency limit
    const sem = this.semaphores.get(options.model) ??
      (() => {
        const s = new Semaphore(conn.maxConcurrentPerModel)
        this.semaphores.set(options.model, s)
        return s
      })()
    await sem.acquire(options.signal)
    metrics.queueDepth.inc({ model: options.model })

    try {
      // -- 4. best-effort auto-load
      try {
        await ensureLoaded(
          conn.baseURL, options.model, key, Math.min(conn.requestTimeoutMs, 30_000),
          options.signal,
          () => this.opts.cache.get(),
        )
      } catch { /* server may be old or already loaded */ }

      // -- 5. build the wire request, applying preset and reasoning budget
      // Discovery is best-effort: when the native listing is unavailable,
      // keep the historical permissive default (images allowed).
      let postLoadDiscovered = discovered
      if (postLoadDiscovered?.state !== 'loaded') {
        try {
          postLoadDiscovered = (await this.opts.cache.get()).find(m => m.id === options.model)
        } catch { /* cache probe failed; permissive default applies */ }
      }
      const visionEnabled = modelSupportsVision(override, postLoadDiscovered)
      const baseBody = await serializeRequest(
        effectiveOptions,
        this.opts.resolveAttachments?.(),
        {
          ...conn.documents,
          includeVisionImages: visionEnabled,
        },
      )
      let body: WireRequest = baseBody
      body = applyPreset(body, override?.preset)
      const reasoningOpts: ReasoningControlOptions = {
        ...override?.reasoningStyle !== undefined ? { style: override.reasoningStyle } : {},
        ...override?.enableThinking !== undefined ? { enableThinking: override.enableThinking } : {},
        ...options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {},
      }
      body = applyReasoningBudget(body, override?.reasoningBudget, reasoningOpts)

      // -- 6. fallback chain
      const chain: readonly string[] = override?.fallback !== undefined && override.fallback.length > 0
        ? [options.model, ...override.fallback]
        : [options.model]

      yield* streamWithFallback(
        (model) => this.runStream(model, body, conn, key, options),
        chain,
        options.signal,
      )
    } finally {
      sem.release()
      metrics.queueDepth.dec({ model: options.model })
    }
  }

  private async * runStream(
    model: string,
    body: WireRequest,
    conn: ResolvedConnection,
    key: string,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    const controller = new AbortController()
    const upstream = options.signal === undefined
      ? controller.signal
      : AbortSignal.any([options.signal, controller.signal])
    using watchdog = idleWatchdog(upstream, conn.streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')

    const startedAt = performance.now()
    let firstTokenAt: number | undefined

    let response: Response
    try {
      response = await fetch(`${conn.baseURL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...attributionHeaders(),
        },
        body: JSON.stringify({ ...body, model }),
        signal: watchdog.signal,
      })
    } catch (err) {
      if (options.signal?.aborted) {
        metrics.errors.inc({ model, code: 'ABORTED' })
        throw new LlmError('caller aborted', 'ABORTED', { cause: err })
      }
      if (isFetchTimeoutError(err)) {
        metrics.errors.inc({ model, code: 'TIMEOUT' })
        throw new LlmError(`request timed out waiting for server headers`, 'TIMEOUT', { cause: err })
      }
      metrics.errors.inc({ model, code: 'TRANSPORT' })
      throw new LlmError(
        `Cannot reach LM Studio server at ${conn.baseURL}: ${(err as Error).message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`,
        'TRANSPORT',
        { cause: err },
      )
    }

    if (!response.ok) {
      const errBody = await response.json().catch(() => null)
      const msg = (errBody as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${response.status}`
      const code = response.status === 401 || response.status === 403 ? 'AUTH'
        : response.status === 429 ? 'RATE_LIMIT'
        : response.status === 400 ? 'INVALID_REQUEST'
        : response.status >= 500 ? 'SERVER'
        : `HTTP_${response.status}` as const
      metrics.errors.inc({ model, code })
      throw new LlmError(msg, code, { status: response.status })
    }
    if (!response.body) {
      metrics.errors.inc({ model, code: 'EMPTY_RESPONSE' })
      throw new LlmError('empty response body', 'EMPTY_RESPONSE')
    }

    let reasoningChars = 0
    let textChars = 0

    const iter = translate(parseSse(response.body, () => watchdog.pulse()))[Symbol.asyncIterator]()
    try {
      for (;;) {
        const next = await watchdog.next(iter)
        if (next.done) break
        const chunk = next.value
        if (firstTokenAt === undefined && chunk.type !== 'finish' && chunk.type !== 'usage') {
          firstTokenAt = performance.now()
          metrics.ttft.observe({ model }, (firstTokenAt - startedAt) / 1000)
        }
        if (chunk.type === 'reasoning-delta') reasoningChars += chunk.text.length
        if (chunk.type === 'text-delta') textChars += chunk.text.length
        if (chunk.type === 'usage') {
          const u = chunk.usage
          metrics.tokens.inc({ model, kind: 'input' }, u.inputTokens)
          metrics.tokens.inc({ model, kind: 'output' }, u.outputTokens)
          if (u.reasoningTokens !== undefined) {
            metrics.tokens.inc({ model, kind: 'reasoning' }, u.reasoningTokens)
          }
        }
        if (chunk.type === 'finish' && chunk.reason.kind === 'max-tokens') {
          const msg = reasoningChars > 0 && reasoningChars > textChars * 2
            ? 'response truncated at max_tokens (reasoning consumed most of output budget)'
            : 'response truncated at max_tokens'
          logger.warn(
            {
              model,
              maxTokens: body.max_tokens,
              thinkBudget: body.think_budget,
              reasoningChars,
              textChars,
            },
            msg,
          )
        }
        yield chunk
      }
    } catch (err) {
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined || isFetchTimeoutError(err)) {
        metrics.errors.inc({ model, code: 'TIMEOUT' })
        throw new LlmError(`stream idle ${conn.streamIdleTimeoutMs}ms (no SSE data received from server)`, 'TIMEOUT', { cause: err })
      }
      if (options.signal?.aborted) {
        throw new LlmError('caller aborted', 'ABORTED', { cause: err })
      }
      if (err instanceof LlmError) throw err
      metrics.errors.inc({ model, code: 'TRANSPORT' })
      throw new LlmError(
        `Cannot reach LM Studio server at ${conn.baseURL}: ${(err as Error).message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`,
        'TRANSPORT',
        { cause: err },
      )
    } finally {
      await iter.return?.(undefined).catch(() => {})
      controller.abort()
    }
  }
}

// Re-export for the test suite's convenience
export { ToolCallId, counterFor }
