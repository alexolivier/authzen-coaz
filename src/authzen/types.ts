/** AuthZEN Authorization API request and response shapes ({{AUTHZEN}} 6, 7). */

export type AuthZenObject = Record<string, unknown>;

/** Access Evaluation request ({{AUTHZEN}} 6) — a single decision. */
export interface EvaluationRequest {
  subject: AuthZenObject;
  action: AuthZenObject;
  resource: AuthZenObject;
  context?: AuthZenObject;
}

/**
 * Access Evaluations request ({{AUTHZEN}} 7) — one or more decisions, with
 * OPTIONAL top-level defaults that each entry MAY override.
 *
 * Entries carry no `subject`: this binding forbids a per-evaluation subject so
 * that the single top-level subject applies to every decision ({{COAZMCP}} 8).
 */
export interface EvaluationsRequest {
  subject?: AuthZenObject;
  action?: AuthZenObject;
  resource?: AuthZenObject;
  context?: AuthZenObject;
  evaluations: Array<{
    action?: AuthZenObject;
    resource?: AuthZenObject;
    context?: AuthZenObject;
  }>;
}

/**
 * A single decision. `context` is an implementation-defined object; [AUTHZEN]
 * defines no standard key for a denial reason, so a PEP MUST NOT assume one.
 */
export interface Decision {
  decision: boolean;
  context?: unknown;
}

export interface EvaluationsResponse {
  evaluations: Decision[];
}
