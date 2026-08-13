import type { RegisteredTool } from "../coaz/types.js";

/**
 * A declared mapping using the `evaluation` envelope — the RECOMMENDED envelope
 * for a tool needing one decision ({{COAZMCP}} 5, 8.1). It overrides the default
 * `tools/call` mapping for this tool only.
 *
 * `subject.type` is drawn from a token claim, as in {{COAZMCP}} 8.3, but it is
 * still an attribute a declared mapping produces and therefore untrusted input
 * to the PDP ({{COAZMCP}} 11.4) — see the note in policies/customer.yaml.
 */
export const getCustomer: RegisteredTool = {
  definition: {
    name: "get_customer",
    description: "Get customer details by ID",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: {
          type: "string",
          description: "The customer identifier",
        },
      },
      required: ["customer_id"],
      "x-authzen-mapping": {
        evaluation: {
          subject: { type: "$token.role", id: "$token.sub" },
          action: { name: "get_customer" },
          resource: { type: "customer", id: "$params.arguments.customer_id" },
          context: { agent: "$token.?client_id" },
        },
      },
    },
  },

  handler: async (args) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          customer_id: args.customer_id,
          name: "Acme Corp",
          tier: "enterprise",
          region: "us-west-2",
          contact: "jane@acme.com",
        }),
      },
    ],
  }),
};
