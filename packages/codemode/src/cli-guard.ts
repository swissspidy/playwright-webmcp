import type { CodeModeOptions } from "./codemode.js";

export interface CliGuardOptions {
  readOnly?: boolean;
  denyConsequential?: boolean;
}

/**
 * Builds an `onToolCall` guard for the CLI MCP server from `--read-only` and
 * `--deny-consequential`. Returns `undefined` when neither flag is set.
 */
export function cliToolCallGuard(options: CliGuardOptions): CodeModeOptions["onToolCall"] | undefined {
  if (!options.readOnly && !options.denyConsequential) return undefined;
  return ({ name, tool }) => {
    if (options.denyConsequential && tool.annotations?.consequential) {
      return `Tool "${name}" is marked consequential and blocked by --deny-consequential`;
    }
    if (options.readOnly && (!tool.annotations?.readOnly || tool.annotations?.consequential)) {
      return `Tool "${name}" is not read-only and blocked by --read-only`;
    }
    return true;
  };
}
