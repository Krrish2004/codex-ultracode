import { resolveBackendOptions } from "./options.js";
import { WorkflowInputError } from "../errors.js";
import type { WorkflowAgentOptions, WorkflowAgentRunner, WorkflowRunnerResolver } from "../types.js";
import { buildModelIndex, resolveProviderName, type ProviderDef, type ProvidersConfig } from "./config.js";

/**
 * How the resolver actually builds runners. Injected so this module stays backend-agnostic and
 * unit-testable: the CLI supplies factories that close over its `buildAgentRunner` + flags, while
 * tests supply fakes that just record which provider/model was requested.
 */
export interface ProviderRunnerFactories {
  /** Build a runner for a resolved provider with an effective model (the id actually sent to the backend). */
  forProvider(name: string, def: ProviderDef, effectiveModel: string | undefined): WorkflowAgentRunner;
}

export interface RunnerResolverOptions {
  /** Run-level default provider name (CLI `--provider`), used when an agent specifies none. */
  defaultProvider?: string;
  /** Source label for error messages (typically the config path). */
  source?: string;
}

/**
 * Build the per-agent {@link WorkflowRunnerResolver} that implements provider/model routing:
 *
 *   1. `agent({provider})`  → that provider (an explicit `model` overrides the provider's model)
 *   2. `agent({model})`     → the provider that serves that model (model is sent to the backend)
 *   3. run default          → `--provider`, then `config.default` (an unmatched model is ignored)
 *
 * A call that resolves to none of these throws. Built runners are cached per `provider\0model`, so
 * repeated calls reuse one backend instance. Unknown provider / ambiguous model also throw — the
 * runtime calls this after the journal cache check, so the throw hard-fails the run rather than
 * turning into a retryable `null`.
 */
export function buildRunnerResolver(
  config: ProvidersConfig,
  factories: ProviderRunnerFactories,
  options: RunnerResolverOptions = {},
): WorkflowRunnerResolver {
  const source = options.source ?? "provider config";
  const modelIndex = buildModelIndex(config);
  const cache = new Map<string, WorkflowAgentRunner>();

  // `name` always comes from resolveProviderName, which guarantees it is a real provider.
  const defOf = (name: string): ProviderDef => config.providers[name] as ProviderDef;

  const runnerFor = (name: string, effectiveModel: string | undefined): WorkflowAgentRunner => {
    const key = `${name}\0${effectiveModel ?? ""}`;
    let runner = cache.get(key);
    if (!runner) {
      runner = factories.forProvider(name, defOf(name), effectiveModel);
      cache.set(key, runner);
    }
    return runner;
  };

  // Validate the run-level default once, before any agent runs, so a typo fails fast and clearly.
  if (options.defaultProvider) resolveProviderName(config, options.defaultProvider, source);

  const route = (agentOptions: WorkflowAgentOptions) => {
    const provider = agentOptions.provider?.trim();
    const model = agentOptions.model?.trim();

    // 1. Explicit provider; an explicit model overrides the provider's default model.
    if (provider) {
      const name = resolveProviderName(config, provider, source);
      return { name, model: model || defOf(name).model };
    }

    // 2. Route by model when it maps to a provider; the requested model is sent to the backend.
    if (model) {
      const candidates = modelIndex.get(model);
      if (candidates && candidates.length > 0) {
        // Disambiguation precedence matches the documented default chain: --provider outranks
        // config.default.
        const runDefaultName = options.defaultProvider ? resolveProviderName(config, options.defaultProvider, source) : undefined;
        const configDefaultName = config.default ? resolveProviderName(config, config.default, source) : undefined;
        let name: string;
        if (candidates.length === 1) name = candidates[0] as string;
        else if (runDefaultName && candidates.includes(runDefaultName)) name = runDefaultName;
        else if (configDefaultName && candidates.includes(configDefaultName)) name = configDefaultName;
        else {
          throw new WorkflowInputError(
            `model "${model}" is served by multiple providers (${candidates.join(", ")}); set agent({provider}) to disambiguate`,
          );
        }
        return { name, model };
      }
      // No match: fall through — an unrecognized model is ignored (Claude-workflow portability).
    }

    // 3. Run-level default (CLI --provider), then config.default. The (unmatched) model is ignored here.
    if (options.defaultProvider) {
      const name = resolveProviderName(config, options.defaultProvider, source);
      return { name, model: defOf(name).model };
    }
    if (config.default) {
      const name = resolveProviderName(config, config.default, source);
      return { name, model: defOf(name).model };
    }

    // 4. Nothing resolved — the agent named neither a provider nor a routing model, and no default exists.
    throw new WorkflowInputError(
      `agent did not resolve to a provider: set agent({provider}) / agent({model}), pass --provider, or add a \`default\` to ${source}`,
    );
  };

  const resolve: WorkflowRunnerResolver = (agentOptions) => {
    const { name, model } = route(agentOptions);
    return runnerFor(name, model);
  };
  resolve.resolveOptions = (agentOptions, choice) => {
    // Select the provider first. Changing models must never change an agent's permissions.
    const { name, model } = route(agentOptions);
    const def = defOf(name);
    return resolveBackendOptions({ ...agentOptions, provider: name }, def.backend, model, def.reasoning ?? def.thinking, choice);
  };
  return resolve;
}
