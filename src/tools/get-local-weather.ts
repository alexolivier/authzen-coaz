import type { RegisteredTool } from "../coaz/types.js";

/**
 * A tool with no declared mapping, as in {{COAZMCP}} 6 Figure 4. The absence of
 * `x-authzen-mapping` is the marker: the default `tools/call` mapping applies
 * ({{COAZMCP}} 7.2), so the decision is `tools/call` on a `tool` resource whose
 * id is the tool name, with the token-anchored `identity` subject.
 */
export const getLocalWeather: RegisteredTool = {
  definition: {
    name: "get_local_weather",
    description: "Get weather for the local area",
    inputSchema: {
      type: "object",
      properties: {
        zip: { type: "string", description: "Zip code" },
      },
      required: ["zip"],
    },
  },

  handler: async (args) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          zip: args.zip,
          conditions: "overcast",
          temperature_c: 11,
        }),
      },
    ],
  }),
};
