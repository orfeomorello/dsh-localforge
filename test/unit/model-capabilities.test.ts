import { describe, it, expect } from 'vitest'
import { modelExposesReasoning, modelSupportsVision } from '../../src/config/model-capabilities.ts'

describe('modelSupportsVision', () => {
  it('lets the explicit override win over discovery', () => {
    expect(modelSupportsVision({ vision: false }, { vision: true })).toBe(false)
    expect(modelSupportsVision({ vision: true }, { vision: false })).toBe(true)
  })

  it('uses the discovered capability when no override exists', () => {
    expect(modelSupportsVision(undefined, { vision: false })).toBe(false)
    expect(modelSupportsVision(undefined, { vision: true })).toBe(true)
  })

  it('stays permissive when neither source reports a capability', () => {
    expect(modelSupportsVision(undefined, undefined)).toBe(true)
    expect(modelSupportsVision(undefined, {})).toBe(true)
  })
})

describe('modelExposesReasoning', () => {
  it('disables controls when reasoningStyle is none', () => {
    expect(modelExposesReasoning('gemma-4-26b', { reasoningStyle: 'none' }, { thinking: true })).toBe(false)
  })

  it('lets explicit reasoning overrides win over discovery', () => {
    expect(modelExposesReasoning('plain-model', { enableThinking: true }, { thinking: false })).toBe(true)
    expect(modelExposesReasoning('plain-model', { reasoningBudget: 2048 }, { thinking: false })).toBe(true)
    expect(modelExposesReasoning('plain-model', { reasoningStyle: 'think_budget' }, { thinking: false })).toBe(true)
  })

  it('prefers discovered capabilities.thinking over the model-id heuristic', () => {
    expect(modelExposesReasoning('gemma-4-26b-a4b-ternary-ov', undefined, { thinking: false })).toBe(false)
    expect(modelExposesReasoning('custom-model', undefined, { thinking: true })).toBe(true)
  })

  it('falls back to the model-id heuristic when discovery does not report thinking', () => {
    expect(modelExposesReasoning('gemma-4-26b-a4b-ternary-ov', undefined, undefined)).toBe(true)
    expect(modelExposesReasoning('llama-3.1-8b', undefined, {})).toBe(false)
  })
})
