import { mappingError } from "./errors.js";
import type {
  EvaluationTemplate,
  EvaluationsEntryTemplate,
  EvaluationsTemplate,
  ParsedMapping,
  Template,
} from "./types.js";

/**
 * Structural validation of a COAZ mapping.
 *
 * A PEP SHOULD validate that a mapping is well-formed before relying on it
 * ({{COAZFW}} 5.3, {{COAZMCP}} 11.5). This module checks everything that can be
 * checked without the operation's inputs — the envelope rule, the AuthZEN
 * request shape, and the prohibition on per-entry subjects — so a malformed
 * `x-authzen-mapping` is rejected once, up front, rather than per request.
 * Anything that depends on resolved values (required fields, subject anchoring)
 * is checked by the PEP.
 *
 * Every failure here is a mapping error ({{COAZMCP}} 10.1).
 */

/** The envelope keys this binding permits ({{COAZMCP}} 5). */
const ENVELOPES = ["evaluation", "evaluations"] as const;

/** AuthZEN object fields. Custom attributes go under `properties` ({{COAZFW}} 2.3). */
const SUBJECT_FIELDS = ["type", "id", "properties"];
const ACTION_FIELDS = ["name", "properties"];
const RESOURCE_FIELDS = ["type", "id", "properties"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw mappingError(`${path} must be a JSON object`);
  return value;
}

function rejectUnknownFields(
  obj: Record<string, unknown>,
  allowed: string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    throw mappingError(
      `'${key}' is not an AuthZEN field of ${path}; custom attributes must be nested under '${path}.properties' (allowed: ${allowed.join(", ")})`,
    );
  }
}

/**
 * Validate one of the AuthZEN SARC objects. Leaf values are left alone — each is
 * a literal or an expression and its type is only known after resolution — but
 * the object's own shape is fixed by {{AUTHZEN}}, and `properties`, where
 * present, must itself be an object.
 */
function checkSarcObject(
  value: unknown,
  allowed: string[],
  path: string,
): Template {
  const obj = asObject(value, path);
  rejectUnknownFields(obj, allowed, path);
  if ("properties" in obj) asObject(obj.properties, `${path}.properties`);
  return obj;
}

/** `context` is a free-form object and is the exception to the above ({{COAZFW}} 2.3). */
function checkContext(value: unknown, path: string): Template {
  return asObject(value, path);
}

function checkEvaluation(value: unknown, path: string): EvaluationTemplate {
  const body = asObject(value, path);
  rejectUnknownFields(body, ["subject", "action", "resource", "context"], path);

  // `action` and `resource` are REQUIRED for every evaluation; `subject` is not,
  // because the PEP supplies a token-anchored default when a mapping omits it
  // ({{COAZMCP}} 8).
  for (const field of ["action", "resource"]) {
    if (!(field in body)) {
      throw mappingError(`${path}.${field} is required but the mapping omits it`);
    }
  }

  return {
    ...(body.subject !== undefined
      ? { subject: checkSarcObject(body.subject, SUBJECT_FIELDS, `${path}.subject`) }
      : {}),
    action: checkSarcObject(body.action, ACTION_FIELDS, `${path}.action`),
    resource: checkSarcObject(body.resource, RESOURCE_FIELDS, `${path}.resource`),
    ...(body.context !== undefined
      ? { context: checkContext(body.context, `${path}.context`) }
      : {}),
  };
}

function checkEvaluationsEntry(
  value: unknown,
  path: string,
  top: Record<string, unknown>,
): EvaluationsEntryTemplate {
  const entry = asObject(value, path);

  // To close off identity smuggling, a mapping using the `evaluations` envelope
  // MUST NOT set `subject` within any entry; the single top-level subject
  // applies to every evaluation ({{COAZMCP}} 8).
  if ("subject" in entry) {
    throw mappingError(
      `${path}.subject is not permitted; a mapping using the 'evaluations' envelope must carry a single top-level subject`,
    );
  }
  rejectUnknownFields(entry, ["action", "resource", "context"], path);

  // Per-entry fields override top-level defaults ({{AUTHZEN}} 7), so a required
  // field may come from either place — but it must come from one of them.
  for (const field of ["action", "resource"]) {
    if (!(field in entry) && !(field in top)) {
      throw mappingError(
        `${path}.${field} is required but neither the entry nor the top level of the mapping supplies it`,
      );
    }
  }

  return {
    ...(entry.action !== undefined
      ? { action: checkSarcObject(entry.action, ACTION_FIELDS, `${path}.action`) }
      : {}),
    ...(entry.resource !== undefined
      ? { resource: checkSarcObject(entry.resource, RESOURCE_FIELDS, `${path}.resource`) }
      : {}),
    ...(entry.context !== undefined
      ? { context: checkContext(entry.context, `${path}.context`) }
      : {}),
  };
}

function checkEvaluations(value: unknown, path: string): EvaluationsTemplate {
  const body = asObject(value, path);
  rejectUnknownFields(
    body,
    ["subject", "action", "resource", "context", "evaluations"],
    path,
  );

  const entries = body.evaluations;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw mappingError(`${path}.evaluations must be a non-empty array`);
  }

  return {
    ...(body.subject !== undefined
      ? { subject: checkSarcObject(body.subject, SUBJECT_FIELDS, `${path}.subject`) }
      : {}),
    ...(body.action !== undefined
      ? { action: checkSarcObject(body.action, ACTION_FIELDS, `${path}.action`) }
      : {}),
    ...(body.resource !== undefined
      ? { resource: checkSarcObject(body.resource, RESOURCE_FIELDS, `${path}.resource`) }
      : {}),
    ...(body.context !== undefined
      ? { context: checkContext(body.context, `${path}.context`) }
      : {}),
    evaluations: entries.map((entry, i) =>
      checkEvaluationsEntry(entry, `${path}.evaluations[${i}]`, body),
    ),
  };
}

/**
 * Validate a mapping and hoist its envelope. A mapping with no top-level
 * member, more than one, or an envelope key this binding does not permit is
 * malformed ({{COAZFW}} 2.3, {{COAZMCP}} 5).
 */
export function parseMapping(mapping: unknown): ParsedMapping {
  const root = asObject(mapping, "mapping");
  const keys = Object.keys(root);

  if (keys.length !== 1) {
    throw mappingError(
      `a mapping must have exactly one top-level member, its envelope (found ${keys.length}: ${keys.join(", ") || "none"})`,
    );
  }

  const envelope = keys[0]!;
  if (envelope !== "evaluation" && envelope !== "evaluations") {
    throw mappingError(
      `'${envelope}' is not an envelope key permitted by this binding (expected one of: ${ENVELOPES.join(", ")})`,
    );
  }

  return envelope === "evaluation"
    ? { envelope, body: checkEvaluation(root.evaluation, "evaluation") }
    : { envelope, body: checkEvaluations(root.evaluations, "evaluations") };
}
