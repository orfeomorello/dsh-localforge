/**
 * End-to-end test of the chat-completions adapter against a mock LM Studio.
 */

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
    expect(models.length).toBe(2)
    expect(models[0]?.id).toBe('qwen/qwen3-8b')
  })

  it('streams a chat completion end-to-end', async () => {
    const opts: GenerateOptions = {
      provider: 'localforge',
      model: 'qwen/qwen3-8b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never,
    }
    const chunks: string[] = []
    let finish: { kind: string } | undefined
    for await (const c of adapter.stream(opts)) {
      if (c.type === 'text-delta') chunks.push(c.text)
      if (c.type === 'finish') finish = c.reason
    }
    expect(chunks.join('')).toBe('mock reply')
    expect(finish?.kind).toBe('stop')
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
})