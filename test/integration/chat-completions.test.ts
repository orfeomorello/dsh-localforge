/**
 * End-to-end test of the chat-completions adapter against a mock LM Studio.
 */

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { ChatCompletionsAdapter } from '../../src/adapter/chat-completions.ts'
import { ListingCache } from '../../src/discovery/cache.ts'
import { fetchListing } from '../../src/discovery/fetcher.ts'
import { MockLmStudio } from './mock-lmstudio.ts'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

/** Minimal 1x1 transparent PNG. */
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

describe('ChatCompletionsAdapter (integration)', () => {
  let mock: MockLmStudio
  let baseURL: string
  let adapter: ChatCompletionsAdapter
  let tmpDir: string
  let pngPath: string

  beforeAll(async () => {
    mock = new MockLmStudio({
      models: [
        {
          id: 'qwen/qwen3-8b',
          type: 'llm',
          state: 'loaded',
          loaded_context_length: 32_768,
          max_context_length: 32_768,
        },
        {
          id: 'qwen/qwen2.5-vl-7b',
          type: 'vlm',
          state: 'loaded',
          loaded_context_length: 32_768,
          max_context_length: 32_768,
        },
        {
          id: 'gemma-4-26b-a4b-ternary-ov',
          type: 'vlm',
          state: 'loaded',
          loaded_context_length: 262_144,
          max_context_length: 262_144,
        },
      ],
    })
    const serverUrl = await mock.listen()
    baseURL = `${serverUrl}/v1`
    const conn = () => ({
      baseURL,
      apiKeyEnv: undefined,
      requestTimeoutMs: 10_000,
      streamIdleTimeoutMs: 30_000,
      discoveryTimeoutMs: 5_000,
      listingCacheMs: 100,
      maxConcurrentPerModel: 1,
      retryPolicy: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
    })
    const cache = new ListingCache(
      () => fetchListing(baseURL, 'lm-studio', 5_000),
      () => 100,
    )
    adapter = new ChatCompletionsAdapter({
      resolveConn: conn,
      resolveApiKey: async () => 'lm-studio',
      cache,
    })

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'localforge-adapter-test-'))
    pngPath = path.join(tmpDir, 'diagramma.png')
    await fs.writeFile(pngPath, SAMPLE_PNG)
  })

  afterAll(async () => {
    await mock.close()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('lists models from the native endpoint', async () => {
    const models = await adapter.listModels('localforge')
    expect(models.length).toBe(3)
    expect(models[0]?.id).toBe('qwen/qwen3-8b')
  })

  it('streams a chat completion end-to-end', async () => {
    const opts: GenerateOptions = {
      provider: 'localforge',
      model: 'qwen/qwen3-8b',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'System A.' }, { type: 'text', text: 'System B.' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ] as never,
    }
    const chunks: string[] = []
    let finish: { kind: string } | undefined
    for await (const c of adapter.stream(opts)) {
      if (c.type === 'text-delta') chunks.push(c.text)
      if (c.type === 'finish') finish = c.reason
    }
    expect(chunks.join('')).toBe('mock reply')
    expect(finish?.kind).toBe('stop')
    const sent = mock.lastRequestBody as { messages: Array<{ role: string; content: string }> }
    expect(sent.messages[0]).toEqual({ role: 'system', content: 'System A.\n\nSystem B.' })
  })

  it('does not attach images to a text-only model', async () => {
    const opts = {
      provider: 'localforge',
      model: 'qwen/qwen3-8b',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: `Analizza il file "${pngPath}"` }],
      }] as never,
    } as unknown as GenerateOptions

    for await (const _c of adapter.stream(opts)) { /* drain */ }

    const body = mock.lastRequestBody as {
      messages: Array<{ role: string; content: unknown }>
    }
    const user = body.messages.find(m => m.role === 'user')
    expect(typeof user?.content).toBe('string')
    expect(user?.content).toContain('LocalForge Vision Image Attached')
  })

  it('attaches images when discovery reports a vision model', async () => {
    const opts = {
      provider: 'localforge',
      model: 'qwen/qwen2.5-vl-7b',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: `Analizza il file "${pngPath}"` }],
      }] as never,
    } as unknown as GenerateOptions

    for await (const _c of adapter.stream(opts)) { /* drain */ }

    const body = mock.lastRequestBody as {
      messages: Array<{ role: string; content: unknown }>
    }
    const user = body.messages.find(m => m.role === 'user')
    expect(Array.isArray(user?.content)).toBe(true)
    const parts = user?.content as Array<{ type: string }>
    expect(parts.some(p => p.type === 'image_url')).toBe(true)
  })

  it('throws CONTEXT_WINDOW_EXCEEDED when context window is exceeded', async () => {
    const opts: GenerateOptions = {
      provider: 'localforge',
      model: 'qwen/qwen3-8b',
      maxTokens: 1000,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello world '.repeat(30_000) }],
      }] as never,
    }
    let caught: unknown
    try {
      for await (const _c of adapter.stream(opts)) { /* drain */ }
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
    expect((caught as Error).message).toMatch(/context window/i)
  })

  it('uses discovered contextWindow when larger than defaultContextWindow', async () => {
    const largeCache = new ListingCache(
      async () => [{ id: 'qwen/qwen3-8b', contextWindow: 131_072, state: 'loaded' as const }],
      () => 10_000,
    )
    const largeAdapter = new ChatCompletionsAdapter({
      resolveConn: () => ({
        baseURL,
        apiKeyEnv: undefined,
        requestTimeoutMs: 10_000,
        streamIdleTimeoutMs: 30_000,
        discoveryTimeoutMs: 5_000,
        listingCacheMs: 10_000,
        maxConcurrentPerModel: 1,
        defaultContextWindow: 32_768,
        retryPolicy: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      }),
      resolveApiKey: async () => 'lm-studio',
      cache: largeCache,
    })

    // ~40k tokens: exceeds 32_768 defaultContextWindow, fits within 131_072 discovered contextWindow
    const opts: GenerateOptions = {
      provider: 'localforge',
      model: 'qwen/qwen3-8b',
      maxTokens: 1000,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello world '.repeat(20_000) }],
      }] as never,
    }
    const chunks: string[] = []
    for await (const c of largeAdapter.stream(opts)) {
      if (c.type === 'text-delta') chunks.push(c.text)
    }
    expect(chunks.join('')).toBe('mock reply')
  })

  it('defaults defaultMaxTokens to 16384 and exposes reasoning info for thinking models', async () => {
    const qwen = await adapter.resolveModel('localforge', 'qwen/qwen3-8b')
    expect(qwen.defaultMaxTokens).toBe(16_384)
    expect(qwen.reasoning?.efforts.map(e => e.id)).toEqual(['none', 'low', 'medium', 'high'])

    const gemma = await adapter.resolveModel('localforge', 'gemma-4-26b-a4b-ternary-ov')
    expect(gemma.context?.contextWindow).toBe(262_144)
    expect(gemma.defaultMaxTokens).toBe(16_384)
    expect(gemma.reasoning?.efforts.length).toBe(4)

    const llama = await adapter.resolveModel('localforge', 'meta/llama-3.1-8b')
    expect(llama.reasoning).toBeUndefined()
  })

  it('hot-reloads model overrides via resolveModelOverrides and sends think_budget for gemma-4', async () => {
    let overrides: Array<{
      id: string
      contextWindow?: number
      maxTokens?: number
      reasoningBudget?: number
    }> = [{ id: 'gemma-4-26b-a4b-ternary-ov', contextWindow: 131_072, maxTokens: 8_192, reasoningBudget: 2_048 }]

    const hotAdapter = new ChatCompletionsAdapter({
      resolveConn: () => ({
        baseURL,
        apiKeyEnv: undefined,
        requestTimeoutMs: 10_000,
        streamIdleTimeoutMs: 30_000,
        discoveryTimeoutMs: 5_000,
        listingCacheMs: 100,
        maxConcurrentPerModel: 1,
        retryPolicy: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      }),
      resolveApiKey: async () => 'lm-studio',
      cache: new ListingCache(() => fetchListing(baseURL, 'lm-studio', 5_000), () => 100),
      resolveModelOverrides: () => overrides,
    })

    const resolved1 = await hotAdapter.resolveModel('localforge', 'gemma-4-26b-a4b-ternary-ov')
    expect(resolved1.context?.contextWindow).toBe(131_072)
    expect(resolved1.defaultMaxTokens).toBe(8_192)

    overrides = [{ id: 'gemma-4-26b-a4b-ternary-ov', contextWindow: 262_144, maxTokens: 24_576, reasoningBudget: 4_096 }]
    const resolved2 = await hotAdapter.resolveModel('localforge', 'gemma-4-26b-a4b-ternary-ov')
    expect(resolved2.context?.contextWindow).toBe(262_144)
    expect(resolved2.defaultMaxTokens).toBe(24_576)

    const opts: GenerateOptions = {
      provider: 'localforge',
      model: 'gemma-4-26b-a4b-ternary-ov',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never,
    }
    for await (const _c of hotAdapter.stream(opts)) { /* drain */ }

    const body = mock.lastRequestBody as {
      max_tokens?: number
      think_budget?: number
      messages: Array<{ role: string }>
    }
    expect(body.max_tokens).toBe(24_576)
    expect(body.think_budget).toBe(4_096)
    expect(body.messages.every(m => m.role !== 'system')).toBe(true)

    const disableOpts: GenerateOptions = {
      provider: 'localforge',
      model: 'gemma-4-26b-a4b-ternary-ov',
      reasoningEffort: 'none' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never,
    }
    for await (const _c of hotAdapter.stream(disableOpts)) { /* drain */ }
    const body2 = mock.lastRequestBody as { enable_thinking?: boolean }
    expect(body2.enable_thinking).toBe(false)
  })

  it('keeps SSE stream alive past streamIdleTimeoutMs when server sends : keepalive comments, and throws TIMEOUT on silent stream', async () => {
    let mode: 'keepalive' | 'silent' = 'keepalive'
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'qwen/qwen3-8b', type: 'llm', state: 'loaded', loaded_context_length: 32_768 }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        if (mode === 'keepalive') {
          let count = 0
          const timer = setInterval(() => {
            count++
            res.write(': keepalive\n\n')
            if (count >= 4) {
              clearInterval(timer)
              res.write('data: ' + JSON.stringify({
                id: '1', object: 'chat.completion.chunk', created: 0, model: 'qwen/qwen3-8b',
                choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
              }) + '\n\n')
              res.write('data: [DONE]\n\n')
              res.end()
            }
          }, 60)
          req.on('close', () => clearInterval(timer))
        }
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    const addr = srv.address() as AddressInfo
    const kaBase = `http://127.0.0.1:${addr.port}/v1`
    const kaAdapter = new ChatCompletionsAdapter({
      resolveConn: () => ({
        baseURL: kaBase,
        apiKeyEnv: undefined,
        requestTimeoutMs: 5_000,
        streamIdleTimeoutMs: 150,
        discoveryTimeoutMs: 2_000,
        listingCacheMs: 10_000,
        maxConcurrentPerModel: 1,
        retryPolicy: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 },
      }),
      resolveApiKey: async () => 'lm-studio',
      cache: new ListingCache(() => fetchListing(kaBase, 'lm-studio', 2_000), () => 10_000),
    })

    try {
      const chunks: string[] = []
      for await (const c of kaAdapter.stream({
        provider: 'localforge',
        model: 'qwen/qwen3-8b',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never,
      })) {
        if (c.type === 'text-delta') chunks.push(c.text)
      }
      expect(chunks.join('')).toBe('ok')

      mode = 'silent'
      let caught: unknown
      try {
        for await (const _c of kaAdapter.stream({
          provider: 'localforge',
          model: 'qwen/qwen3-8b',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never,
        })) { /* drain */ }
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(LlmError)
      expect((caught as LlmError).code).toBe('TIMEOUT')
    } finally {
      srv.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => srv.close(e => e ? reject(e) : resolve()))
    }
  })
})