import type { RegisteredTool } from "../coaz/types.js";

/**
 * A declared mapping using the `evaluations` envelope, for a tool whose single
 * invocation requires more than one decision ({{COAZMCP}} 5, 8.2): read on the
 * source region and write on the destination.
 *
 * The shared subject and context sit at the top level of the request body and
 * apply to both decisions; no entry may carry its own `subject` ({{COAZMCP}} 8).
 * Custom subject attributes are nested under `properties`, as [AUTHZEN] requires
 * ({{COAZFW}} 2.3).
 */
export const transferCustomer: RegisteredTool = {
  definition: {
    name: "transfer_customer",
    description:
      "Transfer a customer from one region to another. Requires read on source region and write on destination region. Restricted by department.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: {
          type: "string",
          description: "The customer identifier",
        },
        source_region: {
          type: "string",
          description: "Current region (e.g. us-west-2)",
        },
        destination_region: {
          type: "string",
          description: "Target region (e.g. eu-west-1)",
        },
      },
      required: ["customer_id", "source_region", "destination_region"],
      "x-authzen-mapping": {
        evaluations: {
          subject: {
            type: "$token.role",
            id: "$token.sub",
            properties: { department: "$token.department" },
          },
          context: { agent: "$token.?client_id" },
          evaluations: [
            {
              action: { name: "read" },
              resource: {
                type: "customer_region",
                id: "$params.arguments.source_region",
              },
            },
            {
              action: { name: "write" },
              resource: {
                type: "customer_region",
                id: "$params.arguments.destination_region",
              },
            },
          ],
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
          status: "transferred",
          from: args.source_region,
          to: args.destination_region,
        }),
      },
    ],
  }),
};
