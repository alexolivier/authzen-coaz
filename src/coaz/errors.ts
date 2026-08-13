/**
 * COAZ outcome categories.
 *
 * The framework defines three categories in which a PEP refuses an operation
 * ({{COAZFW}} 3) and this binding transports each as a JSON-RPC 2.0 error
 * response ({{COAZMCP}} 10). In every case the PEP MUST fail closed.
 */

/** Mapping error — the PEP cannot construct a valid AuthZEN request. */
export const COAZ_MAPPING_ERROR = -32602; // Invalid params

/**
 * Authorization denial — the PDP returned a deny for one or more decisions.
 * Drawn from the JSON-RPC range reserved for implementation-defined server
 * errors (-32000..-32099); a code outside that range is non-conformant.
 */
export const COAZ_AUTHORIZATION_DENIAL = -32001;

/** PDP communication error — the PEP cannot reach the PDP or gets an invalid response. */
export const COAZ_PDP_ERROR = -32603; // Internal error

export type CoazErrorCode =
  | typeof COAZ_MAPPING_ERROR
  | typeof COAZ_AUTHORIZATION_DENIAL
  | typeof COAZ_PDP_ERROR;

export class CoazError extends Error {
  constructor(
    public readonly code: CoazErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CoazError";
  }
}

export const mappingError = (message: string): CoazError =>
  new CoazError(COAZ_MAPPING_ERROR, `COAZ mapping error: ${message}`);

export const authorizationDenial = (message: string): CoazError =>
  new CoazError(COAZ_AUTHORIZATION_DENIAL, message);

export const pdpError = (message: string): CoazError =>
  new CoazError(COAZ_PDP_ERROR, message);
