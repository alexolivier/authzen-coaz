import { describe, it, expect } from "bun:test";
import type { AuthZenClient } from "../src/authzen/client.js";
import type {
  Decision,
  EvaluationRequest,
  EvaluationsRequest,
} from "../src/authzen/types.js";
import { DEFAULT_MAPPINGS, isPassThrough } from "../src/coaz/default-mappings.js";
import {
  COAZ_AUTHORIZATION_DENIAL,
  COAZ_MAPPING_ERROR,
  COAZ_PDP_ERROR,
  CoazError,
} from "../src/coaz/errors.js";
import { enforceMapping } from "../src/coaz/pep.js";
import { resolveMapping } from "../src/coaz/resolver.js";
import { parseMapping } from "../src/coaz/validate.js";
import { tools } from "../src/tools/registry.js";

const TOKEN = {
  sub: "alice@example.com",
  client_id: "http://agentprovider.com/agent-app-id",
  iss: "https://auth.example.com",
  aud: "https://mcp.example.com",
  role: "admin",
  exp: 1750000000,
};

const PARAMS = {
  name: "get_customer",
  arguments: { id: "cust-12345", case: "case-67890" },
};

/** A PDP stub that records the last request and returns canned decisions. */
function stubPdp(outcome: Decision[] | Error) {
  const calls: Array<{ api: "evaluation" | "evaluations"; request: unknown }> = [];
  const respond = (api: "evaluation" | "evaluations", request: unknown) => {
    calls.push({ api, request });
    if (outcome instanceof Error) return Promise.reject(outcome);
    return Promise.resolve(outcome);
  };
  const client = {
    evaluation: (r: EvaluationRequest) => respond("evaluation", r),
    evaluations: (r: EvaluationsRequest) => respond("evaluations", r),
  } as unknown as AuthZenClient;
  return { client, calls };
}

const PERMIT: Decision[] = [{ decision: true }];

async function enforce(
  mapping: unknown,
  outcome: Decision[] | Error = PERMIT,
  vars: {
    params?: Record<string, unknown>;
    token?: Record<string, unknown>;
    subjectIdentityClaim?: string;
  } = {},
) {
  const pdp = stubPdp(outcome);
  await enforceMapping(
    parseMapping(mapping),
    { params: vars.params ?? PARAMS, token: vars.token ?? TOKEN },
    pdp.client,
    {
      subjectIdentityClaim: vars.subjectIdentityClaim ?? "sub",
      serverResourceId: "https://mcp.example.com",
    },
  );
  return pdp;
}

function codeOf(fn: () => unknown | Promise<unknown>): Promise<number> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => -1,
      (err) => (err instanceof CoazError ? err.code : -1),
    );
}

describe("mapping envelopes ({{COAZMCP}} 5)", () => {
  it("accepts the evaluation envelope", () => {
    // #given / #when
    const parsed = parseMapping({
      evaluation: {
        subject: { type: "identity", id: "$token.sub" },
        action: { name: "read" },
        resource: { type: "document", id: "$params.arguments.id" },
      },
    });

    // #then
    expect(parsed.envelope).toBe("evaluation");
  });

  it("accepts the evaluations envelope", () => {
    const parsed = parseMapping({
      evaluations: {
        subject: { type: "identity", id: "$token.sub" },
        evaluations: [
          { action: { name: "read" }, resource: { type: "folder", id: "a" } },
          { action: { name: "write" }, resource: { type: "folder", id: "b" } },
        ],
      },
    });

    expect(parsed.envelope).toBe("evaluations");
  });

  it("rejects a mapping with no envelope", async () => {
    // #given — the pre-envelope shape, a bare request body
    const mapping = { subject: { id: "$token.sub" }, evaluations: [] };

    // #then — more than one top-level member is malformed
    expect(await codeOf(() => parseMapping(mapping))).toBe(COAZ_MAPPING_ERROR);
  });

  it("rejects an unknown envelope key", async () => {
    expect(
      await codeOf(() => parseMapping({ search: { subject: {}, action: {} } })),
    ).toBe(COAZ_MAPPING_ERROR);
  });

  it("rejects a mapping missing a required field", async () => {
    expect(
      await codeOf(() =>
        parseMapping({ evaluation: { subject: { id: "$token.sub" }, action: { name: "read" } } }),
      ),
    ).toBe(COAZ_MAPPING_ERROR);
  });

  it("rejects a custom attribute added as a sibling instead of under properties", async () => {
    // #given — {{COAZFW}} 2.3 requires custom attributes under `properties`
    const mapping = {
      evaluation: {
        subject: { type: "identity", id: "$token.sub", department: "$token.department" },
        action: { name: "read" },
        resource: { type: "document", id: "d1" },
      },
    };

    expect(await codeOf(() => parseMapping(mapping))).toBe(COAZ_MAPPING_ERROR);
  });

  it("rejects a per-entry subject ({{COAZMCP}} 8)", async () => {
    // #given — identity smuggling: a second subject hidden in an entry
    const mapping = {
      evaluations: {
        subject: { type: "identity", id: "$token.sub" },
        evaluations: [
          {
            subject: { type: "identity", id: "root@example.com" },
            action: { name: "read" },
            resource: { type: "folder", id: "a" },
          },
        ],
      },
    };

    expect(await codeOf(() => parseMapping(mapping))).toBe(COAZ_MAPPING_ERROR);
  });

  it("accepts an entry that inherits a top-level action default", () => {
    const parsed = parseMapping({
      evaluations: {
        subject: { type: "identity", id: "$token.sub" },
        action: { name: "read" },
        evaluations: [{ resource: { type: "folder", id: "a" } }],
      },
    });

    expect(parsed.envelope).toBe("evaluations");
  });
});

describe("literals and expressions ({{COAZMCP}} 4)", () => {
  function resolveEvaluation(resource: Record<string, unknown>) {
    const resolved = resolveMapping(
      parseMapping({
        evaluation: {
          subject: { type: "identity", id: "$token.sub" },
          action: { name: "read" },
          resource,
        },
      }),
      { params: PARAMS, token: TOKEN },
    );
    return (resolved.request as EvaluationRequest).resource;
  }

  it("evaluates a $-prefixed string as CEL", () => {
    expect(resolveEvaluation({ type: "customer", id: "$params.arguments.id" }).id).toBe(
      "cust-12345",
    );
  });

  it("uses a bare string verbatim", () => {
    expect(resolveEvaluation({ type: "customer", id: "params.arguments.id" }).id).toBe(
      "params.arguments.id",
    );
  });

  it("unescapes $$ to a literal $", () => {
    expect(resolveEvaluation({ type: "price", id: "$$50" }).id).toBe("$50");
  });

  it("evaluates a conditional", () => {
    expect(
      resolveEvaluation({
        type: "customer",
        id: "$params.arguments.id",
        properties: { tier: "$params.arguments.id == 'cust-12345' ? 'gold' : 'standard'" },
      }).properties,
    ).toEqual({ tier: "gold" });
  });

  it("omits a field whose optional selection finds nothing", () => {
    const resource = resolveEvaluation({
      type: "customer",
      id: "$params.arguments.id",
      properties: { region: "$params.arguments.?region" },
    });

    expect(resource.properties).toEqual({});
  });

  it("is a mapping error to select a missing key without .?", async () => {
    expect(
      await codeOf(() => resolveEvaluation({ type: "customer", id: "$params.arguments.region" })),
    ).toBe(COAZ_MAPPING_ERROR);
  });

  it("is a mapping error when a required field resolves to absent", async () => {
    expect(
      await codeOf(() => resolveEvaluation({ type: "$params.?missing", id: "x" })),
    ).toBe(COAZ_MAPPING_ERROR);
  });
});

describe("subject anchoring ({{COAZMCP}} 8, 9)", () => {
  const action = { name: "read" };
  const resource = { type: "customer", id: "$params.arguments.id" };

  it("verifies subject.id against the subject-identity claim", async () => {
    // #when
    const pdp = await enforce({
      evaluation: { subject: { type: "identity", id: "$token.sub" }, action, resource },
    });

    // #then
    const sent = pdp.calls[0]!.request as EvaluationRequest;
    expect(sent.subject).toEqual({ type: "identity", id: "alice@example.com" });
  });

  it("is a mapping error when the token carries no subject-identity claim", async () => {
    // #given — nothing to anchor or substitute the subject identity from
    const { sub, ...withoutSub } = TOKEN;
    const code = await codeOf(() =>
      enforce({ evaluation: { subject: { id: "$token.?sub" }, action, resource } }, PERMIT, {
        token: withoutSub,
      }),
    );

    expect(code).toBe(COAZ_MAPPING_ERROR);
  });

  it("anchors to a designated on-behalf-of claim ({{COAZMCP}} 3.1)", async () => {
    // #given — a token issued to the agent, carrying the acting user separately
    const token = { ...TOKEN, sub: "agent@example.com", act_sub: "alice@example.com" };

    // #when
    const pdp = await enforce(
      { evaluation: { subject: { type: "identity", id: "$token.act_sub" }, action, resource } },
      PERMIT,
      { token, subjectIdentityClaim: "act_sub" },
    );

    // #then — the subject is the human user; the agent stays in the context
    expect((pdp.calls[0]!.request as EvaluationRequest).subject.id).toBe("alice@example.com");
  });

  it("substitutes the designated on-behalf-of claim when the mapping omits subject", async () => {
    const pdp = await enforce({ evaluation: { action, resource } }, PERMIT, {
      token: { ...TOKEN, sub: "agent@example.com", act_sub: "alice@example.com" },
      subjectIdentityClaim: "act_sub",
    });

    expect((pdp.calls[0]!.request as EvaluationRequest).subject.id).toBe("alice@example.com");
  });

  it("substitutes the claim when the mapping omits subject entirely", async () => {
    const pdp = await enforce({ evaluation: { action, resource } });

    const sent = pdp.calls[0]!.request as EvaluationRequest;
    expect(sent.subject).toEqual({ id: "alice@example.com", type: "identity" });
  });

  it("substitutes the claim when the mapping omits subject.id", async () => {
    const pdp = await enforce({
      evaluation: { subject: { type: "$token.role" }, action, resource },
    });

    const sent = pdp.calls[0]!.request as EvaluationRequest;
    expect(sent.subject).toEqual({ type: "admin", id: "alice@example.com" });
  });

  it("supplies identity when the mapping omits subject.type", async () => {
    const pdp = await enforce({
      evaluation: { subject: { id: "$token.sub" }, action, resource },
    });

    expect((pdp.calls[0]!.request as EvaluationRequest).subject.type).toBe("identity");
  });

  it("allows an unverifiable override, which the PEP warns about", async () => {
    // #given — the edge case of {{COAZMCP}} 8: an identity carried outside the
    // subject-identity claim
    const pdp = await enforce({
      evaluation: {
        subject: { type: "identity", id: "$token.client_id" },
        action,
        resource,
      },
    });

    // #then — permitted, but asserted by the mapping author rather than anchored
    const sent = pdp.calls[0]!.request as EvaluationRequest;
    expect(sent.subject.id).toBe(TOKEN.client_id);
  });
});

describe("resource.id narrowing ({{COAZMCP}} 7)", () => {
  const serverScoped = {
    evaluation: {
      subject: { type: "identity", id: "$token.sub" },
      action: { name: "tools/list" },
      resource: { type: "mcp_server", id: "$token.aud" },
    },
  };

  it("selects the server-identifying member of a multi-valued aud", async () => {
    const pdp = await enforce(serverScoped, PERMIT, {
      token: { ...TOKEN, aud: ["https://other.example.com", "https://mcp.example.com"] },
    });

    expect((pdp.calls[0]!.request as EvaluationRequest).resource.id).toBe(
      "https://mcp.example.com",
    );
  });

  it("is a mapping error when aud cannot be narrowed to one value", async () => {
    const code = await codeOf(() =>
      enforce(serverScoped, PERMIT, {
        token: { ...TOKEN, aud: ["https://a.example.com", "https://b.example.com"] },
      }),
    );

    expect(code).toBe(COAZ_MAPPING_ERROR);
  });
});

describe("envelope routing and enforcement ({{COAZMCP}} 9)", () => {
  it("sends an evaluation envelope to the Access Evaluation API", async () => {
    const pdp = await enforce({
      evaluation: {
        subject: { type: "identity", id: "$token.sub" },
        action: { name: "read" },
        resource: { type: "customer", id: "$params.arguments.id" },
      },
    });

    expect(pdp.calls[0]!.api).toBe("evaluation");
  });

  it("sends an evaluations envelope to the Access Evaluations API", async () => {
    const pdp = await enforce(
      {
        evaluations: {
          subject: { type: "identity", id: "$token.sub" },
          context: { agent: "$token.?client_id" },
          evaluations: [
            { action: { name: "read" }, resource: { type: "obj", id: "$params.arguments.id" } },
            { action: { name: "write" }, resource: { type: "obj", id: "$params.arguments.case" } },
          ],
        },
      },
      [{ decision: true }, { decision: true }],
    );

    // #then — shared subject and context stay at the top level ({{COAZMCP}} 8.2)
    expect(pdp.calls[0]!.api).toBe("evaluations");
    expect(pdp.calls[0]!.request).toEqual({
      subject: { type: "identity", id: "alice@example.com" },
      context: { agent: TOKEN.client_id },
      evaluations: [
        { action: { name: "read" }, resource: { type: "obj", id: "cust-12345" } },
        { action: { name: "write" }, resource: { type: "obj", id: "case-67890" } },
      ],
    });
  });

  it("denies when any decision is a deny", async () => {
    const code = await codeOf(() =>
      enforce(
        {
          evaluations: {
            subject: { type: "identity", id: "$token.sub" },
            evaluations: [
              { action: { name: "read" }, resource: { type: "obj", id: "a" } },
              { action: { name: "write" }, resource: { type: "obj", id: "b" } },
            ],
          },
        },
        [{ decision: true }, { decision: false }],
      ),
    );

    expect(code).toBe(COAZ_AUTHORIZATION_DENIAL);
  });

  it("reports an unreachable PDP as a communication error", async () => {
    const code = await codeOf(() =>
      enforce(
        {
          evaluation: {
            subject: { type: "identity", id: "$token.sub" },
            action: { name: "read" },
            resource: { type: "customer", id: "x" },
          },
        },
        new Error("connect ECONNREFUSED"),
      ),
    );

    expect(code).toBe(COAZ_PDP_ERROR);
  });
});

describe("default mappings ({{COAZMCP}} 7)", () => {
  it("every default mapping is well-formed and uses the evaluation envelope", () => {
    for (const [method, mapping] of Object.entries(DEFAULT_MAPPINGS)) {
      expect(parseMapping(mapping).envelope, method).toBe("evaluation");
    }
  });

  it("authorizes tools/call as the method, with the tool as the resource", async () => {
    // #when — the default mapping, which applies to a tool declaring none
    const pdp = await enforce(DEFAULT_MAPPINGS["tools/call"], PERMIT, {
      params: { name: "get_local_weather", arguments: { zip: "94107" } },
    });

    // #then
    const sent = pdp.calls[0]!.request as EvaluationRequest;
    expect(sent.action).toEqual({ name: "tools/call" });
    expect(sent.resource).toEqual({ type: "tool", id: "get_local_weather" });
    expect(sent.context).toEqual({ agent: TOKEN.client_id });
  });

  it("selects the completion reference target from the ref type", async () => {
    const prompt = await enforce(DEFAULT_MAPPINGS["completion/complete"], PERMIT, {
      params: { ref: { type: "ref/prompt", name: "summarize_customer" } },
    });
    const resource = await enforce(DEFAULT_MAPPINGS["completion/complete"], PERMIT, {
      params: { ref: { type: "ref/resource", uri: "customer://cust-123" } },
    });

    expect((prompt.calls[0]!.request as EvaluationRequest).resource).toEqual({
      type: "prompt",
      id: "summarize_customer",
    });
    expect((resource.calls[0]!.request as EvaluationRequest).resource).toEqual({
      type: "resource",
      id: "customer://cust-123",
    });
  });

  it("defines no mapping for methods outside the binding", () => {
    // #then — resources/templates/list falls under Unknown Methods (7.9)
    expect(DEFAULT_MAPPINGS["resources/templates/list"]).toBeUndefined();
    expect(isPassThrough("resources/templates/list")).toBe(false);
  });

  it("treats ping and notifications as pass-through (7.8)", () => {
    expect(isPassThrough("ping")).toBe(true);
    expect(isPassThrough("notifications/initialized")).toBe(true);
    expect(isPassThrough("tools/call")).toBe(false);
  });
});

describe("declared mappings ({{COAZMCP}} 6)", () => {
  it("every declared x-authzen-mapping is well-formed", () => {
    for (const tool of tools) {
      const declared = tool.definition.inputSchema["x-authzen-mapping"];
      if (!declared) continue;
      expect(() => parseMapping(declared), tool.definition.name).not.toThrow();
    }
  });

  it("marks a tool by the presence of x-authzen-mapping alone", () => {
    // #then — no separate marker field accompanies it
    for (const tool of tools) {
      expect(Object.keys(tool.definition)).not.toContain("coaz");
    }
    const declaring = tools.filter((t) => t.definition.inputSchema["x-authzen-mapping"]);
    expect(declaring.map((t) => t.definition.name)).toEqual([
      "get_customer",
      "transfer_customer",
    ]);
  });
});
