import { Environment, Optional } from "@marcbachmann/cel-js";
import { mappingError } from "./errors.js";
import type { EvaluationRequest, EvaluationsRequest } from "../authzen/types.js";
import type { ParsedMapping, Template } from "./types.js";

/** The input variables this binding exposes to expressions ({{COAZMCP}} 3). */
export interface InputVariables {
  /** The `params` object of the MCP JSON-RPC request being authorized. */
  params: Record<string, unknown>;
  /** The complete set of decoded claims of the validated access token. */
  token: Record<string, unknown>;
}

/**
 * An Access Evaluation request as resolved from a mapping. `subject` is
 * optional here because a mapping MAY omit it; the PEP completes and anchors it
 * before the request is sent ({{COAZMCP}} 8, 9).
 */
export type UnanchoredEvaluationRequest = Omit<EvaluationRequest, "subject"> & {
  subject?: EvaluationRequest["subject"];
};

/** A resolved mapping: the AuthZEN request, and the API its envelope names. */
export type ResolvedRequest =
  | { envelope: "evaluation"; request: UnanchoredEvaluationRequest }
  | { envelope: "evaluations"; request: EvaluationsRequest };

/**
 * A single CEL environment, reused across evaluations.
 *
 * `enableOptionalTypes` turns on CEL optional selection (the `.?` operator),
 * which is how a mapping populates an OPTIONAL field from a claim or parameter
 * that may be absent ({{COAZMCP}} 4). An optional with no value resolves to
 * {@link ABSENT} and its field is omitted from the constructed request, while
 * plain field selection on a missing key is an evaluation error.
 * `unlistedVariablesAreDyn` lets expressions reference `params` and `token`
 * without a static schema.
 */
const env = new Environment({
  enableOptionalTypes: true,
  unlistedVariablesAreDyn: true,
});

/** The COAZ "absent" value: a field whose expression yields this is omitted. */
const ABSENT = Symbol("coaz.absent");

/** CEL integers are bigint; normalise them so the request serialises as JSON. */
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
    return out;
  }
  return value;
}

/**
 * Apply this binding's literal/expression discriminator ({{COAZMCP}} 4): a
 * string whose first character is `$` is an expression and the text following
 * the `$` is the expression itself. Returns that text, or `undefined` when the
 * value is a literal — including a `$$`-escaped string, whose leading `$$`
 * denotes a single literal `$`.
 */
export function expressionOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.startsWith("$$")) return undefined;
  return value.startsWith("$") ? value.slice(1) : undefined;
}

function evaluateExpression(
  expr: string,
  vars: InputVariables,
): unknown | typeof ABSENT {
  let result: unknown;
  try {
    result = env.evaluate(expr, vars as unknown as Record<string, unknown>);
  } catch (err) {
    // A failed evaluation — e.g. selecting a missing key without `.?` — means
    // the PEP cannot construct a valid request: a mapping error.
    throw mappingError(
      `expression '$${expr}' failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
    );
  }

  if (result instanceof Optional) {
    return result.hasValue() ? normalize(result.value()) : ABSENT;
  }
  return normalize(result);
}

function resolveValue(
  value: unknown,
  vars: InputVariables,
): unknown | typeof ABSENT {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const resolved = resolveValue(v, vars);
      if (resolved !== ABSENT) out[k] = resolved; // absent fields are omitted
    }
    return out;
  }

  const expr = expressionOf(value);
  if (expr !== undefined) return evaluateExpression(expr, vars);
  if (typeof value === "string" && value.startsWith("$$")) return value.slice(1);
  return value; // literal: string, number, boolean, null, or list
}

function resolveTemplate(
  template: Template,
  vars: InputVariables,
): Record<string, unknown> {
  return resolveValue(template, vars) as Record<string, unknown>;
}

/**
 * A required field that resolved to absent or null leaves the request invalid,
 * which is a mapping error ({{COAZFW}} 2.6, {{COAZMCP}} 4).
 */
function requireField(
  obj: Record<string, unknown> | undefined,
  field: string,
  path: string,
): void {
  const value = obj?.[field];
  if (value === undefined || value === null) {
    throw mappingError(`${path}.${field} is required but resolved to absent or null`);
  }
}

export function resolveMapping(
  mapping: ParsedMapping,
  vars: InputVariables,
): ResolvedRequest {
  if (mapping.envelope === "evaluation") {
    const body = mapping.body;
    const request: UnanchoredEvaluationRequest = {
      ...(body.subject ? { subject: resolveTemplate(body.subject, vars) } : {}),
      action: resolveTemplate(body.action, vars),
      resource: resolveTemplate(body.resource, vars),
      ...(body.context ? { context: resolveTemplate(body.context, vars) } : {}),
    };

    requireField(request.action, "name", "evaluation.action");
    requireField(request.resource, "type", "evaluation.resource");
    return { envelope: "evaluation", request };
  }

  const body = mapping.body;
  const top = {
    ...(body.subject ? { subject: resolveTemplate(body.subject, vars) } : {}),
    ...(body.action ? { action: resolveTemplate(body.action, vars) } : {}),
    ...(body.resource ? { resource: resolveTemplate(body.resource, vars) } : {}),
    ...(body.context ? { context: resolveTemplate(body.context, vars) } : {}),
  };

  const evaluations = body.evaluations.map((entry) => ({
    ...(entry.action ? { action: resolveTemplate(entry.action, vars) } : {}),
    ...(entry.resource ? { resource: resolveTemplate(entry.resource, vars) } : {}),
    ...(entry.context ? { context: resolveTemplate(entry.context, vars) } : {}),
  }));

  // Per-entry fields override top-level defaults ({{AUTHZEN}} 7); the required
  // fields are checked against whichever applies to each decision.
  evaluations.forEach((entry, i) => {
    requireField(entry.action ?? top.action, "name", `evaluations.evaluations[${i}].action`);
    requireField(entry.resource ?? top.resource, "type", `evaluations.evaluations[${i}].resource`);
  });

  return { envelope: "evaluations", request: { ...top, evaluations } };
}
