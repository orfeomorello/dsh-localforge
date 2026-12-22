/**
 * Model capability resolution shared by both LocalForge adapters.
 *
 * LM Studio's native `/api/v0/models` listing reports `type: 'llm' | 'vlm'`,
 * which the discovery layer maps to `vision: boolean`. `resolveModel()` has
 * always used that hint, but request serialization must use the same policy:
 * otherwise a text-only model is advertised as text-only to the harness while
 * the wire request still carries `image_url` / `image` blocks.
 *
 * Precedence:
 *  1. the user's `models[].vision` override, when present;
 *  2. the discovered capability;
 *  3. permissive default (`true`) — a server without the native endpoint must
 *     keep its historical behavior.
 */
import { isThinkingCapableModel } from "../lifecycle/reasoning.js";
/** True when the model can receive image content. */
export function modelSupportsVision(override, discovered) {
    return (override?.vision ?? discovered?.vision) !== false;
}
/**
 * True when the model should advertise selectable reasoning/thinking controls.
 *
 * Precedence:
 *  1. explicit `reasoningStyle: 'none'` disables controls;
 *  2. any explicit reasoning override (`reasoningBudget`, `reasoningStyle`,
 *     `enableThinking`) enables controls;
 *  3. server-reported `capabilities.thinking` from listing discovery;
 *  4. model-id heuristic (`isThinkingCapableModel`).
 */
export function modelExposesReasoning(modelId, override, discovered) {
    if (override?.reasoningStyle === 'none')
        return false;
    if (override?.reasoningBudget !== undefined
        || override?.reasoningStyle !== undefined
        || override?.enableThinking !== undefined) {
        return true;
    }
    if (discovered?.thinking !== undefined)
        return discovered.thinking;
    return isThinkingCapableModel(modelId);
}
