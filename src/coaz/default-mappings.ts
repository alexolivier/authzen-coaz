import {
  CallToolRequestSchema,
  CancelTaskRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  GetTaskPayloadRequestSchema,
  GetTaskRequestSchema,
  InitializeRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListTasksRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
  ReadResourceRequestSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { AuthZenMapping, Template } from "./types.js";

/**
 * The per-method default mappings of {{COAZMCP}} 7.
 *
 * Every default mapping uses the `evaluation` envelope and shares the same
 * subject and agent context: `subject.id` is `$token.sub`, this binding's
 * trust-anchored field, and the agent identity is carried in `context.agent` by
 * optional selection so the field is omitted when the token has no `client_id`.
 */
const subject: Template = { type: "identity", id: "$token.sub" };
const agentContext: Template = { agent: "$token.?client_id" };

/**
 * For methods that target the MCP server as a whole, `resource.id` identifies
 * this server. MCP audience-binds access tokens to the target server via
 * resource indicators [RFC8707], so the identity is carried in `aud`; the PEP
 * narrows a multi-valued `aud` to the single server-identifying member.
 */
const serverResource: Template = { type: "mcp_server", id: "$token.aud" };

function serverScoped(action: string, context: Template = agentContext): AuthZenMapping {
  return {
    evaluation: {
      subject,
      context,
      action: { name: action },
      resource: serverResource,
    },
  };
}

function itemScoped(action: string, type: string, id: string): AuthZenMapping {
  return {
    evaluation: {
      subject,
      context: agentContext,
      action: { name: action },
      resource: { type, id },
    },
  };
}

const INITIALIZE = InitializeRequestSchema.shape.method.value;
const PING = PingRequestSchema.shape.method.value;
const TOOLS_LIST = ListToolsRequestSchema.shape.method.value;
const TOOLS_CALL = CallToolRequestSchema.shape.method.value;
const RESOURCES_LIST = ListResourcesRequestSchema.shape.method.value;
const RESOURCES_READ = ReadResourceRequestSchema.shape.method.value;
const RESOURCES_SUBSCRIBE = SubscribeRequestSchema.shape.method.value;
const RESOURCES_UNSUBSCRIBE = UnsubscribeRequestSchema.shape.method.value;
const PROMPTS_LIST = ListPromptsRequestSchema.shape.method.value;
const PROMPTS_GET = GetPromptRequestSchema.shape.method.value;
const COMPLETION_COMPLETE = CompleteRequestSchema.shape.method.value;
const LOGGING_SET_LEVEL = SetLevelRequestSchema.shape.method.value;
const TASKS_LIST = ListTasksRequestSchema.shape.method.value;
const TASKS_GET = GetTaskRequestSchema.shape.method.value;
const TASKS_RESULT = GetTaskPayloadRequestSchema.shape.method.value;
const TASKS_CANCEL = CancelTaskRequestSchema.shape.method.value;

export const DEFAULT_MAPPINGS: Record<string, AuthZenMapping> = {
  // Lifecycle ({{COAZMCP}} 7.1). `ping` is pass-through and so has no mapping.
  [INITIALIZE]: serverScoped(INITIALIZE, {
    ...agentContext,
    protocol_version: "$params.protocolVersion",
  }),

  // Tools ({{COAZMCP}} 7.2). The `tools/call` mapping applies to any tool that
  // declares no `x-authzen-mapping`; the tool itself is the resource, and the
  // action is the method, not the tool name.
  [TOOLS_LIST]: serverScoped(TOOLS_LIST),
  [TOOLS_CALL]: itemScoped(TOOLS_CALL, "tool", "$params.name"),

  // Resources ({{COAZMCP}} 7.3). Subscribe and unsubscribe share the shape of
  // `resources/read`; only `action.name` differs.
  [RESOURCES_LIST]: serverScoped(RESOURCES_LIST),
  [RESOURCES_READ]: itemScoped(RESOURCES_READ, "resource", "$params.uri"),
  [RESOURCES_SUBSCRIBE]: itemScoped(RESOURCES_SUBSCRIBE, "resource", "$params.uri"),
  [RESOURCES_UNSUBSCRIBE]: itemScoped(RESOURCES_UNSUBSCRIBE, "resource", "$params.uri"),

  // Prompts ({{COAZMCP}} 7.4)
  [PROMPTS_LIST]: serverScoped(PROMPTS_LIST),
  [PROMPTS_GET]: itemScoped(PROMPTS_GET, "prompt", "$params.name"),

  // Completion ({{COAZMCP}} 7.5). The reference target — prompt or resource —
  // is selected from the completion ref type. Only the leading `$` marks the
  // value as an expression; the rest is ordinary CEL, so the branches read
  // `params.ref.name` rather than `$params.ref.name`.
  [COMPLETION_COMPLETE]: {
    evaluation: {
      subject,
      context: agentContext,
      action: { name: COMPLETION_COMPLETE },
      resource: {
        type: "$params.ref.type == 'ref/prompt' ? 'prompt' : 'resource'",
        id: "$params.ref.type == 'ref/prompt' ? params.ref.name : params.ref.uri",
      },
    },
  },

  // Logging ({{COAZMCP}} 7.6)
  [LOGGING_SET_LEVEL]: serverScoped(LOGGING_SET_LEVEL, {
    ...agentContext,
    level: "$params.level",
  }),

  // Tasks ({{COAZMCP}} 7.7). `tasks/result` and `tasks/cancel` share the shape
  // of `tasks/get`; only `action.name` differs.
  [TASKS_LIST]: serverScoped(TASKS_LIST),
  [TASKS_GET]: itemScoped(TASKS_GET, "task", "$params.taskId"),
  [TASKS_RESULT]: itemScoped(TASKS_RESULT, "task", "$params.taskId"),
  [TASKS_CANCEL]: itemScoped(TASKS_CANCEL, "task", "$params.taskId"),

  // Note: this binding defines no default mapping for `resources/templates/list`,
  // so it falls under Unknown Methods ({{COAZMCP}} 7.9) and is denied. Adding a
  // local mapping for it here would not be conformant — only the pass-through
  // set proceeds without a PDP decision.
};

/**
 * Pass-through operations ({{COAZMCP}} 7.8): the PEP MUST NOT call the PDP for
 * these and MUST allow them to proceed. They are listed explicitly so that the
 * absence of a mapping is never interpreted as a deny.
 */
export function isPassThrough(method: string): boolean {
  return method === PING || method.startsWith("notifications/");
}
