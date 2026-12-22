/**
 * AnthropicMessagesAdapter: full-featured Anthropic-compatible
 * adapter for LM Studio's `/v1/messages` endpoint.
 *
 * Production scope:
 *  - Live listing (same ListingCache as the OpenAI route)
 *  - Auto-load via the same REST native API
 *  - Token pre-flight via the real `gpt-tokenizer`
 *  - Per-model concurrency limit
 *  - Sampling presets
 *  - Reasoning budget (translated to Anthropic's
 *    `thinking: { type: 'enabled', budget_tokens }`)
 *  - Full SSE translation including thinking, text, and tool_use blocks
 *  - Tool calling with partial-JSON delta accumulation
 *  - Vision via base64 image blocks + automatic PDF text/image extraction
 *  - Fallback chain on recoverable errors
 *  - Idle watchdog + abort propagation
 *  - Prometheus metrics
 *
 * Auth uses `x-api-key` (Anthropic protocol). The `anthropic-version`
 * header is required; we send `2023-06-01` (LM Studio accepts it).
 */
var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter, LlmError, ToolCallId, attributionHeaders, } from '@deepseek-ai/dsh-llm';
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout';
import { ensureLoaded } from "../discovery/autoload.js";
import { Semaphore } from "../lifecycle/semaphore.js";
import { streamWithFallback } from "../lifecycle/fallback.js";
import { MODEL_REASONING_INFO, effortToBudget, } from "../lifecycle/reasoning.js";
import { fitAndClampContext } from "../lifecycle/token-estimator.js";
import { counterFor } from "../lifecycle/tokenizer.js";
import { applyPreset } from "../config/presets.js";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, } from "../config/schema.js";
import { modelExposesReasoning, modelSupportsVision } from "../config/model-capabilities.js";
import { serializeAnthropicRequest } from "../streaming/anthropic-serialize.js";
import { parseAnthropicSse } from "../streaming/anthropic-sse.js";
import { translateAnthropic } from "../streaming/anthropic-translate.js";
import { isFetchTimeoutError } from "../streaming/sse.js";
import { metrics } from "../observability/metrics.js";
/** The Anthropic protocol version LM Studio accepts. */
const ANTHROPIC_VERSION = '2023-06-01';
/** Anthropic's `thinking` budget can be at most 64000 tokens. */
const MAX_THINKING_BUDGET = 64_000;
/**
 * One AnthropicMessagesAdapter instance serves the single
 * `localforge-anthropic` provider route.
 */
export class AnthropicMessagesAdapter extends LlmAdapter {
    opts;
    semaphores = new Map();
    constructor(opts) {
        super();
        this.opts = opts;
    }
    getModelOverrides() {
        return this.opts.resolveModelOverrides?.() ?? this.opts.modelOverrides ?? [];
    }
    providerInfo(provider) {
        return { id: provider, name: 'LocalForge (Anthropic)' };
    }
    providerRetryPolicy(_provider) {
        return this.opts.resolveConn().retryPolicy;
    }
    async listModels(provider) {
        const models = await this.opts.cache.get();
        const overrides = this.getModelOverrides();
        const byId = new Map(overrides.map(o => [o.id, o]));
        return models.map((m) => {
            const o = byId.get(m.id);
            const contextWindow = o?.contextWindow ?? m.contextWindow;
            const defaultMaxTokens = o?.maxTokens ?? m.maxTokens;
            return {
                provider,
                id: m.id,
                name: o?.name ?? m.name ?? m.id,
                ...o?.description !== undefined ? { description: o.description } : {},
                ...contextWindow !== undefined ? { context: { contextWindow } } : {},
                ...defaultMaxTokens !== undefined ? { defaultMaxTokens } : {},
                inputModalities: modelSupportsVision(o, m)
                    ? ['text', 'image']
                    : ['text'],
            };
        });
    }
    async resolveModel(provider, model, _signal) {
        const conn = this.opts.resolveConn();
        const overrides = this.getModelOverrides();
        const override = overrides.find(o => o.id === model);
        let discovered;
        try {
            const models = await this.opts.cache.get();
            discovered = models.find(m => m.id === model);
        }
        catch { /* best-effort discovery during resolveModel */ }
        const contextWindow = override?.contextWindow
            ?? discovered?.contextWindow
            ?? conn.defaultContextWindow
            ?? DEFAULT_CONTEXT_WINDOW;
        const defaultMaxTokens = override?.maxTokens
            ?? discovered?.maxTokens
            ?? conn.defaultMaxTokens
            ?? DEFAULT_MAX_TOKENS;
        const exposeReasoning = modelExposesReasoning(model, override, discovered);
        return {
            provider,
            id: model,
            name: override?.name ?? discovered?.name ?? model,
            ...override?.description !== undefined ? { description: override.description } : {},
            context: { contextWindow },
            defaultMaxTokens,
            ...exposeReasoning ? { reasoning: MODEL_REASONING_INFO } : {},
            inputModalities: modelSupportsVision(override, discovered)
                ? ['text', 'image']
                : ['text'],
        };
    }
    async *stream(options) {
        const conn = this.normalizeConn(this.opts.resolveConn());
        const key = await this.opts.resolveApiKey(conn);
        const overrides = this.getModelOverrides();
        const override = overrides.find(o => o.id === options.model);
        // -- 1. resolve context window and output cap
        let discovered;
        try {
            const models = await this.opts.cache.get();
            discovered = models.find(m => m.id === options.model);
        }
        catch { /* best-effort discovery during stream */ }
        const contextWindow = override?.contextWindow
            ?? discovered?.contextWindow
            ?? conn.defaultContextWindow
            ?? DEFAULT_CONTEXT_WINDOW;
        const outputCap = options.maxTokens
            ?? override?.maxTokens
            ?? discovered?.maxTokens
            ?? conn.defaultMaxTokens
            ?? DEFAULT_MAX_TOKENS;
        // -- 2. token pre-flight (real tokenizer), clamping outputCap to remaining headroom
        const counter = counterFor('cl100k_base');
        const preflight = fitAndClampContext(options, counter, contextWindow, outputCap);
        if (!preflight.fits) {
            metrics.errors.inc({ model: options.model, code: CONTEXT_WINDOW_EXCEEDED_CODE });
            throw new LlmError(`request exceeds context window: ~${preflight.inputTokens} in + ${outputCap} out > ${contextWindow}`, CONTEXT_WINDOW_EXCEEDED_CODE);
        }
        const effectiveOptions = preflight.clamped
            ? { ...options, maxTokens: preflight.effectiveOutputCap }
            : options;
        const effectiveOutputCap = preflight.effectiveOutputCap;
        // -- 3. per-model concurrency limit
        const sem = this.semaphores.get(options.model) ??
            (() => {
                const s = new Semaphore(conn.maxConcurrentPerModel);
                this.semaphores.set(options.model, s);
                return s;
            })();
        await sem.acquire(options.signal);
        metrics.queueDepth.inc({ model: options.model });
        try {
            // -- 4. best-effort auto-load
            try {
                await ensureLoaded(conn.baseURL, options.model, key, Math.min(conn.requestTimeoutMs, 30_000), options.signal, () => this.opts.cache.get());
            }
            catch { /* best-effort */ }
            // -- 5. build the wire request
            // Discovery is best-effort: when the native listing is unavailable,
            // keep the historical permissive default (images allowed).
            let postLoadDiscovered = discovered;
            if (postLoadDiscovered?.state !== 'loaded') {
                try {
                    postLoadDiscovered = (await this.opts.cache.get()).find(m => m.id === options.model);
                }
                catch { /* cache probe failed; permissive default applies */ }
            }
            const visionEnabled = modelSupportsVision(override, postLoadDiscovered);
            let body = await serializeAnthropicRequest(effectiveOptions, this.opts.resolveAttachments?.(), effectiveOutputCap, {
                ...conn.documents,
                includeVisionImages: visionEnabled,
            });
            body = this.applyReasoning(body, override?.reasoningBudget, override?.enableThinking, options.reasoningEffort);
            body = this.applyPresetFields(body, override?.preset);
            // -- 6. fallback chain
            const chain = override?.fallback !== undefined && override.fallback.length > 0
                ? [options.model, ...override.fallback]
                : [options.model];
            yield* streamWithFallback((model) => this.runStream(model, body, conn, key, options), chain, options.signal);
        }
        finally {
            sem.release();
            metrics.queueDepth.dec({ model: options.model });
        }
    }
    /** Apply the model's sampling preset to the Anthropic request body. */
    applyPresetFields(body, preset) {
        if (preset === undefined)
            return body;
        const p = applyPreset({}, preset);
        return {
            ...body,
            ...p.temperature !== undefined ? { temperature: body.temperature ?? p.temperature } : {},
            ...p.top_p !== undefined ? { top_p: body.top_p ?? p.top_p } : {},
        };
    }
    /**
     * Apply the reasoning budget as Anthropic's `thinking` block. If the
     * budget exceeds `MAX_THINKING_BUDGET`, clamp it. If the model has
     * not opted into thinking, the field is omitted.
     */
    applyReasoning(body, budget, enableThinking, reasoningEffort) {
        if (enableThinking === false)
            return body;
        const effortBudget = effortToBudget(reasoningEffort);
        if (effortBudget === 0)
            return body;
        const effectiveBudget = budget !== undefined && budget > 0 ? budget : effortBudget;
        if (effectiveBudget === undefined || effectiveBudget <= 0)
            return body;
        const clamped = Math.min(effectiveBudget, MAX_THINKING_BUDGET);
        return { ...body, thinking: { type: 'enabled', budget_tokens: clamped } };
    }
    /** Strip a trailing `/v1` from a baseURL when present (Anthropic appends `/v1/messages`). */
    normalizeConn(conn) {
        const baseURLNoV1 = conn.baseURL.replace(/\/v1\/?$/, '');
        return { ...conn, baseURLNoV1 };
    }
    async *runStream(model, body, conn, key, options) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const controller = new AbortController();
            const upstream = options.signal === undefined
                ? controller.signal
                : AbortSignal.any([options.signal, controller.signal]);
            const watchdog = __addDisposableResource(env_1, idleWatchdog(upstream, conn.streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT'), false);
            const startedAt = performance.now();
            let firstTokenAt;
            let response;
            try {
                response = await fetch(`${conn.baseURLNoV1}/v1/messages`, {
                    method: 'POST',
                    headers: {
                        'x-api-key': key,
                        'anthropic-version': ANTHROPIC_VERSION,
                        'content-type': 'application/json',
                        accept: 'text/event-stream',
                        ...attributionHeaders(),
                    },
                    body: JSON.stringify({ ...body, model }),
                    signal: watchdog.signal,
                });
            }
            catch (err) {
                if (options.signal?.aborted) {
                    metrics.errors.inc({ model, code: 'ABORTED' });
                    throw new LlmError('caller aborted', 'ABORTED', { cause: err });
                }
                if (isFetchTimeoutError(err)) {
                    metrics.errors.inc({ model, code: 'TIMEOUT' });
                    throw new LlmError(`request timed out waiting for server headers`, 'TIMEOUT', { cause: err });
                }
                metrics.errors.inc({ model, code: 'TRANSPORT' });
                throw new LlmError(`Cannot reach LM Studio server at ${conn.baseURLNoV1}: ${err.message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`, 'TRANSPORT', { cause: err });
            }
            if (!response.ok) {
                const errBody = await response.json().catch(() => null);
                const msg = errBody?.error?.message
                    ?? errBody?.message
                    ?? `HTTP ${response.status}`;
                const code = response.status === 401 || response.status === 403 ? 'AUTH'
                    : response.status === 429 ? 'RATE_LIMIT'
                        : response.status === 400 ? 'INVALID_REQUEST'
                            : response.status >= 500 ? 'SERVER'
                                : `HTTP_${response.status}`;
                metrics.errors.inc({ model, code });
                throw new LlmError(msg, code, { status: response.status });
            }
            if (!response.body) {
                metrics.errors.inc({ model, code: 'EMPTY_RESPONSE' });
                throw new LlmError('empty response body', 'EMPTY_RESPONSE');
            }
            const iter = translateAnthropic(parseAnthropicSse(response.body, () => watchdog.pulse()))[Symbol.asyncIterator]();
            try {
                for (;;) {
                    const next = await watchdog.next(iter);
                    if (next.done)
                        break;
                    const chunk = next.value;
                    if (firstTokenAt === undefined && chunk.type !== 'finish' && chunk.type !== 'usage') {
                        firstTokenAt = performance.now();
                        metrics.ttft.observe({ model }, (firstTokenAt - startedAt) / 1000);
                    }
                    if (chunk.type === 'usage') {
                        metrics.tokens.inc({ model, kind: 'input' }, chunk.usage.inputTokens);
                        metrics.tokens.inc({ model, kind: 'output' }, chunk.usage.outputTokens);
                    }
                    yield chunk;
                }
            }
            catch (err) {
                if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined || isFetchTimeoutError(err)) {
                    metrics.errors.inc({ model, code: 'TIMEOUT' });
                    throw new LlmError(`stream idle ${conn.streamIdleTimeoutMs}ms (no SSE data received from server)`, 'TIMEOUT', { cause: err });
                }
                if (options.signal?.aborted) {
                    throw new LlmError('caller aborted', 'ABORTED', { cause: err });
                }
                if (err instanceof LlmError)
                    throw err;
                metrics.errors.inc({ model, code: 'TRANSPORT' });
                throw new LlmError(`Cannot reach LM Studio server at ${conn.baseURLNoV1}: ${err.message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`, 'TRANSPORT', { cause: err });
            }
            finally {
                await iter.return?.(undefined).catch(() => { });
                controller.abort();
            }
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
}
// Re-export ToolCallId so consumers don't need a deep import
export { ToolCallId };
