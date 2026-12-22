import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchListing } from '../../src/discovery/fetcher.ts'

describe('fetchListing metadata discovery', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise<void>((resolve, reject) => {
      s.close(err => err ? reject(err) : resolve())
    })))
  })

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<string> {
    const server = http.createServer(handler)
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    return `http://127.0.0.1:${addr.port}`
  }

  it('reads maxTokens, contextWindow, name, and vision from /api/v0/models', async () => {
    const root = await startServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: [{
            id: 'gemma-4-26b-a4b-ternary-ov',
            display_name: 'Gemma 4 26B Ternary',
            type: 'vlm',
            state: 'loaded',
            max_context_length: 262_144,
            loaded_context_length: 262_144,
            max_output_tokens: 16_384,
          }],
        }))
        return
      }
      res.writeHead(404).end()
    })

    const rows = await fetchListing(`${root}/v1`, 'lm-studio', 5_000)
    expect(rows).toEqual([{
      id: 'gemma-4-26b-a4b-ternary-ov',
      name: 'Gemma 4 26B Ternary',
      contextWindow: 262_144,
      maxTokens: 16_384,
      state: 'loaded',
      vision: true,
    }])
  })

  it('extracts extended metadata from /v1/models fallback when /api/v0/models returns 404', async () => {
    const root = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: [
            {
              id: 'gemma-4-26b-a4b-ternary-ov',
              context_length: 262_144,
              max_output_tokens: 32_768,
              type: 'vlm',
              capabilities: { vision: true, thinking: false },
            },
            {
              id: 'vllm-llama',
              max_model_len: 131_072,
              max_completion_tokens: 8_192,
              vision: false,
            },
            {
              id: 'llamacpp-model',
              meta: { n_ctx_train: 65_536 },
              input_modalities: ['text', 'image'],
            },
          ],
        }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Not found' } }))
    })

    const rows = await fetchListing(`${root}/v1`, 'lm-studio', 5_000)
    expect(rows).toEqual([
      {
        id: 'gemma-4-26b-a4b-ternary-ov',
        contextWindow: 262_144,
        maxTokens: 32_768,
        vision: true,
        thinking: false,
      },
      {
        id: 'vllm-llama',
        contextWindow: 131_072,
        maxTokens: 8_192,
        vision: false,
      },
      {
        id: 'llamacpp-model',
        contextWindow: 65_536,
        vision: true,
      },
    ])
  })

  it('keeps minimal { id } rows from /v1/models without inventing optional fields', async () => {
    const root = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'plain-model' }] }))
        return
      }
      res.writeHead(404).end()
    })

    const rows = await fetchListing(`${root}/v1`, 'lm-studio', 5_000)
    expect(rows).toEqual([{ id: 'plain-model' }])
    expect('contextWindow' in (rows[0] ?? {})).toBe(false)
    expect('maxTokens' in (rows[0] ?? {})).toBe(false)
    expect('vision' in (rows[0] ?? {})).toBe(false)
    expect('thinking' in (rows[0] ?? {})).toBe(false)
  })
})
