import type { Tool, CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * A template for one of the AuthZEN request objects. Any leaf value MAY be an
 * expression rather than a literal ({{COAZFW}} 2.3), so leaves stay `unknown`
 * until the resolver has run.
 */
export type Template = Record<string, unknown>;

/** Template for an Access Evaluation request body ({{AUTHZEN}} 6). */
export interface EvaluationTemplate {
  subject?: Template;
  action: Template;
  resource: Template;
  context?: Template;
}

/**
 * One entry of an Access Evaluations request ({{AUTHZEN}} 7). `subject` is
 * deliberately absent: a declared mapping MUST NOT set a per-entry subject
 * ({{COAZMCP}} 8), and the PEP rejects one as a mapping error.
 */
export interface EvaluationsEntryTemplate {
  action?: Template;
  resource?: Template;
  context?: Template;
}

/** Template for an Access Evaluations request body ({{AUTHZEN}} 7). */
export interface EvaluationsTemplate {
  subject?: Template;
  action?: Template;
  resource?: Template;
  context?: Template;
  evaluations: EvaluationsEntryTemplate[];
}

/**
 * A COAZ mapping: a JSON object with exactly one top-level member — its
 * envelope — whose key names the AuthZEN API to call and whose value is a
 * template for that API's request body ({{COAZFW}} 2.3). This binding permits
 * both framework envelopes, `evaluation` and `evaluations` ({{COAZMCP}} 5).
 */
export type AuthZenMapping =
  | { evaluation: EvaluationTemplate; evaluations?: never }
  | { evaluations: EvaluationsTemplate; evaluation?: never };

/** A validated mapping, with its envelope hoisted out of the JSON shape. */
export type ParsedMapping =
  | { envelope: "evaluation"; body: EvaluationTemplate }
  | { envelope: "evaluations"; body: EvaluationsTemplate };

/**
 * An MCP tool. A tool declares a mapping by carrying `x-authzen-mapping` within
 * its `inputSchema`; the presence of that key is what marks the tool, and its
 * absence means the default `tools/call` mapping applies. There is no separate
 * marker field ({{COAZMCP}} 6).
 */
export type CoazTool = Tool & {
  inputSchema: Tool["inputSchema"] & {
    "x-authzen-mapping"?: AuthZenMapping;
  };
};

export interface RegisteredTool {
  definition: CoazTool;
  handler: (args: Record<string, unknown>) => Promise<CallToolResult>;
}
