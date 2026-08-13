import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MCP_PORT = 9100;
const JWKS_PORT = 9101;
/**
 * A second server running the alternatives {{COAZMCP}} permits: no Access
 * Evaluations API (5), and denials surfaced as tool results (10.2).
 */
const ALT_PORT = 9102;
const PDP_URL = process.env.PDP_URL ?? "http://localhost:3592";

const servers: Array<ReturnType<typeof Bun.spawn>> = [];
let jwksServer: ServerType;
let signingKey: CryptoKey;
let issuer: string;
const audience = "coaz-mcp-server";

interface ToolContent { type: string; text: string }
interface TokenClaims { sub: string; role: string; department: string; client_id: string }

async function mintToken(claims: TokenClaims, exp = "1h"): Promise<string> {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime(exp)
    .sign(signingKey);
}

async function createMcpClient(token?: string, port = MCP_PORT): Promise<Client> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://localhost:${port}/mcp`),
    { requestInit: { headers } },
  );
  const client = new Client({ name: "e2e-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function rawJsonRpc(
  method: string,
  params: Record<string, unknown>,
  token?: string,
  sessionId?: string,
  port = MCP_PORT,
): Promise<{ status: number; body: Record<string, unknown>; sessionId?: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(`http://localhost:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const contentType = res.headers.get("content-type") ?? "";
  let body: Record<string, unknown>;
  if (contentType.includes("text/event-stream")) {
    const text = await res.text();
    const parsed = text.split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => { try { return JSON.parse(l.slice(6)) as Record<string, unknown>; } catch { return null; } })
      .find((d) => d && "id" in d);
    body = parsed ?? { error: { code: -1, message: "No JSON-RPC response in SSE" } };
  } else {
    body = (await res.json()) as Record<string, unknown>;
  }
  return { status: res.status, body, sessionId: res.headers.get("mcp-session-id") ?? undefined };
}

async function initSession(token?: string, port = MCP_PORT): Promise<string> {
  const res = await rawJsonRpc("initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1.0.0" },
  }, token, undefined, port);
  const sid = res.sessionId!;
  await fetch(`http://localhost:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-session-id": sid, ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  return sid;
}

/** The JSON-RPC error code of a response, or `undefined` if it succeeded. */
function errorCode(body: Record<string, unknown>): number | undefined {
  return (body.error as { code: number } | undefined)?.code;
}

async function spawnServer(port: number, extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", "run", "src/index.ts"], {
    env: {
      ...process.env, PORT: String(port), PDP_URL,
      JWKS_URI: `http://localhost:${JWKS_PORT}/.well-known/jwks.json`,
      TOKEN_ISSUER: issuer, TOKEN_AUDIENCE: audience, ...extraEnv,
    },
    stdout: "pipe", stderr: "pipe",
  });
  servers.push(proc);

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://localhost:${port}/mcp`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      if (r.status !== 0) return proc;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return proc;
}

const ADMIN = { sub: "alice@example.com", role: "admin", department: "platform-ops", client_id: "agent-v2" };
const AGENT = { sub: "bob@example.com", role: "agent", department: "support", client_id: "agent-v2" };
const VIEWER = { sub: "charlie@example.com", role: "viewer", department: "support", client_id: "dashboard" };

describe("COAZ MCP Server E2E", () => {
  beforeAll(async () => {
    for (let i = 0; i < 30; i++) {
      try { const r = await fetch(`${PDP_URL}/.well-known/authzen-configuration`); if (r.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }

    const kp = await generateKeyPair("RS256");
    signingKey = kp.privateKey;
    const pubJwk = await exportJWK(kp.publicKey);
    pubJwk.kid = "test-key-1"; pubJwk.alg = "RS256"; pubJwk.use = "sig";
    issuer = `http://localhost:${JWKS_PORT}`;

    const app = new Hono();
    app.get("/.well-known/jwks.json", (c) => c.json({ keys: [pubJwk] }));
    jwksServer = serve({ fetch: app.fetch, port: JWKS_PORT });
    await new Promise((r) => setTimeout(r, 200));

    await spawnServer(MCP_PORT);
    await spawnServer(ALT_PORT, {
      AUTHZEN_DISABLE_EVALUATIONS_API: "true",
      COAZ_DENIAL_AS_TOOL_RESULT: "true",
    });
  });

  afterAll(() => { for (const s of servers) s.kill(); jwksServer?.close(); });

  describe("tools/list", () => {
    it("carries each declared mapping in the tool's inputSchema", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("tools/list", {}, token, sid);

      // #then — the presence of x-authzen-mapping is the only marker
      // ({{COAZMCP}} 6); get_local_weather declares none.
      const result = res.body.result as { tools: Record<string, unknown>[] };
      const declaring = result.tools.filter(
        (t) => (t.inputSchema as Record<string, unknown>)["x-authzen-mapping"],
      );
      expect(result.tools.map((t) => t.name)).toEqual([
        "get_customer", "transfer_customer", "get_local_weather",
      ]);
      expect(declaring.map((t) => t.name)).toEqual(["get_customer", "transfer_customer"]);
      expect(result.tools.some((t) => "coaz" in t)).toBe(false);
    });
  });

  describe("declared mapping, evaluation envelope: get_customer", () => {
    it("admin can read", async () => {
      // #given
      const client = await createMcpClient(await mintToken(ADMIN));

      // #when
      const result = await client.callTool({ name: "get_customer", arguments: { customer_id: "cust-123" } });

      // #then
      expect(result.isError).toBeFalsy();
      expect(JSON.parse((result.content as ToolContent[])[0].text).customer_id).toBe("cust-123");
      await client.close();
    });

    it("agent can read", async () => {
      const client = await createMcpClient(await mintToken(AGENT));
      const result = await client.callTool({ name: "get_customer", arguments: { customer_id: "cust-123" } });

      expect(result.isError).toBeFalsy();
      await client.close();
    });

    it("viewer is denied", async () => {
      // #given
      const token = await mintToken(VIEWER);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc(
        "tools/call",
        { name: "get_customer", arguments: { customer_id: "cust-123" } },
        token, sid,
      );

      // #then — an authorization denial is a JSON-RPC error ({{COAZMCP}} 10.2)
      expect(errorCode(res.body)).toBe(-32001);
    });
  });

  describe("declared mapping, evaluations envelope: transfer_customer", () => {
    it("admin in platform-ops can transfer", async () => {
      const client = await createMcpClient(await mintToken(ADMIN));
      const result = await client.callTool({
        name: "transfer_customer",
        arguments: { customer_id: "cust-123", source_region: "us-west-2", destination_region: "eu-west-1" },
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse((result.content as ToolContent[])[0].text);
      expect(parsed.status).toBe("transferred");
      await client.close();
    });

    it("admin in wrong department is denied", async () => {
      // #given - admin role but sales department
      const token = await mintToken({ ...ADMIN, sub: "diana@example.com", department: "sales" });
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("tools/call", {
        name: "transfer_customer",
        arguments: { customer_id: "cust-123", source_region: "us-west-2", destination_region: "eu-west-1" },
      }, token, sid);

      // #then
      expect(errorCode(res.body)).toBe(-32001);
    });

    it("agent is denied even in platform-ops", async () => {
      // #given - right department but wrong role
      const token = await mintToken({ ...AGENT, department: "platform-ops" });
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("tools/call", {
        name: "transfer_customer",
        arguments: { customer_id: "cust-123", source_region: "us-west-2", destination_region: "eu-west-1" },
      }, token, sid);

      // #then
      expect(errorCode(res.body)).toBe(-32001);
    });
  });

  describe("default tools/call mapping", () => {
    it("permits a tool that declares no mapping", async () => {
      // #given — get_local_weather carries no x-authzen-mapping, so the default
      // mapping applies: tools/call on a `tool` resource ({{COAZMCP}} 7.2)
      const client = await createMcpClient(await mintToken(VIEWER));

      // #when
      const result = await client.callTool({ name: "get_local_weather", arguments: { zip: "94107" } });

      // #then — permitted by the tool policy regardless of the caller's role,
      // because the default mapping's subject.type is `identity`
      expect(result.isError).toBeFalsy();
      expect(JSON.parse((result.content as ToolContent[])[0].text).zip).toBe("94107");
      await client.close();
    });

    it("denies an unknown tool through the same default mapping", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("tools/call", { name: "not_a_tool", arguments: {} }, token, sid);

      // #then — the PDP decides before the MCP server ever sees the call
      expect(errorCode(res.body)).toBe(-32001);
    });
  });

  describe("token validation", () => {
    it("rejects missing token at initialize", async () => {
      // #given / #when — the default mapping for `initialize` needs the token
      const res = await rawJsonRpc("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1.0.0" },
      });

      // #then — without a validated token the request cannot be constructed:
      // a mapping error, reported as JSON-RPC -32602 ({{COAZMCP}} 10.1)
      expect(errorCode(res.body)).toBe(-32602);
      expect((res.body.error as { message: string }).message).toContain("missing access token");
    });

    it("rejects expired token at initialize", async () => {
      const res = await rawJsonRpc("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1.0.0" },
      }, await mintToken(ADMIN, "-1h"));

      expect(errorCode(res.body)).toBe(-32602);
      expect((res.body.error as { message: string }).message).toContain("token validation failed");
    });

    it("rejects garbage token at initialize", async () => {
      const res = await rawJsonRpc("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1.0.0" },
      }, "not-a-jwt");

      expect(errorCode(res.body)).toBe(-32602);
      expect((res.body.error as { message: string }).message).toContain("token validation failed");
    });
  });

  describe("unknown methods ({{COAZMCP}} 7.9)", () => {
    it("denies a method with no mapping (fail closed)", async () => {
      // #given — a method that is neither pass-through nor mapped
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("foo/bar", {}, token, sid);

      // #then
      expect(errorCode(res.body)).toBe(-32001);
    });

    it("denies resources/templates/list, for which the binding defines no mapping", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/templates/list", {}, token, sid);

      // #then — the pass-through set is the only set that proceeds without a
      // decision, so an unmapped in-protocol method fails closed too
      expect(errorCode(res.body)).toBe(-32001);
    });
  });

  describe("default mappings", () => {
    it("permits tools/list with a valid identity token", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("tools/list", {}, token, sid);

      // #then — permitted by the mcp_server policy for the `identity` subject
      expect(res.body.error).toBeUndefined();
      expect((res.body.result as { tools: unknown[] }).tools.length).toBe(3);
    });
  });

  describe("resources", () => {
    it("lists registered resources", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/list", {}, token, sid);

      // #then
      const result = res.body.result as { resources: { uri: string }[] };
      const uris = result.resources.map((r) => r.uri);
      expect(uris).toContain("doc://public/readme");
      expect(uris).toContain("doc://internal/runbook");
      expect(uris).toContain("customers://index");
    });

    it("permits read of public doc", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/read", { uri: "doc://public/readme" }, token, sid);

      // #then
      expect(res.body.error).toBeUndefined();
      const result = res.body.result as { contents: { text: string }[] };
      expect(result.contents[0].text).toContain("Public documentation");
    });

    it("denies read of internal doc", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/read", { uri: "doc://internal/runbook" }, token, sid);

      // #then
      expect(errorCode(res.body)).toBe(-32001);
    });

    it("permits read of customers index", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/read", { uri: "customers://index" }, token, sid);

      // #then
      expect(res.body.error).toBeUndefined();
      const result = res.body.result as { contents: { text: string }[] };
      expect(JSON.parse(result.contents[0].text)[0].id).toBe("cust-123");
    });

    it("permits read of templated customer resource", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("resources/read", { uri: "customer://cust-123" }, token, sid);

      // #then
      expect(res.body.error).toBeUndefined();
      const result = res.body.result as { contents: { text: string }[] };
      expect(JSON.parse(result.contents[0].text).id).toBe("cust-123");
    });
  });

  describe("prompts", () => {
    it("lists registered prompts", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc("prompts/list", {}, token, sid);

      // #then
      const result = res.body.result as { prompts: { name: string }[] };
      const names = result.prompts.map((p) => p.name);
      expect(names).toContain("summarize_customer");
      expect(names).toContain("incident_report");
    });

    it("permits get of allowed prompt", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc(
        "prompts/get",
        { name: "summarize_customer", arguments: { customer_id: "cust-123" } },
        token,
        sid,
      );

      // #then
      expect(res.body.error).toBeUndefined();
      const result = res.body.result as { messages: { content: { text: string } }[] };
      expect(result.messages[0].content.text).toContain("cust-123");
    });

    it("denies get of restricted prompt", async () => {
      // #given
      const token = await mintToken(ADMIN);
      const sid = await initSession(token);

      // #when
      const res = await rawJsonRpc(
        "prompts/get",
        { name: "incident_report", arguments: { incident_id: "inc-1" } },
        token,
        sid,
      );

      // #then
      expect(errorCode(res.body)).toBe(-32001);
    });
  });

  describe("permitted alternatives", () => {
    it("satisfies an evaluations mapping without the Access Evaluations API", async () => {
      // #given — a PEP whose PDP offers only the Access Evaluation API issues
      // one request per entry instead ({{COAZFW}} 2.7, {{COAZMCP}} 5)
      const client = await createMcpClient(await mintToken(ADMIN), ALT_PORT);

      // #when
      const result = await client.callTool({
        name: "transfer_customer",
        arguments: { customer_id: "cust-123", source_region: "us-west-2", destination_region: "eu-west-1" },
      });

      // #then — same outcome as the batch path
      expect(result.isError).toBeFalsy();
      await client.close();
    });

    it("still denies when one of the split decisions is a deny", async () => {
      // #given
      const token = await mintToken({ ...AGENT, department: "platform-ops" });
      const sid = await initSession(token, ALT_PORT);

      // #when
      const res = await rawJsonRpc("tools/call", {
        name: "transfer_customer",
        arguments: { customer_id: "cust-123", source_region: "us-west-2", destination_region: "eu-west-1" },
      }, token, sid, ALT_PORT);

      // #then — this server surfaces denials as tool results ({{COAZMCP}} 10.2)
      const result = res.body.result as { isError: boolean; content: ToolContent[] };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("-32001");
    });
  });
});
