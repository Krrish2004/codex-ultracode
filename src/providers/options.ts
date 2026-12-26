import { supportsEffort, type AgentChoice, type Effort } from "../agent-settings.js";
import { WorkflowInputError } from "../errors.js";
import type { WorkflowAgentOptions } from "../types.js";
import type { ProviderBackend } from "./config.js";

/** Apply Codex overrides after provider selection, keeping the original access limits. */
export function resolveBackendOptions(
  options: WorkflowAgentOptions,
  backend: ProviderBackend,
  providerModel: string | undefined,
  providerEffort: string | undefined,
  choice: AgentChoice,
): WorkflowAgentOptions {
  const { model: _hint, ...rest } = options;
  const model = (backend === "codex" ? choice.model : undefined) ?? providerModel;
  let effort = (backend === "codex" ? choice.effort : undefined) ?? options.effort ?? providerEffort;
  if (backend === "codex" && effort && (choice.model || choice.effort) && !supportsEffort(model, effort as Effort)) {
    throw new WorkflowInputError(`${model} does not support ${effort} effort.`);
  }
  if (backend === "pi" && (effort === "max" || effort === "ultra" || effort === "persistent")) effort = "xhigh";
  return { ...rest, ...(model && { model }), ...(effort && { effort }) };
}
