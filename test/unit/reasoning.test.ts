import { describe, it, expect } from 'vitest'
import {
  applyReasoningBudget,
  effortToBudget,
  isThinkingCapableModel,
  supportsReasoningEffort,
  supportsThinkBudget,
} from '../../src/lifecycle/reasoning.ts'
import type { WireRequest } from '../../src/types/wire.ts'

const base: WireRequest = {
  model: 'qwen/qwen3-8b',
  messages: [],
  stream: true,
  stream_options: { include_usage: true },
}

describe('supportsReasoningEffort', () => {
  it('matches qwen3', () => {
    expect(supportsReasoningEffort('qwen/qwen3-8b')).toBe(true)
  })
  it('matches gpt-oss', () => {
    expect(supportsReasoningEffort('openai/gpt-oss-20b')).toBe(true)
  })
  it('does not match llama', () => {
    expect(supportsReasoningEffort('meta/llama-3.1-8b')).toBe(false)
  })
})

describe('applyReasoningBudget', () => {
  it('sets reasoning_effort for effort-aware models', () => {
    const out = applyReasoningBudget(base, 4096)
    expect(out.reasoning_effort).toBe('medium')
  })
  it('maps low budget to low effort', () => {
    expect(applyReasoningBudget(base, 1000).reasoning_effort).toBe('low')
  })
  it('maps high budget to high effort', () => {
    expect(applyReasoningBudget(base, 16_000).reasoning_effort).toBe('high')
  })
  it('appends a system reminder for non-effort-aware models', () => {
    const req: WireRequest = { ...base, model: 'meta/llama-3.1-8b' }
    const out = applyReasoningBudget(req, 2048)
    expect(out.reasoning_effort).toBeUndefined()
    expect(out.messages.length).toBe(1)
    const sys = out.messages[0]
    expect(sys?.role).toBe('system')
    if (sys?.role === 'system') {
      expect(sys.content).toContain('2048')
    }
  })
  it('ignores zero or negative budgets', () => {
    expect(applyReasoningBudget(base, 0)).toBe(base)
    expect(applyReasoningBudget(base, -10)).toBe(base)
  })
  it('ignores undefined budget', () => {
    expect(applyReasoningBudget(base, undefined)).toBe(base)
  })
})

describe('gemma4 & extended reasoning controls', () => {
  it('detects think_budget and thinking-capable models', () => {
    expect(supportsThinkBudget('gemma-4-26b-a4b-ternary-ov')).toBe(true)
    expect(supportsThinkBudget('meta/llama-3.1-8b')).toBe(false)
    expect(isThinkingCapableModel('gemma-4-26b-a4b-ternary-ov')).toBe(true)
    expect(isThinkingCapableModel('qwen/qwen3-8b')).toBe(true)
    expect(isThinkingCapableModel('meta/llama-3.1-8b')).toBe(false)
  })

  it('maps effort levels to numeric budgets', () => {
    expect(effortToBudget('none')).toBe(0)
    expect(effortToBudget('off')).toBe(0)
    expect(effortToBudget('low')).toBe(1024)
    expect(effortToBudget('medium')).toBe(4096)
    expect(effortToBudget('high')).toBe(16384)
  })

  it('uses think_budget for gemma-4 without appending a trailing system message', () => {
    const req: WireRequest = {
      ...base,
      model: 'gemma-4-26b-a4b-ternary-ov',
      messages: [{ role: 'user', content: 'hi' }],
    }
    const out = applyReasoningBudget(req, 4096)
    expect(out.think_budget).toBe(4096)
    expect(out.reasoning_effort).toBeUndefined()
    expect(out.messages).toEqual(req.messages)
  })

  it('maps reasoningEffort to think_budget on gemma-4 and reasoning_effort on qwen3', () => {
    const gemmaReq: WireRequest = { ...base, model: 'gemma-4-26b-a4b-ternary-ov' }
    const gemmaOut = applyReasoningBudget(gemmaReq, undefined, { reasoningEffort: 'low' })
    expect(gemmaOut.think_budget).toBe(1024)

    const qwenOut = applyReasoningBudget(base, undefined, { reasoningEffort: 'high' })
    expect(qwenOut.reasoning_effort).toBe('high')
  })

  it('disables thinking when enableThinking is false or reasoningEffort is none', () => {
    const gemmaReq: WireRequest = { ...base, model: 'gemma-4-26b-a4b-ternary-ov' }
    const gOut = applyReasoningBudget(gemmaReq, 4096, { enableThinking: false })
    expect(gOut.enable_thinking).toBe(false)
    expect(gOut.think_budget).toBeUndefined()

    const qOut = applyReasoningBudget(base, 4096, { reasoningEffort: 'none' })
    expect(qOut.enable_thinking).toBe(false)
    expect(qOut.reasoning_effort).toBe('none')
  })

  it('respects explicit reasoningStyle overrides', () => {
    const req: WireRequest = { ...base, model: 'custom-model' }
    expect(applyReasoningBudget(req, 2048, { style: 'think_budget' }).think_budget).toBe(2048)
    expect(applyReasoningBudget(req, 2048, { style: 'effort' }).reasoning_effort).toBe('low')
    expect(applyReasoningBudget(req, 2048, { style: 'none' })).toEqual(req)
  })

  it('merges prompt reminder into leading system message when present', () => {
    const req: WireRequest = {
      ...base,
      model: 'meta/llama-3.1-8b',
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Hi' },
      ],
    }
    const out = applyReasoningBudget(req, 2048, { style: 'prompt' })
    expect(out.messages.length).toBe(2)
    expect(out.messages[0]?.role).toBe('system')
    if (out.messages[0]?.role === 'system') {
      expect(out.messages[0].content).toContain('Be helpful.')
      expect(out.messages[0].content).toContain('2048')
    }
    expect(out.messages[1]).toEqual({ role: 'user', content: 'Hi' })
  })
})