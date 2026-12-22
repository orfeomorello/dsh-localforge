/**
 * Bounded, dual-endpoint listing probe.
 *
 * Tries LM Studio's native `/api/v0/models` first because it discloses load
 * state, per-model context, and vision capability. Falls back to the
 * OpenAI-compat `/v1/models` listing when the native endpoint is unavailable
 * (older LM Studio, custom gateway). Both replies share the `{ data: [...] }`
 * envelope, so a 4xx on native routes to compat, not abort.
 *
 * Listing body is bounded at 4 MB to refuse a runaway server before parsing.
 */

import type { LmStudioLoadedModel } from './cache.ts'

const MAX_LISTING_BYTES = 4 * 1024 * 1024

export async function fetchListing(
  baseURL: string,
  apiKey: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<LmStudioLoadedModel[]> {
  const root = baseURL.replace(/\/v1\/?$/, '')
  const timer = AbortSignal.timeout(timeoutMs)
  const fused = signal === undefined ? timer : AbortSignal.any([signal, timer])
  try {
    return await probeNative(root, apiKey, fused)
  } catch (err) {
    if (fused.aborted) throw err
    // native is best-effort; the compat listing is the documented address
  }
  try {
    return await probeCompat(baseURL, apiKey, fused)
  } catch (err) {
    if (fused.aborted) throw err
    throw formatConnectionError(baseURL, err)
  }
}

export function formatConnectionError(baseURL: string, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err)
  const cause = err instanceof Error && err.cause instanceof Error
    ? ` (${(err.cause as { code?: string }).code ?? err.cause.message})`
    : ''
  return new Error(
    `Cannot reach LM Studio server at ${baseURL}: ${msg}${cause}. `
    + 'Make sure the Local Server is running in LM Studio (Developer tab -> Status: Running, or run "lms server start").',
    { cause: err },
  )
}

async function probeNative(
  root: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<LmStudioLoadedModel[]> {
  const r = await fetch(`${root}/api/v0/models`, {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    signal,
  })
  if (!r.ok) throw new Error(`native listing ${r.status}`)
  const text = await readBounded(r, `${root}/api/v0/models`, signal)
  const body = JSON.parse(text) as { data: unknown }
  if (!Array.isArray(body.data)) throw new Error('native listing: no data array')
  return readNativeRows(body.data)
}

async function probeCompat(
  baseURL: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<LmStudioLoadedModel[]> {
  const trimmed = baseURL.replace(/\/+$/, '')
  const url = trimmed.endsWith('/v1') ? `${trimmed}/models` : `${trimmed}/v1/models`
  const r = await fetch(url, {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    signal,
  })
  if (!r.ok) throw new Error(`compat listing ${r.status}`)
  const text = await readBounded(r, url, signal)
  const body = JSON.parse(text) as { data: unknown }
  if (!Array.isArray(body.data)) throw new Error('compat listing: no data array')
  return readCompatRows(body.data)
}

async function readBounded(r: Response, url: string, signal: AbortSignal): Promise<string> {
  if (r.body === null) return ''
  const declared = Number(r.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > MAX_LISTING_BYTES) {
    await r.body.cancel()
    throw new Error(`${url}: response larger than ${MAX_LISTING_BYTES} bytes`)
  }
  const reader = r.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_LISTING_BYTES) throw new Error(`${url}: body too large`)
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const buf = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength }
  return new TextDecoder().decode(buf)
}

function readNativeRows(rows: readonly unknown[]): LmStudioLoadedModel[] {
  const out: LmStudioLoadedModel[] = []
  for (const raw of rows) {
    const row = readModelMetadata(raw)
    if (row !== undefined) out.push(row)
  }
  return out
}

function readCompatRows(rows: readonly unknown[]): LmStudioLoadedModel[] {
  const out: LmStudioLoadedModel[] = []
  for (const raw of rows) {
    const row = readModelMetadata(raw)
    if (row !== undefined) out.push(row)
  }
  return out
}

function readModelMetadata(raw: unknown): LmStudioLoadedModel | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const e = raw as Record<string, unknown>
  if (typeof e.id !== 'string' || e.id.length === 0) return undefined
  const name = readName(e)
  const contextWindow = readContextWindow(e)
  const maxTokens = readMaxTokens(e)
  const state = readState(e)
  const vision = readVision(e)
  const thinking = readThinking(e)
  return {
    id: e.id,
    ...name === undefined ? {} : { name },
    ...contextWindow === undefined ? {} : { contextWindow },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...state === undefined ? {} : { state },
    ...vision === undefined ? {} : { vision },
    ...thinking === undefined ? {} : { thinking },
  }
}

function readName(e: Record<string, unknown>): string | undefined {
  const candidates = [e.display_name, e.name]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c
  }
  return undefined
}

function readContextWindow(e: Record<string, unknown>): number | undefined {
  const loaded = e.state === 'loaded' ? positiveInt(e.loaded_context_length) : undefined
  if (loaded !== undefined) return loaded
  const meta = typeof e.meta === 'object' && e.meta !== null
    ? (e.meta as Record<string, unknown>)
    : undefined
  const candidates = [
    e.max_context_length,
    e.context_length,
    e.max_model_len,
    e.context_window,
    e.n_ctx,
    meta?.n_ctx_train,
  ]
  for (const c of candidates) {
    const v = positiveInt(c)
    if (v !== undefined) return v
  }
  return undefined
}

function readMaxTokens(e: Record<string, unknown>): number | undefined {
  const candidates = [e.max_output_tokens, e.max_completion_tokens, e.max_tokens]
  for (const c of candidates) {
    const v = positiveInt(c)
    if (v !== undefined) return v
  }
  return undefined
}

function readState(e: Record<string, unknown>): 'loaded' | 'not-loaded' | undefined {
  return e.state === 'loaded' || e.state === 'not-loaded' ? e.state : undefined
}

function readVision(e: Record<string, unknown>): boolean | undefined {
  if (typeof e.vision === 'boolean') return e.vision
  if (e.type === 'vlm') return true
  if (e.type === 'llm') return false
  if (typeof e.capabilities === 'object' && e.capabilities !== null) {
    const cap = (e.capabilities as Record<string, unknown>).vision
    if (typeof cap === 'boolean') return cap
  }
  for (const field of [e.input_modalities, e.modalities]) {
    if (Array.isArray(field) && field.includes('image')) return true
  }
  return undefined
}

function readThinking(e: Record<string, unknown>): boolean | undefined {
  if (typeof e.capabilities === 'object' && e.capabilities !== null) {
    const cap = (e.capabilities as Record<string, unknown>).thinking
    if (typeof cap === 'boolean') return cap
  }
  return undefined
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined
}