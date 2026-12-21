/**
 * Reasoning budget control for thinking-capable models.
 *
 * Three paths:
 *
 *  1. If the model supports `reasoning_effort` (Qwen3, GPT-OSS, DeepSeek-R1,
 *     QwQ, o-series), the budget or effort is mapped to `low` / `medium` /
 *     `high` / `none` and set on the request body.
 *  2. If the model supports `think_budget` / `enable_thinking` (Gemma 4
 *     OpenVINO/llama-compatible servers), the numeric budget is sent directly
 *     as `think_budget` (or `enable_thinking: false` when disabled).
 *  3. Otherwise, the budget is communicated as a system reminder merged into
 *     the leading system message when present (so single-system-turn chat
 *     templates are not broken) or appended as a system message when absent.
 */

import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import type { ReasoningStyle } from '../config/schema.ts'
import type { WireRequest } from '../types/wire.ts'

/** Model id patterns that accept `reasoning_effort` natively. */
const EFFORT_AWARE_PATTERNS: ReadonlyArray<RegExp> = [
  /qwen3/i,
  /gpt-oss/i,
  /deepseek-r1/i,
  /deepseek-reasoner/i,
  /qwq/i,
  /\bo[1-9]\b/i,
]

/** Model id patterns that accept `think_budget` / `enable_thinking` natively. */
const THINK_BUDGET_PATTERNS: ReadonlyArray<RegExp> = [
  /gemma-?4/i,
]

export const EFFORT_TO_BUDGET = {
  low: 1_024,
  medium: 4_096,
  high: 16_384,
} as const

/** Selectable reasoning levels exposed for thinking-capable models. */
export const MODEL_REASONING_INFO: LlmModelReasoningInfo = {
  efforts: [
    { id: ReasoningEffortId('none'), name: 'Off' },
    { id: ReasoningEffortId('low'), name: 'Low' },
    { id: ReasoningEffortId('medium'), name: 'Medium' },
    { id: ReasoningEffortId('high'), name: 'High' },
  ],
}

export interface ReasoningControlOptions {
  style?: ReasoningStyle
  enableThinking?: boolean
  reasoningEffort?: string
}

/**
 * Map a numeric budget to one of the discrete `reasoning_effort` values.
 * The thresholds are arbitrary starting points; users can override.
 */
function budgetToEffort(budget: number): 'low' | 'medium' | 'high' {
  if (budget <= 2_048) return 'low'
  if (budget <= 8_192) return 'medium'
  return 'high'
}

/** Map a reasoning effort string to a numeric token budget (0 = disabled). */
export function effortToBudget(effort: string | undefined): number | undefined {
  if (effort === undefined) return undefined
  switch (effort.trim().toLowerCase()) {
    case 'none':
    case 'off':
      return 0
    case 'low':
      return EFFORT_TO_BUDGET.low
    case 'medium':
      return EFFORT_TO_BUDGET.medium
    case 'high':
      return EFFORT_TO_BUDGET.high
    default:
      return undefined
  }
}

/**
 * Detect whether a model id suggests native `reasoning_effort` support.
 */
export function supportsReasoningEffort(modelId: string): boolean {
  return EFFORT_AWARE_PATTERNS.some(p => p.test(modelId))
}

/**
 * Detect whether a model id suggests native `think_budget` / `enable_thinking` support.
 */
export function supportsThinkBudget(modelId: string): boolean {
  return THINK_BUDGET_PATTERNS.some(p => p.test(modelId))
}

/**
 * Detect whether a model id is known to support thinking/reasoning controls.
 */
export function isThinkingCapableModel(modelId: string): boolean {
  return supportsReasoningEffort(modelId) || supportsThinkBudget(modelId)
}

/**
 * Apply reasoning controls / budget to a wire request.
 *
 * @param body - the OpenAI chat-completions request body.
 * @param budget - the maximum reasoning tokens before the final answer.
 *   Zero or negative budgets are ignored unless `options` enables/disables thinking.
 * @param options - optional explicit style, enableThinking toggle, or reasoningEffort.
 * @returns the body with the reasoning controls applied (or unchanged).
 */
export function applyReasoningBudget(
  body: WireRequest,
  budget: number | undefined,
  options?: ReasoningControlOptions,
): WireRequest {
  if (
    (budget === undefined || budget <= 0)
    && options?.enableThinking === undefined
    && options?.reasoningEffort === undefined
  ) {
    return body
  }

  const effortNorm = options?.reasoningEffort?.trim().toLowerCase()
  const style: ReasoningStyle = options?.style ?? 'auto'

  if (options?.enableThinking === false || effortNorm === 'none' || effortNorm === 'off') {
    const useEffort = style === 'effort' || (style === 'auto' && supportsReasoningEffort(body.model))
    return {
      ...body,
      enable_thinking: false,
      ...useEffort ? { reasoning_effort: 'none' as const } : {},
    }
  }

  const nextBody: WireRequest = options?.enableThinking === true
    ? { ...body, enable_thinking: true }
    : body

  if (style === 'none') return nextBody

  const explicitEffort = effortNorm === 'low' || effortNorm === 'medium' || effortNorm === 'high'
    ? effortNorm
    : undefined
  const effectiveBudget = budget !== undefined && budget > 0
    ? budget
    : (explicitEffort !== undefined ? EFFORT_TO_BUDGET[explicitEffort] : undefined)

  if (style === 'effort' || (style === 'auto' && supportsReasoningEffort(body.model))) {
    if (explicitEffort !== undefined) {
      return { ...nextBody, reasoning_effort: explicitEffort }
    }
    if (effectiveBudget !== undefined) {
      return { ...nextBody, reasoning_effort: budgetToEffort(effectiveBudget) }
    }
    return nextBody
  }

  if (style === 'think_budget' || (style === 'auto' && supportsThinkBudget(body.model))) {
    if (effectiveBudget !== undefined) {
      return { ...nextBody, think_budget: effectiveBudget }
    }
    return nextBody
  }

  if (effectiveBudget === undefined) return nextBody

  const reminder = `Stop internal reasoning once you have used ${effectiveBudget} tokens of thought.`
    + ' Switch directly to producing the final answer.'
  const first = nextBody.messages[0]
  if (first?.role === 'system') {
    return {
      ...nextBody,
      messages: [
        { role: 'system', content: `${first.content}\n\n${reminder}` },
        ...nextBody.messages.slice(1),
      ],
    }
  }
  return {
    ...nextBody,
    messages: [
      ...nextBody.messages,
      { role: 'system', content: reminder },
    ],
  }
}
