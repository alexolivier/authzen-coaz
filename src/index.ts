import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { randomUUID } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  ErrorCode,
  isJSONRPCRequest,
  JSONRPC_VERSION,
  type CallToolResult,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createServer } from "./server.js";
import { AuthZenClient } from "./authzen/client.js";
import { verifyAndExtractClaims, type TokenValidationConfig } from "./auth/token.js";
import { DEFAULT_MAPPINGS, isPassThrough } from "./coaz/default-mappings.js";
import { enforceMapping, type EnforceOptions } from "./coaz/pep.js";
import {
  CoazError,
  COAZ_AUTHORIZATION_DENIAL,
  mappingError,
} from "./coaz/errors.js";
import { parseMapping } from "./coaz/validate.js";
import { tools } from "./tools/registry.js";
import { log } from "./log.js";
import type { ParsedMapping } from "./coaz/types.js";

const tokenConfig: TokenValidationConfig = {
  jwksUri: process.env.JWKS_URI ?? "http://localhost:8080/.well-known/jwks.json",
  issuer: process.env.TOKEN_ISSUER ?? "http://localhost:8080",
  audience: process.env.TOKEN_AUDIENCE ?? "coaz-mcp-server",
};
const PDP_URL = process.env.PDP_URL ?? "http://localhost:3592";
const PORT = parseInt(process.env.PORT ?? "3000", 10);

const enforceOptions: EnforceOptions = {
  // `sub` by convention; a deployment whose token identifies the agent MAY
  // designate an on-behalf-of claim so that `subject.id` carries the human user
  // ({{COAZMCP}} 3.1).
  subjectIdentityClaim: process.env.SUBJECT_IDENTITY_CLAIM ?? "sub",
  serverResourceId: process.env.TOKEN_AUDIENCE ?? "coaz-mcp-server",
};

/**
 * {{COAZMCP}} 10.2 permits an authorization denial on a `tools/call` to be
 * surfaced as a tool result with `isError` instead of a JSON-RPC error. The
 * JSON-RPC error is the normative default; set this to opt into the alternative.
 */
const DENIAL_AS_TOOL_RESULT = process.env.COAZ_DENIAL_AS_TOOL_RESULT === "true";

/**
 * Validate every mapping up front, so a malformed one fails at startup rather
 * than per request ({{COAZMCP}} 11.5). A tool declares a mapping by carrying
 * `x-authzen-mapping` in its `inputSchema`; tools without one are authorized by
 * the default `tools/call` mapping.
 */
function parseAll(): {
  defaults: Map<string, ParsedMapping>;
  declared: Map<string, ParsedMapping>;
} {
  const defaults = new Map<string, ParsedMapping>();
  for (const [method, mapping] of Object.entries(DEFAULT_MAPPINGS)) {
    try {
      defaults.set(method, parseMapping(mapping));
    } catch (err) {
      throw new Error(
        `Invalid default mapping for "${method}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const declared = new Map<string, ParsedMapping>();
  for (const tool of tools) {
    const mapping = tool.definition.inputSchema["x-authzen-mapping"];
    if (!mapping) continue;
    try {
      declared.set(tool.definition.name, parseMapping(mapping));
    } catch (err) {
      throw new Error(
        `Invalid x-authzen-mapping for tool "${tool.definition.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { defaults, declared };
}

const { defaults: defaultMappings, declared: declaredMappings } = parseAll();

const pdpClient = new AuthZenClient(PDP_URL, {
  disableEvaluationsApi: process.env.AUTHZEN_DISABLE_EVALUATIONS_API === "true",
});
await pdpClient.discover();

/**
 * Step 2 of {{COAZMCP}} 9 — mapping selection. For a `tools/call` whose tool
 * declares an `x-authzen-mapping`, use the declared mapping; otherwise use the
 * default mapping for the method. A declared mapping overrides the default
 * `tools/call` mapping for that tool only.
 */
function selectMapping(req: JSONRPCRequest): ParsedMapping | undefined {
  if (req.method === "tools/call") {
    const name = (req.params as { name?: unknown } | undefined)?.name;
    if (typeof name === "string") {
      const declared = declaredMappings.get(name);
      if (declared) return declared;
    }
  }
  return defaultMappings.get(req.method);
}

async function authorizeRequest(
  req: JSONRPCRequest,
  authInfo: AuthInfo | undefined,
): Promise<void> {
  // Step 1: pass-through operations proceed without a PDP call.
  if (isPassThrough(req.method)) return;

  // Step 2. A method that is neither pass-through nor mapped MUST be denied, so
  // that methods introduced by future MCP versions fail closed ({{COAZMCP}} 7.9).
  const mapping = selectMapping(req);
  if (!mapping) {
    throw new CoazError(
      COAZ_AUTHORIZATION_DENIAL,
      `Access denied: no mapping is defined for method '${req.method}'`,
    );
  }

  // Step 3: populate the input variables. The access token MUST be validated
  // before its claims are used ({{COAZMCP}} 11.1); without it the `token`
  // variable — and so the trust-anchored subject — cannot be populated, and the
  // request cannot be constructed.
  if (!authInfo?.token) {
    throw mappingError("missing access token");
  }

  let claims: Record<string, unknown>;
  try {
    claims = await verifyAndExtractClaims(authInfo.token, tokenConfig);
  } catch (err) {
    throw mappingError(
      `token validation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Steps 4 through 7.
  await enforceMapping(
    mapping,
    { params: (req.params ?? {}) as Record<string, unknown>, token: claims },
    pdpClient,
    enforceOptions,
  );
}

interface JsonRpcErrorResponse {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId | null;
  error: { code: number; message: string };
}

interface JsonRpcResultResponse<T> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId | null;
  result: T;
}

/**
 * Each COAZ category is transported as a JSON-RPC 2.0 error response, whose
 * `id` MUST equal the id of the request that caused it, or be null if the
 * request id could not be determined ({{COAZMCP}} 10).
 */
function jsonRpcError(
  id: RequestId | undefined,
  code: number,
  message: string,
): JsonRpcErrorResponse {
  return { jsonrpc: JSONRPC_VERSION, id: id ?? null, error: { code, message } };
}

function toolErrorResult(
  id: RequestId | undefined,
  err: CoazError,
): JsonRpcResultResponse<CallToolResult> {
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id ?? null,
    result: {
      isError: true,
      content: [{ type: "text", text: `COAZ error ${err.code}: ${err.message}` }],
    },
  };
}

const app = new Hono();
const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

app.all("/mcp", async (c) => {
  const sessionId = c.req.header("mcp-session-id");
  const bearer = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  const authInfo: AuthInfo | undefined = bearer
    ? { token: bearer, clientId: "unknown", scopes: [] }
    : undefined;

  if (c.req.method === "POST") {
    let body: unknown;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      body = undefined;
    }

    if (Array.isArray(body)) {
      return c.json(
        jsonRpcError(undefined, ErrorCode.InvalidRequest, "Batch requests not supported"),
        400,
      );
    }

    if (isJSONRPCRequest(body)) {
      try {
        await authorizeRequest(body, authInfo);
      } catch (err) {
        if (err instanceof CoazError) {
          const asToolResult =
            DENIAL_AS_TOOL_RESULT &&
            body.method === "tools/call" &&
            err.code === COAZ_AUTHORIZATION_DENIAL;
          return c.json(
            asToolResult
              ? toolErrorResult(body.id, err)
              : jsonRpcError(body.id, err.code, err.message),
            200,
          );
        }
        throw err;
      }
    }
  }

  if (sessionId) {
    const transport = sessions.get(sessionId);
    if (!transport) {
      log("MCP", `session not found: ${sessionId}`);
      return c.json({ error: "Session not found" }, 404);
    }
    return transport.handleRequest(c.req.raw, { authInfo });
  }

  log("MCP", "new session — creating server");
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      log("MCP", `session initialized: ${id}`);
      sessions.set(id, transport);
    },
  });

  transport.onclose = () => {
    if (transport.sessionId) {
      log("MCP", `session closed: ${transport.sessionId}`);
      sessions.delete(transport.sessionId);
    }
  };

  const mcpServer = await createServer();
  await mcpServer.connect(transport);
  return transport.handleRequest(c.req.raw, { authInfo });
});

serve({ fetch: app.fetch, port: PORT }, () => {
  log("MCP", `server listening on http://localhost:${PORT}/mcp`);
  log("MCP", `PDP:    ${PDP_URL}`);
  log("MCP", `JWKS:   ${tokenConfig.jwksUri}`);
  log("MCP", `Issuer: ${tokenConfig.issuer}`);
});
