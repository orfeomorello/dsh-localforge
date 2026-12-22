/**
 * Decode an SSE byte stream into event `data` payloads.
 *
 * Framing — chunk reassembly, UTF-8 across chunk boundaries, CRLF, BOM,
 * comment and non-data field skipping, multi-`data:` joining — is
 * delegated to `eventsource-parser`. This module keeps the OpenAI
 * protocol contract: the literal `[DONE]` payload is yielded as the
 * final value, and an EOF before it raises `LlmError('STREAM_CLOSED')`
 * because a truncated response cannot be trusted.
 */

import { EventSourceParserStream } from 'eventsource-parser/stream'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** The terminal payload OpenAI-compatible servers send after the last chunk. */
export const DONE = '[DONE]'

/**
 * Return true when `err` (or its `.cause` chain) is an undici/Node fetch
 * headers or body timeout error (e.g. `UND_ERR_BODY_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`).
 */
export function isFetchTimeoutError(err: unknown): boolean {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur !== null && typeof cur === 'object'; depth++) {
    const rec = cur as { code?: unknown; name?: unknown; cause?: unknown }
    if (
      rec.code === 'UND_ERR_BODY_TIMEOUT'
      || rec.code === 'UND_ERR_HEADERS_TIMEOUT'
      || rec.name === 'BodyTimeoutError'
      || rec.name === 'HeadersTimeoutError'
    ) {
      return true
    }
    cur = rec.cause
  }
  return false
}

/**
 * Tap a byte stream so every incoming chunk (including SSE `: keepalive`
 * comments) invokes `onActivity` before downstream parsing.
 */
export function tapStreamActivity(
  stream: ReadableStream<BufferSource>,
  onActivity?: () => void,
): ReadableStream<BufferSource> {
  if (onActivity === undefined) return stream
  return stream.pipeThrough(
    new TransformStream<BufferSource, BufferSource>({
      transform(chunk, controller) {
        onActivity()
        controller.enqueue(chunk)
      },
    }),
  )
}

/**
 * Parse an SSE byte stream into data payloads. Yields `[DONE]` as the final
 * value and returns; throws `LlmError('STREAM_CLOSED')` when the stream
 * ends without it (a truncated response that cannot be trusted).
 *
 * @param stream - raw SSE bytes; reads may split anywhere, including
 *   mid-UTF-8 sequence and mid-line.
 * @param onActivity - optional callback invoked on every raw stream chunk
 *   (including SSE comment keepalives) to reset idle watchdogs.
 * @returns each event's data payload in arrival order, the `[DONE]`
 *   sentinel last.
 */
export async function* parseSse(
  stream: ReadableStream<BufferSource>,
  onActivity?: () => void,
): AsyncGenerator<string> {
  const events = tapStreamActivity(stream, onActivity)
    .pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, BufferSource>)
    .pipeThrough(new EventSourceParserStream())
  for await (const { data } of events as unknown as AsyncIterable<{ data: string }>) {
    yield data
    if (data === DONE) return
  }
  throw new LlmError('SSE stream ended without [DONE]', 'STREAM_CLOSED')
}