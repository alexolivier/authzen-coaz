/**
 * COAZ error categories.
 *
 * The COAZ framework defines three error categories ({{COAZFW}} Section 4) and
 * the MCP profile binds each to a JSON-RPC 2.0 error code ({{COAZMCP}}
 * "Error Handling"). In every case the PEP MUST fail closed.
 */

/** Mapping error — the PEP cannot construct a valid AuthZEN request. */
export const COAZ_MAPPING_ERROR = -32602; // Invalid params

/** Authorization denial — the PDP returned a deny for one or more evaluations. */
export const COAZ_AUTHORIZATION_DENIAL = -32001; // implementation-defined server error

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
  new CoazError(COAZ_MAPPING_ERROR, message);

export const authorizationDenial = (message: string): CoazError =>
  new CoazError(COAZ_AUTHORIZATION_DENIAL, message);

export const pdpError = (message: string): CoazError =>
  new CoazError(COAZ_PDP_ERROR, message);
