import type { AuthZenClient } from "../authzen/client.js";
import { log } from "../log.js";
import { authorizationDenial, mappingError, pdpError } from "./errors.js";
import { resolveMapping } from "./resolver.js";
import type { AuthZenMapping } from "./types.js";

export interface EnforceOptions {
  /**
   * The token claim that carries the subject identity ({{COAZMCP}} "The
   * Subject-Identity Claim"). `sub` by convention; a deployment MAY designate an
   * on-behalf-of claim so that `subject.id` carries the human user rather than
   * the agent.
   */
  subjectIdentityClaim: string;
  /**
   * This server's own resource identifier, used to narrow a multi-valued `aud`
   * claim to a single server-identifying value ({{COAZMCP}} "Default Mappings").
   */
  serverResourceId?: string;
}

/** Resolve a possibly-array `aud`-derived id to a single server-identifying string. */
function narrowResourceId(id: unknown, opts: EnforceOptions): unknown {
  if (!Array.isArray(id)) return id;
  if (opts.serverResourceId && id.includes(opts.serverResourceId)) {
    return opts.serverResourceId;
  }
  if (id.length === 1) return id[0];
  throw mappingError(
    "resource.id resolved to multiple values; cannot identify a single server (RFC 8707)",
  );
}

export async function enforceMapping(
  mapping: AuthZenMapping,
  defaultActionName: string,
  params: Record<string, unknown>,
  tokenClaims: Record<string, unknown>,
  pdpClient: AuthZenClient,
  opts: EnforceOptions,
): Promise<void> {
  log("COAZ", `mapping for ${defaultActionName}`, mapping);

  // Step 4: resolve literals and expressions. A resolution failure throws a
  // mapping error from the resolver.
  const resolved = resolveMapping(mapping, params, tokenClaims);

  // Step 5: verify the trust-anchored subject identity ({{COAZMCP}} "PEP
  // Behavior"). `subject.id` MUST be present and MUST equal the subject-identity
  // claim in the validated token; otherwise it is a mapping error.
  const subjectId = resolved.subject.id;
  if (subjectId === undefined || subjectId === null) {
    throw mappingError("subject.id is required but resolved to absent");
  }
  if (resolved.subject.type === undefined || resolved.subject.type === null) {
    resolved.subject.type = "identity"; // profile default when omitted
  }
  const expectedId = tokenClaims[opts.subjectIdentityClaim];
  if (subjectId !== expectedId) {
    throw mappingError(
      `subject.id '${String(subjectId)}' does not match the verified subject-identity claim '${opts.subjectIdentityClaim}'`,
    );
  }

  // Step 6: construct and send the Access Evaluations request.
  let response;
  try {
    response = await pdpClient.evaluations({
      subject: resolved.subject,
      context: resolved.context,
      evaluations: resolved.evaluations.map((entry) => ({
        action: entry.action ?? { name: defaultActionName },
        resource: {
          ...entry.resource,
          id: narrowResourceId(entry.resource.id, opts),
        },
      })),
    });
  } catch (err) {
    throw pdpError(
      `PDP communication error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const decisions = response.evaluations.map((e) => e.decision);
  log("COAZ", `decisions for ${defaultActionName}: [${decisions.join(", ")}]`);

  // Step 7: fail closed unless every evaluation is a permit.
  const denied = response.evaluations.find((e) => !e.decision);
  if (denied) {
    throw authorizationDenial(denied.context?.reason ?? "Access denied");
  }
}
