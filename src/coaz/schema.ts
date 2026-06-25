import { z } from "zod/v4";

const MappingObject = z.record(z.string(), z.unknown());

// A declared mapping MUST NOT set `subject` within any `evaluations` entry; a
// single top-level `subject` applies to all evaluations ({{COAZMCP}} "Declared
// Mappings"). `strictObject` rejects a stray per-entry `subject` (or any other
// unexpected key) as a mapping error.
const EvaluationEntry = z.strictObject({
  action: MappingObject.optional(),
  resource: MappingObject,
});

export const AuthZenMappingSchema = z
  .object({
    subject: MappingObject,
    context: MappingObject.optional(),
    evaluations: z
      .array(EvaluationEntry)
      .min(1, "evaluations must have at least one entry"),
  })
  .check((ctx) => {
    // `subject.id` is trust-anchored ({{COAZMCP}} "Declared Mappings"): every
    // mapping MUST set it to an expression resolving to the subject-identity
    // claim, which the PEP verifies at runtime against the validated token. The
    // static check here only guards that it is present and is an expression
    // (a `$`-prefixed string); the value is verified per request in the PEP.
    const id = (ctx.value.subject as Record<string, unknown>).id;
    if (typeof id !== "string" || !id.startsWith("$") || id.startsWith("$$")) {
      ctx.issues.push({
        code: "custom",
        message:
          "subject.id must be a CEL expression (a '$'-prefixed string) resolving to the subject-identity claim — pinning the AuthZEN subject identity to the verified token",
        path: ["subject", "id"],
        input: ctx.value,
      });
    }
  });

export function validateAuthZenMapping(
  mapping: unknown,
): z.infer<typeof AuthZenMappingSchema> {
  return AuthZenMappingSchema.parse(mapping);
}
