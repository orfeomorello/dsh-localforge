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
import { MODEL_REASONING_INFO, applyReasoningBudget, } from "../lifecycle/reasoning.js";
import { fitAndClampContext } from "../lifecycle/token-estimator.js";
import { counterFor, createTokenizer } from "../lifecycle/tokenizer.js";
import { applyPreset } from "../config/presets.js";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, } from "../config/schema.js";
import { modelExposesReasoning, modelSupportsVision } from "../config/model-capabilities.js";
import { serializeRequest } from "../streaming/serialize.js";
import { isFetchTimeoutError, parseSse } from "../streaming/sse.js";
import { translate } from "../streaming/translate.js";
import { logger } from "../observability/log.js";
import { metrics } from "../observability/metrics.js";
/**
 * One ChatCompletionsAdapter instance serves the single `localforge`
 * provider route. The instance is held for the lifetime of the plugin
 * (cheap — just a per-model semaphore map).
 */
export class ChatCompletionsAdapter extends LlmAdapter {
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
        return { id: provider, name: 'LocalForge' };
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
        const conn = this.opts.resolveConn();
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
        // -- 2. real token pre-flight (gpt-tokenizer), clamping outputCap to remaining headroom
        const counter = createTokenizer(options.model).count;
        const preflight = fitAndClampContext(options, counter, contextWindow, outputCap);
        if (!preflight.fits) {
            metrics.errors.inc({ model: options.model, code: CONTEXT_WINDOW_EXCEEDED_CODE });
            throw new LlmError(`request exceeds context window: ~${preflight.inputTokens} in + ${outputCap} out > ${contextWindow}`, CONTEXT_WINDOW_EXCEEDED_CODE);
        }
        const requestedMaxTokens = options.maxTokens ?? override?.maxTokens ?? discovered?.maxTokens;
        const effectiveOptions = preflight.clamped
            ? { ...options, maxTokens: preflight.effectiveOutputCap }
            : (requestedMaxTokens !== undefined && options.maxTokens === undefined
                ? { ...options, maxTokens: requestedMaxTokens }
                : options);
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
            catch { /* server may be old or already loaded */ }
            // -- 5. build the wire request, applying preset and reasoning budget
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
            const baseBody = await serializeRequest(effectiveOptions, this.opts.resolveAttachments?.(), {
                ...conn.documents,
                includeVisionImages: visionEnabled,
            });
            let body = baseBody;
            body = applyPreset(body, override?.preset);
            const reasoningOpts = {
                ...override?.reasoningStyle !== undefined ? { style: override.reasoningStyle } : {},
                ...override?.enableThinking !== undefined ? { enableThinking: override.enableThinking } : {},
                ...options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {},
            };
            body = applyReasoningBudget(body, override?.reasoningBudget, reasoningOpts);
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
                throw new LlmError(`Cannot reach LM Studio server at ${conn.baseURL}: ${err.message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`, 'TRANSPORT', { cause: err });
            }
            if (!response.ok) {
                const errBody = await response.json().catch(() => null);
                const msg = errBody?.error?.message ?? `HTTP ${response.status}`;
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
            let reasoningChars = 0;
            let textChars = 0;
            const iter = translate(parseSse(response.body, () => watchdog.pulse()))[Symbol.asyncIterator]();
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
                    if (chunk.type === 'reasoning-delta')
                        reasoningChars += chunk.text.length;
                    if (chunk.type === 'text-delta')
                        textChars += chunk.text.length;
                    if (chunk.type === 'usage') {
                        const u = chunk.usage;
                        metrics.tokens.inc({ model, kind: 'input' }, u.inputTokens);
                        metrics.tokens.inc({ model, kind: 'output' }, u.outputTokens);
                        if (u.reasoningTokens !== undefined) {
                            metrics.tokens.inc({ model, kind: 'reasoning' }, u.reasoningTokens);
                        }
                    }
                    if (chunk.type === 'finish' && chunk.reason.kind === 'max-tokens') {
                        const msg = reasoningChars > 0 && reasoningChars > textChars * 2
                            ? 'response truncated at max_tokens (reasoning consumed most of output budget)'
                            : 'response truncated at max_tokens';
                        logger.warn({
                            model,
                            maxTokens: body.max_tokens,
                            thinkBudget: body.think_budget,
                            reasoningChars,
                            textChars,
                        }, msg);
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
                throw new LlmError(`Cannot reach LM Studio server at ${conn.baseURL}: ${err.message}. Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").`, 'TRANSPORT', { cause: err });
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
// Re-export for the test suite's convenience
export { ToolCallId, counterFor };
