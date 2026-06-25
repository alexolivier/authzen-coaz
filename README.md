# COAZ Reference MCP Server

A reference implementation of the [COAZ Profile for the Model Context Protocol](https://github.com/openid/authzen/blob/main/profiles/authzen-mcp-profile-1_0.md), which is itself a profile of the protocol-neutral [COAZ framework](https://github.com/openid/authzen/blob/main/profiles/authzen-coaz-framework-1_0.md). It demonstrates how MCP tools can declare fine-grained authorization requirements via `x-authzen-mapping`, and how a Policy Enforcement Point (PEP) resolves those mappings into [AuthZEN Authorization API](https://openid.net/specs/authorization-api-1_0.html) requests against a Policy Decision Point (PDP).

This demo uses [Cerbos](https://cerbos.dev) as the AuthZEN-compatible PDP.

## What is COAZ?

COAZ (Compatible with OpenID AuthZen, pronounced "cozy") is a framework for mapping the information model of a protocol into an AuthZEN Subject-Action-Resource-Context (SARC) request. The MCP profile binds that framework to MCP's JSON-RPC information model, enabling MCP gateways and servers to perform fine-grained, parameter-level authorization checks before a message takes effect.

Each COAZ-enabled tool declares an `x-authzen-mapping` in its `inputSchema` that describes how tool arguments and JWT token claims map to an AuthZEN evaluation request:

```json
{
  "name": "get_customer",
  "coaz": true,
  "inputSchema": {
    "type": "object",
    "properties": {
      "customer_id": { "type": "string" }
    },
    "x-authzen-mapping": {
      "subject": { "type": "$token.role", "id": "$token.sub" },
      "context": { "agent": "$token.?client_id" },
      "evaluations": [
        {
          "resource": {
            "type": "customer",
            "id": "$params.arguments.customer_id"
          }
        }
      ]
    }
  }
}
```

### Literals and expressions

Every leaf value in a mapping is either a **literal** or a **CEL expression**, distinguished syntactically per the profile:

- A string beginning with a single `$` is a [CEL](https://cel.dev/) expression; the text after the `$` is evaluated (e.g. `$token.sub`, `$params.arguments.customer_id`).
- Any other value is a literal, used verbatim (e.g. `customer`, `read`, the number `10`, `true`).
- To write a literal string that begins with `$`, double the leading `$`: `$$50` denotes the literal `$50`.

Expressions are evaluated against a context containing `params` (the JSON-RPC `params` object — for `tools/call` this exposes `params.arguments` and `params.name`) and `token` (the caller's decoded JWT claims). Selecting a field that may be absent uses CEL **optional selection** (`$token.?client_id`); an absent optional causes its field to be omitted from the request, while selecting a missing field without `.?` is a mapping error. If `action` is omitted on an evaluation entry, it defaults to `{ "name": "<tool_name>" }`.

CEL is evaluated with [`@marcbachmann/cel-js`](https://github.com/marcbachmann/cel-js), which supports optional types, the `has()` macro, ternaries, and list/map literals.

### Trust-anchored subject identity

`subject.id` is **trust-anchored** by verification ([framework §3.8](https://github.com/openid/authzen/blob/main/profiles/authzen-coaz-framework-1_0.md)). Every mapping must set `subject.id` to an expression resolving to the subject-identity claim — `$token.sub` by default — and the PEP verifies that the resolved value equals that claim in the validated token. A mismatch, an absent `subject.id`, or a per-evaluation `subject` is a mapping error. This stops a declared mapping from asserting the identity of a principal the caller never authenticated as. Every other declared attribute (`subject.type`, `action`, `resource`, `context`) is untrusted input to the PDP. If a mapping omits `subject.type`, the PEP supplies `identity`.

A deployment where the access token's `sub` identifies the *agent* rather than the human user can designate an on-behalf-of claim via the `SUBJECT_IDENTITY_CLAIM` environment variable; the PEP then verifies `subject.id` against that claim instead.

## Default mappers

Tool-level `x-authzen-mapping` only covers `tools/call`. For every other in-scope MCP JSON-RPC method (`initialize`, `tools/list`, `resources/read`, `prompts/get`, `tasks/get`, etc.), the server applies a built-in default mapping defined in `src/coaz/default-mappings.ts`. These follow the conventions in the MCP profile:

- `subject` is always `{ type: "identity", id: "$token.sub" }`.
- `context.agent` is the JWT `client_id`, via optional selection (`$token.?client_id`) so it is omitted when the token has no `client_id`.
- `resource` is `mcp_server` (id = `$token.aud`) for server-scoped methods, or the specific MCP primitive for resource/prompt/task methods (e.g. `resource.id = $params.uri` for `resources/read`).
- `action.name` is the JSON-RPC method name (or, for the default `tools/call` mapping that fires on non-COAZ tools, the tool name from `$params.name`).

Authorization runs at the JSON-RPC layer in `src/index.ts` before the request reaches the MCP SDK.

- **Pass-through operations** proceed without a PDP call: `ping` and all notifications (`notifications/*`, which carry no `id`).
- **Unknown methods** — anything that is neither pass-through nor mapped — are **denied** and fail closed, so methods added by future MCP versions never bypass authorization.
- **Server-initiated requests** (`sampling/createMessage`, `elicitation/create`, `roots/list`) are out of scope for this profile version and have no default mapping.

For `tools/call` on a COAZ tool, the per-tool `x-authzen-mapping` overrides the default `tools/call` mapping for that tool only.

The `policies/mcp_server.yaml` Cerbos policy permits framework methods (`initialize`, `tools/list`, etc.) for any holder of a valid token. Production deployments would write more restrictive policies.

### Error handling

The PEP reports the three COAZ error categories as JSON-RPC 2.0 error responses, always failing closed:

| Category | When | JSON-RPC code |
|----------|------|---------------|
| Mapping error | Cannot construct a valid request (bad/missing token, expression failure, `subject.id` mismatch, malformed mapping) | `-32602` |
| Authorization denial | PDP returns a deny for any evaluation, or the method is unknown | `-32001` |
| PDP communication error | PEP cannot reach the PDP or gets an invalid response | `-32603` |

For a `tools/call`, an authorization denial may instead be surfaced as a tool result with `isError: true` (as this server does), per the profile.

## Demo MCP primitives

The reference server exposes one example of each MCP primitive that supports server-side authorization, so each AuthZEN check is exercised end-to-end against the PDP.

| Primitive | Method(s) gated | What it demonstrates |
|-----------|-----------------|----------------------|
| Tool | `tools/call` | Per-tool `x-authzen-mapping` (RBAC and ABAC + multi-evaluation) |
| Resource (static) | `resources/read` | Default mapper checks `resource.id = params.uri` per URI |
| Resource (template) | `resources/read` | Same default mapper applied to a templated URI like `customer://{id}` |
| Prompt | `prompts/get` | Default mapper checks `resource.id = params.name` per prompt name |
| Server-scoped methods | `initialize`, `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`, … | Default mapper checks `resource = mcp_server` |

Resources and prompts use the **default mappers** in `src/coaz/default-mappings.ts` rather than declaring their own `x-authzen-mapping` — that's how the AuthZEN-MCP profile expects most non-tool primitives to work. Per-item authorization comes from the Cerbos policies, which match on `request.resource.id` (the URI / prompt name).

## Demo tools

The PEP always calls the AuthZEN batch `evaluations` endpoint, whether the mapping declares one entry or many. The PDP must advertise `access_evaluations_endpoint` in its `.well-known/authzen-configuration`.

### `get_customer` — RBAC, single evaluation

Looks up a customer by ID. Demonstrates role-based access control: `admin` and `agent` roles are permitted, `viewer` is denied.

The `x-authzen-mapping` produces an AuthZEN `evaluations` request with one entry:

```json
{
  "subject": { "type": "agent", "id": "bob@example.com" },
  "context": { "agent": "support-agent-v2" },
  "evaluations": [
    {
      "action":   { "name": "get_customer" },
      "resource": { "type": "customer", "id": "cust-123" }
    }
  ]
}
```

### `transfer_customer` — ABAC + multi-evaluation

Transfers a customer between regions. Requires `read` on the source region and `write` on the destination region. Demonstrates two things:

**Multi-evaluation** — The mapping declares two entries in the `evaluations` array. Both checks must pass.

**Attribute-based access control** — The subject's `properties.department` is sourced from the JWT (`$token.department`). The PDP policy requires `admin` role AND `department == "platform-ops"`. An admin in the wrong department is denied.

```json
{
  "subject": { "type": "admin", "id": "alice@example.com", "properties": { "department": "platform-ops" } },
  "context": { "agent": "support-agent-v2" },
  "evaluations": [
    { "action": { "name": "read" },  "resource": { "type": "customer_region", "id": "us-west-2" } },
    { "action": { "name": "write" }, "resource": { "type": "customer_region", "id": "eu-west-1" } }
  ]
}
```

## Demo resources

Three static resources plus a template, all gated by the default `resources/read` mapper. The `policies/resource.yaml` policy permits the `identity` role only when `request.resource.id` (the URI) starts with `doc://public/`, `customers://`, or `customer://`.

| URI | Allowed |
|-----|---------|
| `doc://public/readme` | yes |
| `doc://internal/runbook` | denied |
| `customers://index` | yes |
| `customer://{id}` (template, e.g. `customer://cust-123`) | yes |

## Demo prompts

Two prompts gated by the default `prompts/get` mapper. The `policies/prompt.yaml` policy permits the `identity` role only when `request.resource.id` (the prompt name) is `summarize_customer`.

| Prompt | Allowed |
|--------|---------|
| `summarize_customer` | yes |
| `incident_report` | denied |

## Demo personas

| Name | Role | Department | `get_customer` | `transfer_customer` |
|------|------|------------|----------------|---------------------|
| alice | admin | platform-ops | allowed | allowed |
| bob | agent | support | allowed | denied (wrong role) |
| charlie | viewer | support | denied (wrong role) | denied (wrong role) |

## Prerequisites

- [Bun](https://bun.sh) v1.0+
- [Docker](https://docs.docker.com/get-docker/) (for the Cerbos PDP)

## Running the demo

### 1. Install dependencies

```sh
bun install
```

### 2. Start the PDP

```sh
docker compose up -d
```

This starts [Cerbos](https://cerbos.dev) with the policies in `policies/` and audit decision logs to stdout. View them with:

```sh
docker compose logs -f
```

### 3. Generate tokens and start the JWKS server

```sh
bun run tokens
```

This generates signed JWTs for each persona and serves the JWKS endpoint. Keep this running — the MCP server needs it to verify tokens.

The output will show the tokens and the env vars needed for the next step.

### 4. Start the MCP server

In a separate terminal, using the env vars printed by the token script:

```sh
JWKS_URI=http://localhost:9200/.well-known/jwks.json \
TOKEN_ISSUER=http://localhost:9200 \
TOKEN_AUDIENCE=coaz-mcp-server \
bun run start
```

### 5. Make requests

Use the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) to interact with the server:

```sh
bun run inspect
```

Or connect any MCP client to `http://localhost:3000/mcp`, passing an `Authorization: Bearer <token>` header with one of the tokens from step 3.

### What to look for

The MCP server console shows the full authorization flow for each tool call:

1. **`[TOOL]`** — The tool name and arguments
2. **`[AUTH]`** — JWT verification (subject and role from the token)
3. **`[COAZ]`** — The `x-authzen-mapping` from the tool definition, then the resolved AuthZEN request with CEL expressions evaluated against tool arguments and token claims
4. **`[PDP]`** — AuthZEN endpoint discovery (on first call)
5. **`[COAZ]`** — The AuthZEN response with the PDP's decision

The Cerbos container logs (`docker compose logs -f`) show the corresponding decision audit trail with the matched policy.

## Running tests

The e2e tests require the PDP to be running:

```sh
docker compose up -d
bun test
```

## Project structure

```
src/
  index.ts              HTTP server, session management
  server.ts             MCP server setup, tool registration
  auth/token.ts         JWT verification via JWKS
  authzen/client.ts     AuthZEN PDP client (discovery + evaluations)
  authzen/types.ts      AuthZEN request/response types
  coaz/pep.ts           Policy Enforcement Point — resolves mappings, verifies subject, calls PDP
  coaz/resolver.ts      Literal/expression resolution (CEL via @marcbachmann/cel-js)
  coaz/errors.ts        COAZ error categories and JSON-RPC error codes
  coaz/default-mappings.ts  Built-in per-method default mappings
  coaz/schema.ts        Zod validation of x-authzen-mapping
  coaz/types.ts         COAZ type definitions
  tools/                Tool definitions and handlers
  resources/            Reference resources (static + template)
  prompts/              Reference prompts
policies/               Cerbos policy files
scripts/tokens.ts       Token generation + JWKS server
test/e2e.test.ts        End-to-end tests
spec.md                 The COAZ MCP profile specification
```
