import type { UIAdapterModule } from "../types";
import { parseFactoryImportStdoutLine } from "./parse-stdout";

// An imported-run agent has nothing to configure: it only holds runs posted to
// POST /api/agents/:id/imported-runs.
const NoConfigFields = () => null;

export const factoryImportUIAdapter: UIAdapterModule = {
  type: "factory_import",
  label: "Factory import",
  parseStdoutLine: parseFactoryImportStdoutLine,
  ConfigFields: NoConfigFields,
  buildAdapterConfig: () => ({}),
};
