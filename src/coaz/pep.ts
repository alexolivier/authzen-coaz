import type { AuthZenClient } from "../authzen/client.js";
import type {
  AuthZenObject,
  Decision,
  EvaluationRequest,
} from "../authzen/types.js";
import { log, warn } from "../log.js";
import { authorizationDenial, mappingError, pdpError } from "./errors.js";
import {
  expressionOf,
  resolveMapping,
  type InputVariables,
  type ResolvedRequest,
} from "./resolver.js";
import type { ParsedMapping, Template } from "./types.js";

export interface EnforceOptions {
  /**
   * The claim that carries the subject identity ({{COAZMCP}} 3.1). `sub` by
   * convention; a deployment MAY designate an on-behalf-of claim so that
   * `subject.id` carries the human user rather than the agent, in which case
   * every use of `$token.sub` in this binding is read as `$token.<claim>`.
   */
  subjectIdentityClaim: string;
  /**
   * This server's own resource identifier per [RFC8707], used to select the
   * single server-identifying member of a multi-valued `aud` ({{COAZMCP}} 7).
   */
  serverResourceId?: string;
}

/**
 * Recognise a mapping's `subject.id` as a reference to the subject-identity
 * claim. Where it is, the resolved value is verified against the validated
 * token; where it is not, the mapping has overridden the subject identity from
 * a source the PEP cannot verify ({{COAZMCP}} 8, 9).
 */
function isSubjectIdentityExpression(value: unknown, claim: string): boolean {
  const expr = expressionOf(value)?.replace(/\s+/g, "");
  if (expr === undefined) return false;
  return (
    expr === `token.${claim}` ||
    expr === `token.?${claim}` ||
    expr === `token['${claim}']` ||
    expr === `token["${claim}"]`
  );
}

/**
 * Step 5 of {{COAZMCP}} 9 — anchor the subject identity.
 *
 * `subject.id` is this binding's trust-anchored field, enforced by verification
 * ({{COAZFW}} 2.9): where a mapping sets it to the subject-identity claim, its
 * resolved value MUST equal that claim in the validated token, and a mismatch
 * is a mapping error. Where a mapping omits it, the PEP substitutes the claim;
 * where a mapping sources it from elsewhere, the PEP cannot verify it and warns.
 */
function anchorSubject(
  declared: Template | undefined,
  resolved: AuthZenObject | undefined,
  claims: Record<string, unknown>,
  opts: EnforceOptions,
): AuthZenObject {
  const claim = opts.subjectIdentityClaim;
  const claimValue = claims[claim];
  const subject: AuthZenObject = { ...resolved };

  if (subject.id === undefined || subject.id === null) {
    // A mapping that omits `subject` or `subject.id` gets the default subject
    // identifier, so every request still carries a token-anchored subject.
    if (typeof claimValue !== "string" || claimValue === "") {
      throw mappingError(
        `the mapping omits subject.id and the validated access token carries no '${claim}' claim to supply it`,
      );
    }
    subject.id = claimValue;
  } else if (isSubjectIdentityExpression(declared?.id, claim)) {
    if (subject.id !== claimValue) {
      throw mappingError(
        `subject.id '${String(subject.id)}' does not equal the '${claim}' claim of the validated access token`,
      );
    }
  } else {
    warn(
      "COAZ",
      `subject.id is set from a source the PEP cannot verify against the '${claim}' claim; the subject identity is asserted by the mapping author, not anchored to the token`,
    );
  }

  if (typeof subject.id !== "string") {
    throw mappingError(`subject.id must resolve to a string, got ${typeof subject.id}`);
  }
  // A mapping MAY shape the rest of the subject; where it omits `subject.type`
  // the PEP supplies `identity`. Every subject attribute other than the
  // verified `subject.id` is untrusted input to the PDP ({{COAZMCP}} 8, 11.4).
  if (subject.type === undefined || subject.type === null) subject.type = "identity";

  return subject;
}

/**
 * Reduce a resolved `resource.id` to the single string [AUTHZEN] requires.
 *
 * Server-scoped default mappings set it to `$token.aud`, which [RFC7519]
 * permits to be an array; the PEP MUST select the single member identifying
 * this server, and failing to resolve exactly one is a mapping error
 * ({{COAZMCP}} 7).
 */
function narrowResourceId(
  resource: AuthZenObject | undefined,
  opts: EnforceOptions,
): void {
  const id = resource?.id;
  if (!resource || id === undefined || !Array.isArray(id)) return;

  if (opts.serverResourceId && id.includes(opts.serverResourceId)) {
    resource.id = opts.serverResourceId;
    return;
  }
  if (id.length === 1 && typeof id[0] === "string") {
    resource.id = id[0];
    return;
  }
  throw mappingError(
    `resource.id resolved to ${id.length} values and none identifies this server; it must be a single string`,
  );
}

/**
 * [AUTHZEN] defines no standard key for a denial reason, so the PEP MUST NOT
 * assume a specific field name ({{COAZMCP}} 10.2). It surfaces the first string
 * the decision context happens to carry, and nothing more.
 */
function denialMessage(context: unknown): string {
  if (context !== null && typeof context === "object" && !Array.isArray(context)) {
    const reason = Object.values(context).find(
      (value) => typeof value === "string" && value !== "",
    );
    if (typeof reason === "string") return `Access denied: ${reason}`;
  }
  return "Access denied";
}

/**
 * Steps 3 through 7 of the PEP behavior required by {{COAZMCP}} 9. Steps 1 and
 * 2 — the pass-through check and mapping selection — need the JSON-RPC method
 * and happen at the transport layer, which then calls this with the selected
 * mapping.
 *
 * Returns normally when every decision is a permit; otherwise throws a
 * {@link CoazError} carrying the JSON-RPC code for its category. There is no
 * path that permits an operation without an explicit permit for every decision
 * requested ({{COAZFW}} 3).
 */
export async function enforceMapping(
  mapping: ParsedMapping,
  vars: InputVariables,
  pdp: AuthZenClient,
  opts: EnforceOptions,
): Promise<void> {
  log("COAZ", `mapping (${mapping.envelope} envelope)`, { [mapping.envelope]: mapping.body });

  // Step 4: resolve the mapping — literals verbatim, `$`-prefixed values by
  // evaluating the CEL expression. A failure throws a mapping error.
  const resolved: ResolvedRequest = resolveMapping(mapping, vars);

  // Step 5: anchor the subject identity.
  resolved.request.subject = anchorSubject(
    mapping.body.subject,
    resolved.request.subject,
    vars.token,
    opts,
  );

  narrowResourceId(resolved.request.resource, opts);
  if (resolved.envelope === "evaluations") {
    for (const entry of resolved.request.evaluations) {
      narrowResourceId(entry.resource, opts);
    }
  }

  // Step 6: send the request to the API named by the mapping's envelope.
  let decisions: Decision[];
  try {
    decisions =
      resolved.envelope === "evaluation"
        ? await pdp.evaluation(resolved.request as EvaluationRequest)
        : await pdp.evaluations(resolved.request);
  } catch (err) {
    throw pdpError(
      `Authorization service unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  log("COAZ", `decisions: [${decisions.map((d) => d.decision).join(", ")}]`);

  // Step 7: allow only if every decision is a permit.
  const denied = decisions.find((d) => !d.decision);
  if (denied) throw authorizationDenial(denialMessage(denied.context));
}
