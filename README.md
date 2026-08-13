# COAZ-MCP reference server

This server implements [COAZ-MCP](https://openid.github.io/authzen/authzen-coaz-mcp-binding-1_0.html), the COAZ binding for the Model Context Protocol. Every MCP message is authorized by an AuthZEN Policy Decision Point (PDP) before it takes effect, and a tool can declare in its own input schema how it is to be authorized.

COAZ-MCP is a binding of the protocol-neutral [COAZ framework](https://openid.github.io/authzen/authzen-coaz-framework-1_0.html). Both are OpenID AuthZEN drafts. The constructed request and the decision response are defined by the [AuthZEN Authorization API](https://openid.net/specs/authorization-api-1_0.html).

The demo runs against a [Cerbos PDP](https://cerbos.dev), which implements that API.

![How an MCP call becomes an authorization decision](docs/coaz-flow.svg)

<sub>Diagram source: [`docs/coaz-flow.html`](docs/coaz-flow.html)</sub>

[DEMO.md](DEMO.md) is a narrated walkthrough of that flow, showing the mapping the PEP selected, the AuthZEN request it constructed, and the decision it enforced for each call. `bun run demo` runs the sequence against a live PDP and rewrites the file from the result, so it is generated rather than maintained by hand.

## Authorization flow

A mapping is a template for an AuthZEN request in which any leaf value can be an expression. Authorization is the resolution of that template against a live request. It runs at the JSON-RPC layer in `src/index.ts`, before a message reaches the MCP SDK.

Two operations bypass it. `ping` and all notifications (`notifications/*`) are pass-through operations. That set is exhaustive: no other method proceeds without a decision.

### Input variables

Expressions reference two variables and no others.

| Variable | Source |
|----------|--------|
| `params` | The `params` object of the JSON-RPC request. For `tools/call` this holds `params.name` and `params.arguments`. |
| `token` | The complete decoded claims of the access token. |

The access token is validated before its claims are read. Its signature, issuer, audience, and expiry must all pass. A missing or invalid token means the AuthZEN request cannot be constructed, which is a mapping error rather than a denial.

### Mapping selection

A tool declares a mapping by carrying `x-authzen-mapping` inside its `inputSchema`. The presence of that key is the only marker. There is no separate flag, and its absence means the default mapping applies.

A declared mapping overrides the default `tools/call` mapping for that tool alone. A default mapping is fixed by the binding, one per MCP method. See [Default mappings](#default-mappings).

A method that is neither pass-through nor mapped is denied, so methods introduced by future MCP versions fail closed.

A declared mapping travels in the `tools/list` response. A gateway can therefore enforce a mapping authored by a server whose business logic it does not know, and a client can read how a call will be authorized before making it.

### Envelopes

A mapping is a JSON object with exactly one top-level member, its envelope. The envelope key names the AuthZEN API to call, and its value templates that API's request body.

| Envelope | AuthZEN API | Use |
|----------|-------------|-----|
| `evaluation` | Access Evaluation | One decision. Every default mapping uses it, and it is RECOMMENDED for declared mappings that need one decision. |
| `evaluations` | Access Evaluations | A tool whose single invocation requires several decisions. |

A mapping with no top-level member, with more than one, or with an unrecognised key is malformed and is a mapping error.

```json
{
  "evaluation": {
    "subject":  { "type": "identity", "id": "$token.sub" },
    "action":   { "name": "get_customer" },
    "resource": { "type": "customer", "id": "$params.arguments.customer_id" },
    "context":  { "agent": "$token.?client_id" }
  }
}
```

### Literals and expressions

Every leaf value is a literal or an expression, distinguished by one character.

- A string beginning with `$` is a [CEL](https://cel.dev/) expression, and the text after the `$` is evaluated. Only the leading `$` is the discriminator, so the remainder is ordinary CEL: `$params.ref.type == 'ref/prompt' ? params.ref.name : params.ref.uri`.
- Any other value is a literal, used verbatim: `customer`, `10`, `true`.
- `$$50` denotes the literal string `$50`.

An expression must produce a single JSON value. Use CEL optional selection (`$token.?client_id`) for a field that can be absent, which omits the field when the key is missing. Plain selection on a missing key is an evaluation error, as is an expression that yields absent or null for a required field (`subject`, `action`, or `resource`).

Custom attributes belong under an object's `properties` key, not as siblings. The PEP rejects `subject.department` and accepts `subject.properties.department`.

CEL is evaluated with [`@marcbachmann/cel-js`](https://github.com/marcbachmann/cel-js), which supports optional types, the `has()` macro, ternaries, and list and map literals.

### Subject identity anchoring

`subject.id` is the binding's only trust-anchored field, enforced by verification. The PEP applies three rules in order.

1. **Omitted.** A mapping that omits `subject` or `subject.id` receives the default subject identifier, `$token.sub`, so every request carries a token-anchored subject. An omitted `subject.type` becomes `identity`.
2. **Anchored.** Where a mapping sets `subject.id` to the subject-identity claim, the PEP verifies that the resolved value equals that claim in the validated token. A mismatch is a mapping error and the PDP is not called. This prevents an MCP server, which is the party being authorized, from asserting the identity of a principal the caller never authenticated as.
3. **Overridden.** A mapping can source `subject.id` from elsewhere, for agentic deployments whose acting-user identity is not carried in a verifiable claim. The PEP cannot verify such a value, so it emits a warning. That identity is asserted by the mapping author rather than anchored to the token.

A mapping using the `evaluations` envelope must not set `subject` inside an entry. The single top-level subject applies to every decision, and a per-entry subject is rejected as a mapping error. This closes off identity smuggling.

Every other value a declared mapping produces is untrusted input to the PDP: `action`, `resource`, `context`, and all subject attributes except the verified `subject.id`, including `subject.type`. Policies must not treat them as authoritative for identity or privilege. See [Conformance notes](#conformance-notes).

Set `SUBJECT_IDENTITY_CLAIM` where the access token identifies the agent rather than the human user. The PEP then substitutes and verifies against that claim.

### PDP request

The envelope selects the endpoint. `evaluation` calls the Access Evaluation API and `evaluations` calls the Access Evaluations API. Both are discovered from `/.well-known/authzen-configuration`.

`resource.id` must resolve to a single string. Server-scoped mappings source it from `$token.aud`, which [RFC 7519](https://www.rfc-editor.org/rfc/rfc7519) permits to be an array. The PEP selects the member identifying this server, taken from `TOKEN_AUDIENCE`, and treats a failure to resolve exactly one value as a mapping error.

A PDP must advertise `access_evaluation_endpoint`. The batch endpoint is optional. Where a mapping uses the `evaluations` envelope and the PDP advertises no batch endpoint, the PEP issues one Access Evaluation per entry and applies the top-level defaults to each. Set `AUTHZEN_DISABLE_EVALUATIONS_API=true` to exercise that path.

### Decision enforcement

The message proceeds only when every decision is a permit. Otherwise it is refused, and the COAZ category is reported as a JSON-RPC 2.0 error whose `id` matches the request.

| Category | Condition | Code |
|----------|-----------|------|
| Mapping error | The PEP cannot construct a valid request: a bad or missing token, an expression failure, a `subject.id` mismatch, or a malformed mapping. | `-32602` |
| Authorization denial | The PDP denies any decision, or the method is unknown. | `-32001` |
| PDP communication error | The PEP cannot reach the PDP, or receives an invalid response. | `-32603` |

`-32001` lies in the JSON-RPC range reserved for implementation-defined server errors (`-32000` to `-32099`). A code outside that range is non-conformant. The binding also permits a `tools/call` denial to be surfaced as a tool result with `isError` set to `true`; set `COAZ_DENIAL_AS_TOOL_RESULT=true` for that behavior.

## Default mappings

Default mappings are defined in `src/coaz/default-mappings.ts`. Each uses the `evaluation` envelope, sets `subject` to `{ "type": "identity", "id": "$token.sub" }`, and sets `context.agent` to `$token.?client_id`.

| Method | `action.name` | `resource.type` / `resource.id` |
|--------|---------------|----------------------------------|
| `initialize` | `initialize` | `mcp_server` / `$token.aud`, plus `context.protocol_version` |
| `tools/list`, `resources/list`, `prompts/list`, `tasks/list` | the method name | `mcp_server` / `$token.aud` |
| `logging/setLevel` | `logging/setLevel` | `mcp_server` / `$token.aud`, plus `context.level` |
| `tools/call` | `tools/call` | `tool` / `$params.name` |
| `resources/read`, `resources/subscribe`, `resources/unsubscribe` | the method name | `resource` / `$params.uri` |
| `prompts/get` | `prompts/get` | `prompt` / `$params.name` |
| `completion/complete` | `completion/complete` | `prompt` or `resource`, selected from `params.ref.type` |
| `tasks/get`, `tasks/result`, `tasks/cancel` | the method name | `task` / `$params.taskId` |

Server-initiated requests (`sampling/createMessage`, `elicitation/create`, and `roots/list`) are out of scope for this version of the binding. They travel from server to client, where the client's access token is not the appropriate identity.

Every mapping, default and declared, is validated at startup, so a malformed mapping fails before the first request rather than on each one.

## Demo contents

| Primitive | Method gated | Behavior demonstrated |
|-----------|--------------|-----------------------|
| Tool with a declared mapping | `tools/call` | Per-tool `x-authzen-mapping` in both envelopes |
| Tool without a declared mapping | `tools/call` | The default mapping: `tool` resource, `identity` subject |
| Resource, static and templated | `resources/read` | Default mapping matching on `resource.id = params.uri` |
| Prompt | `prompts/get` | Default mapping matching on `resource.id = params.name` |
| Server-scoped methods | `initialize`, `tools/list` | Default mapping matching on `resource = mcp_server` |

### Tools

`get_customer` declares a mapping using the `evaluation` envelope. Access is role-based: `admin` and `agent` are permitted, and `viewer` is denied.

```json
{
  "subject":  { "type": "agent", "id": "bob@example.com" },
  "action":   { "name": "get_customer" },
  "resource": { "type": "customer", "id": "cust-123" },
  "context":  { "agent": "support-agent-v2" }
}
```

`transfer_customer` declares a mapping using the `evaluations` envelope. It requires `read` on the source region and `write` on the destination, and both decisions must permit. `properties.department` is taken from the access token. `policies/customer_region.yaml` requires the `admin` role and `department == "platform-ops"`, so an admin in another department is denied. The shared subject and context stay at the top level of the request.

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

`get_local_weather` carries no `x-authzen-mapping`, so the default `tools/call` mapping applies and the tool itself is the resource.

```json
{
  "subject":  { "type": "identity", "id": "charlie@example.com" },
  "action":   { "name": "tools/call" },
  "resource": { "type": "tool", "id": "get_local_weather" },
  "context":  { "agent": "dashboard-app" }
}
```

The subject here is the binding's `identity` subject rather than a server-declared role, so `policies/tool.yaml` permits the call for any authenticated caller, including `viewer`, who is denied `get_customer`.

### Resources and prompts

Resources and prompts use the default mappings. `policies/resource.yaml` and `policies/prompt.yaml` match on `request.resource.id`.

| URI or prompt name | Decision |
|--------------------|----------|
| `doc://public/readme` | permit |
| `doc://internal/runbook` | deny |
| `customers://index` | permit |
| `customer://{id}`, for example `customer://cust-123` | permit |
| `summarize_customer` | permit |
| `incident_report` | deny |

### Personas

`bun run tokens` signs one access token per persona.

| Name | Role | Department | `get_customer` | `transfer_customer` | `get_local_weather` |
|------|------|------------|----------------|---------------------|---------------------|
| alice | admin | platform-ops | permit | permit | permit |
| bob | agent | support | permit | deny, wrong role | permit |
| charlie | viewer | support | deny, wrong role | deny, wrong role | permit |

## Running the demo

Requires [Bun](https://bun.sh) and [Docker](https://docs.docker.com/get-docker/). Verified on Bun 1.3.

```sh
bun install
docker compose up -d        # Cerbos PDP, with the policies in policies/
bun run tokens              # signs a token per persona and serves JWKS; leave running
```

Start the server in a second terminal, using the environment variables printed by the token script.

```sh
JWKS_URI=http://localhost:9200/.well-known/jwks.json \
TOKEN_ISSUER=http://localhost:9200 \
TOKEN_AUDIENCE=coaz-mcp-server \
bun run start
```

Run `bun run inspect` to drive the server with the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), or connect any MCP client to `http://localhost:3000/mcp` with an `Authorization: Bearer <token>` header.

`bun run demo` needs neither of the two preceding steps. It starts its own JWKS endpoint and server on ports 9401 and 9400, drives the sequence recorded in [DEMO.md](DEMO.md), and shuts down.

### Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3000` | MCP server port |
| `PDP_URL` | `http://localhost:3592` | PDP base URL; discovery is at `/.well-known/authzen-configuration` |
| `JWKS_URI`, `TOKEN_ISSUER`, `TOKEN_AUDIENCE` | none | Access token validation. `TOKEN_AUDIENCE` is also this server's resource identifier. |
| `SUBJECT_IDENTITY_CLAIM` | `sub` | The subject-identity claim. Set an on-behalf-of claim where the token identifies the agent. |
| `AUTHZEN_DISABLE_EVALUATIONS_API` | `false` | Ignore the PDP's batch endpoint and split an `evaluations` mapping into one request per entry |
| `COAZ_DENIAL_AS_TOOL_RESULT` | `false` | Surface a `tools/call` denial as a tool result with `isError` instead of a JSON-RPC error |

### Log output

Each call is traced across these prefixes.

| Prefix | Stage |
|--------|-------|
| `[MCP]` | Transport and session lifecycle |
| `[AUTH]` | Access token verification |
| `[COAZ]` | The selected mapping and its envelope, then the decisions and the outcome |
| `[PDP]` | Discovery on the first call, then the constructed AuthZEN request and the response |
| `[COAZ WARN]` | A mapping set `subject.id` from a source the PEP cannot verify |
| `[TOOL]` | The tool handler, reached only after a permit |

`docker compose logs -f` shows the matching Cerbos PDP decision audit trail.

### Tests

```sh
docker compose up -d
bun run typecheck
bun test
```

`test/mapping.test.ts` checks the binding's rules against a stub PDP: envelopes, the discriminator, subject anchoring and substitution, `aud` narrowing, and the error categories. `test/e2e.test.ts` drives the running server against a Cerbos PDP, including the fallback for a PDP with no batch endpoint.

`.github/workflows/ci.yml` runs both suites on every push and pull request, then regenerates the walkthrough and fails when the result differs from the committed `DEMO.md`. A change in behavior that the walkthrough documents therefore breaks the build until the file is regenerated.

## Conformance notes

This implementation follows the drafts literally in three places where a reader might expect other behavior.

1. **`resources/templates/list` is denied.** It is a current MCP method, but the binding's default mapping table in §7 does not list it, so §7.9 applies and the method is unknown. Adding a local mapping would not be conformant, because the pass-through set is the only set that proceeds without a decision. Whether the omission is intended has not been confirmed with the specification authors.
2. **The `completion/complete` figure in §7.5 carries inner `$` signs**, in `... ? $params.ref.name : $params.ref.uri`. Under §4 only the leading `$` is the discriminator and the remainder is CEL, so this implementation uses the form without them.
3. **The demo policies decide on `subject.type`**, which a declared mapping supplies. §11.4 states that such attributes are untrusted. This is acceptable here because the server is its own PEP, so the mapping author and the enforcement point are the same party. Where a gateway enforces a server-authored mapping, a policy must decide on the verified `subject.id` instead. The constraint is recorded in `policies/customer.yaml`.

## Project structure

```
src/
  index.ts                  HTTP transport, mapping selection, JSON-RPC error transport
  server.ts                 MCP server setup, tool registration, tools/list
  auth/token.ts             Access token verification via JWKS
  authzen/client.ts         PDP client: discovery, Access Evaluation, Access Evaluations, fallback
  authzen/types.ts          AuthZEN request and response types
  coaz/pep.ts               PEP: resolution, subject anchoring, decision enforcement
  coaz/resolver.ts          Literal and expression resolution
  coaz/validate.ts          Mapping validation: envelope, shape, per-entry subject
  coaz/default-mappings.ts  Per-method default mappings and the pass-through set
  coaz/errors.ts            COAZ categories and their JSON-RPC codes
  coaz/types.ts             Mapping and tool types
  tools/                    Tool definitions and handlers
  resources/                Reference resources, static and templated
  prompts/                  Reference prompts
policies/                   Cerbos policies
scripts/tokens.ts           Token generation and JWKS server
scripts/demo.ts             Narrated walkthrough; generates DEMO.md
test/mapping.test.ts        Binding conformance tests against a stub PDP
test/e2e.test.ts            End-to-end tests against a Cerbos PDP
docs/coaz-flow.html         Flow diagram source
docs/coaz-flow.svg          Flow diagram, embedded above
DEMO.md                     Walkthrough transcript, generated by scripts/demo.ts
.github/workflows/ci.yml    Typecheck, tests, and the DEMO.md staleness check
```
