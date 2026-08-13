import { log } from "../log.js";
import type {
  Decision,
  EvaluationRequest,
  EvaluationsRequest,
} from "./types.js";

interface AuthZenConfiguration {
  access_evaluation_endpoint?: string;
  access_evaluations_endpoint?: string;
  [key: string]: unknown;
}

export interface AuthZenClientOptions {
  /**
   * Ignore the PDP's Access Evaluations endpoint even when it advertises one,
   * exercising the fallback of {{COAZFW}} 2.7 / {{COAZMCP}} 5: a PEP whose PDP
   * does not support the batch API issues one Access Evaluation request per
   * entry instead.
   */
  disableEvaluationsApi?: boolean;
}

/** Every failure here is reported by the PEP as a PDP communication error. */
export class AuthZenClient {
  private evaluationEndpoint!: string;
  private evaluationsEndpoint?: string;

  constructor(
    private baseUrl: string,
    private options: AuthZenClientOptions = {},
  ) {}

  async discover(): Promise<void> {
    const discoveryUrl = `${this.baseUrl}/.well-known/authzen-configuration`;
    log("PDP", `GET ${discoveryUrl}`);
    const response = await fetch(discoveryUrl);

    if (!response.ok) {
      const body = await response.text();
      log("PDP", `discovery <- ${response.status}`, body);
      throw new Error(
        `AuthZEN discovery failed at ${discoveryUrl}: ${response.status}`,
      );
    }

    const config = (await response.json()) as AuthZenConfiguration;
    log("PDP", `discovery <- ${response.status}`, config);

    // A PDP used with COAZ MUST support the Access Evaluation API; support for
    // the Access Evaluations API is only required where mappings use the
    // `evaluations` envelope ({{COAZFW}} 2.7).
    if (!config.access_evaluation_endpoint) {
      throw new Error(
        `AuthZEN PDP at ${this.baseUrl} does not advertise access_evaluation_endpoint`,
      );
    }
    this.evaluationEndpoint = config.access_evaluation_endpoint;
    this.evaluationsEndpoint = this.options.disableEvaluationsApi
      ? undefined
      : config.access_evaluations_endpoint;

    log("PDP", `evaluation:  ${this.evaluationEndpoint}`);
    log(
      "PDP",
      `evaluations: ${this.evaluationsEndpoint ?? "unavailable — falling back to one Access Evaluation per entry"}`,
    );
  }

  /** Access Evaluation API — one decision ({{AUTHZEN}} 6). */
  async evaluation(request: EvaluationRequest): Promise<Decision[]> {
    const body = await this.post(this.evaluationEndpoint, request);
    if (!isDecision(body)) {
      throw new Error("Access Evaluation response has no boolean 'decision'");
    }
    return [body];
  }

  /** Access Evaluations API — one decision per entry ({{AUTHZEN}} 7). */
  async evaluations(request: EvaluationsRequest): Promise<Decision[]> {
    if (!this.evaluationsEndpoint) return this.evaluationsAsSingleDecisions(request);

    const body = await this.post(this.evaluationsEndpoint, request);
    const decisions = (body as { evaluations?: unknown })?.evaluations;
    if (!Array.isArray(decisions) || !decisions.every(isDecision)) {
      throw new Error("Access Evaluations response has no 'evaluations' array of decisions");
    }
    if (decisions.length !== request.evaluations.length) {
      throw new Error(
        `Access Evaluations response has ${decisions.length} decisions for ${request.evaluations.length} evaluations`,
      );
    }
    return decisions;
  }

  /**
   * Satisfy an `evaluations` mapping against a PDP that offers only the Access
   * Evaluation API, by issuing one request per entry and applying the top-level
   * defaults to each exactly as [AUTHZEN] defines ({{COAZFW}} 2.7).
   */
  private async evaluationsAsSingleDecisions(
    request: EvaluationsRequest,
  ): Promise<Decision[]> {
    const decisions: Decision[] = [];
    for (const entry of request.evaluations) {
      const merged = {
        subject: request.subject,
        action: entry.action ?? request.action,
        resource: entry.resource ?? request.resource,
        ...(entry.context ?? request.context
          ? { context: entry.context ?? request.context }
          : {}),
      } as EvaluationRequest;
      decisions.push(...(await this.evaluation(merged)));
    }
    return decisions;
  }

  private async post(endpoint: string, body: unknown): Promise<unknown> {
    log("PDP", `POST ${endpoint} ->`, body);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errBody = await response.text();
      log("PDP", `POST ${endpoint} <- ${response.status}`, errBody);
      throw new Error(`AuthZEN PDP returned ${response.status}: ${errBody}`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new Error(`AuthZEN PDP returned an unparseable response from ${endpoint}`);
    }
    log("PDP", `POST ${endpoint} <- ${response.status}`, json);
    return json;
  }
}

function isDecision(value: unknown): value is Decision {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Decision).decision === "boolean"
  );
}
