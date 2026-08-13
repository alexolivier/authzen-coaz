/**
 * Generates DEMO.md by running the reference server against a live Cerbos PDP.
 *
 * Starts a JWKS endpoint and the MCP server, mints one access token per
 * persona, then drives a sequence of JSON-RPC calls. For each call it captures
 * the server's own log of the mapping it selected and the AuthZEN request it
 * constructed, and renders the result as Markdown. Every output block in
 * DEMO.md therefore comes from a real run.
 *
 *   docker compose up -d
 *   bun run demo             # writes DEMO.md
 *   bun run demo --stdout    # prints the document instead
 */
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const MCP_PORT = parseInt(process.env.DEMO_PORT ?? "9400", 10);
const JWKS_PORT = parseInt(process.env.DEMO_JWKS_PORT ?? "9401", 10);
const PDP_URL = process.env.PDP_URL ?? "http://localhost:3592";
const AUDIENCE = "coaz-mcp-server";
const ISSUER = `http://localhost:${JWKS_PORT}`;
const OUT = "DEMO.md";

interface Persona {
  sub: string;
  role: string;
  department: string;
  client_id: string;
}

const ALICE: Persona = {
  sub: "alice@example.com",
  role: "admin",
  department: "platform-ops",
  client_id: "support-agent-v2",
};
const CHARLIE: Persona = {
  sub: "charlie@example.com",
  role: "viewer",
  department: "support",
  client_id: "dashboard-app",
};
const DIANA: Persona = {
  sub: "diana@example.com",
  role: "admin",
  department: "sales",
  client_id: "support-agent-v2",
};

let signingKey: CryptoKey;
let jwks: ServerType;
let server: ReturnType<typeof Bun.spawn> | undefined;

// --------------------------------------------------------------------------
// Capturing the server's stdout
// --------------------------------------------------------------------------

const blocks: Array<{ prefix: string; text: string }> = [];

/**
 * A block runs until the next `[PREFIX]` line, so the most recent one is still
 * open when a call returns. `flush` closes it, and `drain` calls that first;
 * otherwise every step's last log line leaks into the next step.
 */
let pending: { prefix: string; text: string } | undefined;

function flush(): void {
  if (pending) blocks.push(pending);
  pending = undefined;
}

function captureStdout(stream: ReadableStream<Uint8Array>): void {
  const decoder = new TextDecoder();
  let carry = "";

  (async () => {
    for await (const chunk of stream) {
      carry += decoder.decode(chunk, { stream: true });
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        const start = /^\[([A-Z]+(?: WARN)?)\]/.exec(line);
        if (start) {
          flush();
          pending = { prefix: start[1]!, text: line };
        } else if (pending) {
          pending.text += `\n${line}`;
        }
      }
    }
    flush();
  })();
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the server's stdout goes quiet.
 *
 * The server writes to a pipe, so its log of a call can arrive after the HTTP
 * response. A fixed delay is enough on a workstation but races on a slower CI
 * runner, where a late block would land in the next step and change the
 * generated document between runs. Sample the buffer instead, and return once
 * two consecutive samples agree.
 */
async function settle(): Promise<void> {
  const deadline = Date.now() + 5000;
  let previous = -1;
  while (Date.now() < deadline) {
    await sleep(120);
    const count = blocks.length + (pending ? 1 : 0);
    if (count === previous) return;
    previous = count;
  }
}

async function drain(prefixes: string[]): Promise<string[]> {
  await settle();
  flush();
  const taken = blocks.splice(0, blocks.length);
  return taken.filter((b) => prefixes.includes(b.prefix)).map((b) => b.text);
}

// --------------------------------------------------------------------------
// JSON rendering
// --------------------------------------------------------------------------

const WIDTH = 92;

function inline(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? "[]" : `[${value.map(inline).join(", ")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${inline(v)}`).join(", ")} }`;
  }
  return JSON.stringify(value);
}

/**
 * Pretty-print JSON, keeping any subtree that fits within {@link WIDTH} on one
 * line. The server logs at a fixed two-space indent, which is unreadable for
 * the nested AuthZEN requests this demo shows.
 *
 * `indent` is the structural depth, which sets the padding. `column` is where
 * the value starts on its line, which is longer when a key precedes it and is
 * used only to decide whether the value still fits inline. Indenting to
 * `column` instead would step every nested object further right.
 */
function pretty(value: unknown, indent = 0, column = indent): string {
  const flat = inline(value);
  if (column + flat.length <= WIDTH) return flat;

  const pad = " ".repeat(indent);
  const inner = " ".repeat(indent + 2);

  if (Array.isArray(value)) {
    const items = value.map((v) => inner + pretty(v, indent + 2));
    return `[\n${items.join(",\n")}\n${pad}]`;
  }
  if (value !== null && typeof value === "object") {
    const items = Object.entries(value).map(([k, v]) => {
      const key = `${JSON.stringify(k)}: `;
      return inner + key + pretty(v, indent + 2, indent + 2 + key.length);
    });
    return `{\n${items.join(",\n")}\n${pad}}`;
  }
  return flat;
}

/** Re-render a captured log block, compacting any JSON payload it carries. */
function renderLog(text: string): string {
  const m = /^([\s\S]*?)(\{[\s\S]*\})$/.exec(text);
  if (!m) return text;
  try {
    return m[1]!.trimEnd() + " " + pretty(JSON.parse(m[2]!));
  } catch {
    return text;
  }
}

// --------------------------------------------------------------------------
// Document model
// --------------------------------------------------------------------------

interface Section {
  n: number;
  group: string;
  title: string;
  covers: string;
  body: string[];
}

const sections: Section[] = [];
let body: string[] = [];

const p = (text: string): void => void body.push(text, "");
const code = (lang: string, text: string): void =>
  void body.push("```" + lang, text, "```", "");

async function logs(prefixes: string[], fallback?: string): Promise<void> {
  const lines = await drain(prefixes);
  if (lines.length === 0) {
    if (fallback) p(fallback);
    return;
  }
  code("", lines.map(renderLog).join("\n"));
}

async function step(
  group: string,
  title: string,
  covers: string,
  run: () => Promise<void>,
): Promise<void> {
  body = [];
  await run();
  sections.push({ n: sections.length + 1, group, title, covers, body });
  console.error(`  ${sections.length}. ${title}`);
}

// --------------------------------------------------------------------------
// Driving the server
// --------------------------------------------------------------------------

async function mintToken(persona: Persona, expiry = "1h"): Promise<string> {
  return new SignJWT({ ...persona })
    .setProtectedHeader({ alg: "RS256", kid: "demo-key" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime(expiry)
    .sign(signingKey);
}

interface CallResult {
  body: Record<string, unknown>;
  sessionId?: string;
}

async function call(
  method: string,
  params: Record<string, unknown>,
  token?: string,
  sessionId?: string,
): Promise<CallResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(`http://localhost:${MCP_PORT}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const text = await res.text();
  let payload: Record<string, unknown>;
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    payload = line ? JSON.parse(line.slice(6)) : {};
  } else {
    payload = text ? JSON.parse(text) : {};
  }
  return { body: payload, sessionId: res.headers.get("mcp-session-id") ?? sessionId };
}

async function openSession(token: string): Promise<string> {
  const res = await call(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "coaz-demo", version: "1.0.0" },
    },
    token,
  );
  const sid = res.sessionId!;
  await fetch(`http://localhost:${MCP_PORT}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": sid,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  await drain([]);
  return sid;
}

/** The text content of a tool result, which the handlers return as JSON. */
function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content;
  const raw = content?.[0]?.text ?? "";
  try {
    return pretty(JSON.parse(raw));
  } catch {
    return raw;
  }
}

/**
 * Report the authorization outcome only. An error that is not a COAZ code came
 * from the handler after the PDP permitted the call, and is not a denial.
 */
function outcomeOf(payload: Record<string, unknown>): string {
  const err = payload.error as { code: number; message: string } | undefined;
  if (!err) return "permit";
  if (err.code === -32001) return `deny    ${err.message}`;
  return `permit, then handler error ${err.code}`;
}

async function startServer(env: Record<string, string> = {}): Promise<void> {
  server = Bun.spawn(["bun", "run", "src/index.ts"], {
    env: {
      ...process.env,
      PORT: String(MCP_PORT),
      PDP_URL,
      JWKS_URI: `${ISSUER}/.well-known/jwks.json`,
      TOKEN_ISSUER: ISSUER,
      TOKEN_AUDIENCE: AUDIENCE,
      ...env,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  captureStdout(server.stdout as ReadableStream<Uint8Array>);

  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://localhost:${MCP_PORT}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (r.status !== 0) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`MCP server did not start on port ${MCP_PORT}`);
}

function stopServer(): void {
  server?.kill();
  server = undefined;
}

// --------------------------------------------------------------------------
// The walkthrough
// --------------------------------------------------------------------------

const TRANSFER_ARGS = {
  customer_id: "cust-123",
  source_region: "us-west-2",
  destination_region: "eu-west-1",
};

async function walkthrough(): Promise<void> {
  await startServer();
  const alice = await mintToken(ALICE);
  const charlie = await mintToken(CHARLIE);
  const diana = await mintToken(DIANA);
  const sid = await openSession(alice);

  await step("Handshake", "initialize", "A default mapping resolving against the token", async () => {
    p("The default mapping for `initialize` targets the server itself. `resource.id` comes from `$token.aud`, and `context.protocol_version` from the request.");
    await call(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "coaz-demo", version: "1.0.0" },
      },
      alice,
    );
    await logs(["COAZ", "PDP"]);
    p("The subject is the human user from `sub`. The agent stays in `context.agent`, taken from `client_id`, so a policy can evaluate the user and the agent independently.");
  });

  await step("Handshake", "tools/list", "Declared mappings travelling in the protocol", async () => {
    const list = await call("tools/list", {}, alice, sid);
    await drain([]);
    const tools = (list.body.result as { tools: Record<string, unknown>[] }).tools;
    code(
      "",
      tools
        .map((t) => {
          const schema = t.inputSchema as Record<string, unknown>;
          const declared = schema["x-authzen-mapping"];
          const note = declared
            ? `x-authzen-mapping: ${Object.keys(declared as object)[0]} envelope`
            : "x-authzen-mapping: absent, default tools/call mapping applies";
          return `${String(t.name).padEnd(20)} ${note}`;
        })
        .join("\n"),
    );
    p("The mapping is carried in each tool's `inputSchema`, so a gateway on the path can read it from the response it proxies and enforce it without configuration.");
  });

  await step(
    "Declared mappings",
    "get_customer as alice, an admin",
    "The `evaluation` envelope permitting a call",
    async () => {
      p("The template and the resolved request, one after the other. `$token.role` produces `subject.type`, and `$params.arguments.customer_id` produces `resource.id`.");
      const r = await call(
        "tools/call",
        { name: "get_customer", arguments: { customer_id: "cust-123" } },
        alice,
        sid,
      );
      await logs(["COAZ", "PDP"]);
      p("The tool handler runs and returns the record.");
      code("json", toolText(r.body.result));
    },
  );

  await step(
    "Declared mappings",
    "get_customer as charlie, a viewer",
    "The same mapping denying a different subject",
    async () => {
      p("The same mapping and the same arguments. Only the token differs.");
      const r = await call(
        "tools/call",
        { name: "get_customer", arguments: { customer_id: "cust-123" } },
        charlie,
        await openSession(charlie),
      );
      await logs(["PDP", "COAZ"]);
      p("`policies/customer.yaml` permits `admin` and `agent`, so the call is refused before the handler runs.");
      code("json", pretty(r.body.error));
    },
  );

  await step(
    "Declared mappings",
    "transfer_customer as alice",
    "The `evaluations` envelope requesting two decisions",
    async () => {
      p("One invocation requires two decisions, so the mapping uses the `evaluations` envelope. The shared subject and context stay at the top level and apply to both entries.");
      const r = await call(
        "tools/call",
        { name: "transfer_customer", arguments: TRANSFER_ARGS },
        alice,
        sid,
      );
      await logs(["PDP", "COAZ"]);
      p("Both decisions permit, so the transfer runs.");
      code("json", toolText(r.body.result));
    },
  );

  await step(
    "Declared mappings",
    "transfer_customer as diana, an admin in sales",
    "An attribute-based denial",
    async () => {
      p("Diana holds the same `admin` role as alice. `policies/customer_region.yaml` also requires `department == \"platform-ops\"`, and her `department` claim is `sales`.");
      const r = await call(
        "tools/call",
        { name: "transfer_customer", arguments: TRANSFER_ARGS },
        diana,
        await openSession(diana),
      );
      await logs(["PDP", "COAZ"]);
      p("Both decisions deny, and the call is refused. A single deny is enough: the message proceeds only when every decision is a permit.");
      code("json", pretty(r.body.error));
    },
  );

  await step(
    "Default mappings",
    "get_local_weather as charlie",
    "The default `tools/call` mapping",
    async () => {
      p("`get_local_weather` declares no mapping, so the default `tools/call` mapping applies. The action is the method name and the tool itself is the resource.");
      await call(
        "tools/call",
        { name: "get_local_weather", arguments: { zip: "94107" } },
        charlie,
        sid,
      );
      await logs(["PDP"]);
      p("`subject.type` is the binding's `identity` value rather than a role from the token, because no declared mapping shaped the subject. Charlie is permitted here and denied in step 4.");
    },
  );

  await step("Default mappings", "resources/read", "Per-URI authorization", async () => {
    p("The URI is the resource id. `policies/resource.yaml` matches on its prefix.");
    const rows: string[] = [];
    for (const uri of ["doc://public/readme", "doc://internal/runbook"]) {
      const r = await call("resources/read", { uri }, alice, sid);
      rows.push(`${uri.padEnd(26)} ${outcomeOf(r.body)}`);
      await drain([]);
    }
    code("", rows.join("\n"));
  });

  await step("Default mappings", "prompts/get", "Per-prompt authorization", async () => {
    p("The prompt name is the resource id.");
    const args: Record<string, Record<string, string>> = {
      summarize_customer: { customer_id: "cust-123" },
      incident_report: { incident_id: "inc-42" },
    };
    const rows: string[] = [];
    for (const [name, a] of Object.entries(args)) {
      const r = await call("prompts/get", { name, arguments: a }, alice, sid);
      rows.push(`${name.padEnd(26)} ${outcomeOf(r.body)}`);
      await drain([]);
    }
    code("", rows.join("\n"));
  });

  await step("Failing closed", "ping", "A pass-through operation reaching no PDP", async () => {
    p("`ping` is a pass-through operation. The PDP is not called and the message proceeds.");
    await call("ping", {}, alice, sid);
    await logs(["PDP", "COAZ"], "The server logged no mapping and no PDP request for this call.");
  });

  await step(
    "Failing closed",
    "resources/templates/list",
    "An unknown method failing closed",
    async () => {
      p("The binding defines no default mapping for this method, so it is unknown and denied. See the conformance note in [README.md](README.md#conformance-notes).");
      const r = await call("resources/templates/list", {}, alice, sid);
      await drain([]);
      code("json", pretty(r.body.error));
    },
  );

  await step("Failing closed", "A call with no access token", "A mapping error, not a denial", async () => {
    p("Without a validated token the `token` variable cannot be populated, so the AuthZEN request cannot be constructed. That is a mapping error, and the PDP is never reached.");
    const r = await call("tools/call", {
      name: "get_customer",
      arguments: { customer_id: "cust-123" },
    });
    await drain([]);
    code("json", pretty(r.body.error));
  });

  await step("Failing closed", "A call with an expired access token", "Token validation", async () => {
    const r = await call(
      "tools/call",
      { name: "get_customer", arguments: { customer_id: "cust-123" } },
      await mintToken(ALICE, "-1h"),
    );
    await drain([]);
    code("json", pretty(r.body.error));
  });

  stopServer();
  await startServer({ AUTHZEN_DISABLE_EVALUATIONS_API: "true" });

  await step(
    "PDP with no batch endpoint",
    "transfer_customer with AUTHZEN_DISABLE_EVALUATIONS_API set",
    "One Access Evaluation per entry",
    async () => {
      p("This step restarts the server with the batch endpoint disabled and repeats step 5. The mapping is unchanged. The PEP issues one Access Evaluation per entry and applies the top-level subject and context to each.");
      const sid2 = await openSession(alice);
      await call("tools/call", { name: "transfer_customer", arguments: TRANSFER_ARGS }, alice, sid2);
      await logs(["PDP", "COAZ"]);
      p("Note the endpoint: `/access/v1/evaluation` twice, rather than one call to `/access/v1/evaluations`. The result is identical to step 5.");
    },
  );
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

function render(): string {
  const out: string[] = [
    "<!-- Generated by scripts/demo.ts. Run `bun run demo` to regenerate. Do not edit by hand. -->",
    "",
    "# COAZ-MCP demo walkthrough",
    "",
    "This walkthrough runs the reference server against a live Cerbos PDP and shows, for each call, the mapping the PEP selected, the AuthZEN request it constructed, and the decision it enforced. Every output block below is captured from a real run.",
    "",
    "```sh",
    "docker compose up -d   # Cerbos PDP, with the policies in policies/",
    "bun install",
    "bun run demo",
    "```",
    "",
    `The script starts its own JWKS endpoint and MCP server on ports ${JWKS_PORT} and ${MCP_PORT}, mints one access token per persona, runs the sequence below, and rewrites this file. It does not interfere with a server started by \`bun run start\`.`,
    "",
    "See [README.md](README.md) for the binding rules these steps exercise.",
    "",
    "## Coverage",
    "",
    "| Step | Shows |",
    "|------|-------|",
    ...sections.map((s) => `| ${s.n} | ${s.covers} |`),
    "",
  ];

  let group = "";
  for (const s of sections) {
    if (s.group !== group) {
      group = s.group;
      out.push(`## ${group}`, "");
    }
    out.push(`### ${s.n}. ${s.title}`, "", ...s.body);
  }

  out.push(
    "## Driving the server manually",
    "",
    "To use the MCP Inspector or another client instead of the script, follow [Running the demo](README.md#running-the-demo) in the README. The tokens printed by `bun run tokens` carry the same persona claims the script uses.",
    "",
    "## Related tests",
    "",
    "The demo shows behavior. The test suite asserts it.",
    "",
    "| File | Scope |",
    "|------|-------|",
    "| `test/mapping.test.ts` | Envelopes, the literal and expression discriminator, subject anchoring and substitution, `aud` narrowing, and the error categories, against a stub PDP |",
    "| `test/e2e.test.ts` | The same paths as this walkthrough, against a running Cerbos PDP |",
    "",
    "```sh",
    "docker compose up -d",
    "bun test",
    "```",
    "",
  );

  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

// --------------------------------------------------------------------------

async function main(): Promise<void> {
  const discovery = await fetch(`${PDP_URL}/.well-known/authzen-configuration`).catch(
    () => undefined,
  );
  if (!discovery?.ok) {
    console.error(`No AuthZEN PDP at ${PDP_URL}. Run: docker compose up -d`);
    process.exit(1);
  }

  const kp = await generateKeyPair("RS256");
  signingKey = kp.privateKey;
  const jwk = await exportJWK(kp.publicKey);
  Object.assign(jwk, { kid: "demo-key", alg: "RS256", use: "sig" });
  const app = new Hono();
  app.get("/.well-known/jwks.json", (c) => c.json({ keys: [jwk] }));
  jwks = serve({ fetch: app.fetch, port: JWKS_PORT });

  console.error(`Running walkthrough against ${PDP_URL}`);
  await walkthrough();

  const doc = render();
  if (process.argv.includes("--stdout")) {
    console.log(doc);
  } else {
    await Bun.write(OUT, doc);
    console.error(`\nWrote ${OUT} (${doc.split("\n").length} lines, ${sections.length} steps)`);
  }
}

try {
  await main();
} finally {
  stopServer();
  jwks!?.close();
}
process.exit(0);
