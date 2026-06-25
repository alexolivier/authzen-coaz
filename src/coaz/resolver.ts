import { Environment, Optional } from "@marcbachmann/cel-js";
import { mappingError } from "./errors.js";
import type { AuthZenMapping } from "./types.js";

interface ResolverContext {
  params: Record<string, unknown>;
  token: Record<string, unknown>;
}

/**
 * A single CEL environment, reused across evaluations.
 *
 * `enableOptionalTypes` turns on CEL optional selection (the `.?` operator),
 * which is how the MCP profile populates OPTIONAL fields from claims/params
 * that may be absent ({{COAZMCP}} "Expressions and Literals"). An optional that
 * has no value resolves to {@link ABSENT}, causing its field to be omitted.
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

function evaluateExpression(
  expr: string,
  context: ResolverContext,
): unknown | typeof ABSENT {
  let result: unknown;
  try {
    result = env.evaluate(expr, context as unknown as Record<string, unknown>);
  } catch (err) {
    // A failed evaluation — e.g. selecting a missing key without `.?` — is a
    // mapping error: the PEP cannot construct a valid request.
    throw mappingError(
      `expression '$${expr}' failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
    );
  }

  if (result instanceof Optional) {
    return result.hasValue() ? normalize(result.value()) : ABSENT;
  }
  return normalize(result);
}

/**
 * Resolve a single mapping leaf, applying the profile's literal/expression
 * discriminator ({{COAZMCP}} "Expressions and Literals"):
 *
 * - a string beginning with a single `$` is a CEL expression;
 * - a string beginning with `$$` is a literal whose leading `$` was doubled;
 * - any other value is a literal, used verbatim.
 */
function resolveLeaf(
  value: unknown,
  context: ResolverContext,
): unknown | typeof ABSENT {
  if (typeof value === "string") {
    if (value.startsWith("$$")) return value.slice(1); // escaped literal "$..."
    if (value.startsWith("$")) return evaluateExpression(value.slice(1), context);
    return value; // bare literal string
  }
  return value; // number, boolean, null, or array literal
}

function resolveValue(
  value: unknown,
  context: ResolverContext,
): unknown | typeof ABSENT {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const resolved = resolveValue(v, context);
      if (resolved !== ABSENT) out[k] = resolved; // omit absent fields
    }
    return out;
  }
  return resolveLeaf(value, context);
}

export interface ResolvedEvaluation {
  action?: Record<string, unknown>;
  resource: Record<string, unknown>;
}

export interface ResolvedMapping {
  subject: Record<string, unknown>;
  context?: Record<string, unknown>;
  evaluations: ResolvedEvaluation[];
}

export function resolveMapping(
  mapping: AuthZenMapping,
  params: Record<string, unknown>,
  tokenClaims: Record<string, unknown>,
): ResolvedMapping {
  const ctx: ResolverContext = { params, token: tokenClaims };
  const subject = resolveValue(mapping.subject, ctx);
  return {
    subject: (subject === ABSENT ? {} : subject) as Record<string, unknown>,
    context: mapping.context
      ? (resolveValue(mapping.context, ctx) as Record<string, unknown>)
      : undefined,
    evaluations: mapping.evaluations.map((entry) => ({
      action: entry.action
        ? (resolveValue(entry.action, ctx) as Record<string, unknown>)
        : undefined,
      resource: resolveValue(entry.resource, ctx) as Record<string, unknown>,
    })),
  };
}
