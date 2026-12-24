import { z } from "zod";

// Zod discards this own key before record and loose-object refinements run.
// Check only the mapping being parsed, leaving literal values and aliases alone.
export function configMapping<T extends z.ZodType>(schema: T) {
  return z.preprocess((input, ctx) => {
    if (input !== null && typeof input === "object" && Object.hasOwn(input, "__proto__")) {
      ctx.addIssue({
        code: "custom",
        path: ["__proto__"],
        message: 'reserved config key "__proto__" — use a different key',
      });
    }
    return input;
  }, schema.meta({ propertyNames: { not: { const: "__proto__" } } }));
}
