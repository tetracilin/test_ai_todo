import type { AdapterExecutionContext, AdapterExecutionResult, ServerAdapterModule } from "../types.js";

export const FACTORY_IMPORT_ADAPTER_TYPE = "factory_import";

/**
 * A `factory_import` agent only holds runs that happened outside Paperclip
 * (see `POST /api/agents/:id/imported-runs`). It is never woken, so a run that
 * reaches execute is an error.
 */
export async function execute(_ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: "The factory_import adapter only holds imported runs and cannot be woken.",
    errorCode: "factory_import_not_invokable",
  };
}

export const factoryImportAdapter: ServerAdapterModule = {
  type: FACTORY_IMPORT_ADAPTER_TYPE,
  execute,
  testEnvironment: async () => ({
    adapterType: FACTORY_IMPORT_ADAPTER_TYPE,
    status: "pass",
    checks: [],
    testedAt: new Date().toISOString(),
  }),
  models: [],
  agentConfigurationDoc: `# factory_import agent configuration

Adapter: factory_import

Holds runs imported from outside Paperclip (factory workers, reviewer, coder).
It has no configuration and is never woken. Post finished runs to
POST /api/agents/:id/imported-runs.
`,
};
