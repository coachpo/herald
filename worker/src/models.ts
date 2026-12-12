import { z } from "zod";

const shortText = z.string().min(1)
  .refine((value) => [...value].length <= 200, "Too long")
  .meta({ maxLength: 200 });
const priority = z.int().min(1).max(5);
const truthyTargetFlag = /^(1|on|t|true|y|yes)$/i;
const falsyTargetFlag = /^(0|off|f|false|n|no)$/i;
// Full target writes accept non-strict booleans.
const targetFlag = z.union([
  z.boolean(),
  z.literal(0),
  z.literal(1),
  z.string().regex(truthyTargetFlag),
  z.string().regex(falsyTargetFlag),
]).transform((value) =>
  value === true || value === 1 || (typeof value === "string" && truthyTargetFlag.test(value))
).pipe(z.boolean());

export const messageSchema = z.strictObject({
  title: z.string().default(""),
  body: z.string().min(1),
  priority: priority.default(3),
  target_ids: z.array(z.string()).nullish().transform((value) => value ?? null),
  idempotency_key: shortText.nullish().transform((value) => value ?? null),
});

const targetFields = {
  name: shortText,
  config: z.record(z.string(), z.unknown()),
  is_default: targetFlag.default(false),
  enabled: targetFlag.default(true),
};
const supportedKinds = ["bark", "ntfy", "gotify"] as const;
export const targetSchema = z.strictObject({
  ...targetFields,
  kind: z.enum(supportedKinds, {
    error: ({ input }) => input === "mqtt" ? "unsupported_target" : undefined,
  }),
}).describe("A Bark, ntfy, or Gotify target using a public domain on HTTP:80 or HTTPS:443.");
const targetRevision = z.int().nonnegative().describe("The target revision, starting at zero; send the revision you read when editing or changing availability.");
export const targetUpdateSchema = targetSchema.extend({ revision: targetRevision })
  .describe("Replace a target at the supplied revision. A different publish address requires an explicit provider credential, or an empty access_token for ntfy without authentication.");
export const targetEnabledSchema = z.strictObject({ enabled: z.boolean(), revision: targetRevision });
export const targetViewSchema = z.object({
  ...targetFields,
  id: z.string(),
  revision: targetRevision,
  kind: z.enum([...supportedKinds, "mqtt"]),
  delivery_error: z.literal("unsupported_target").optional(),
});

const conditionSchema = z.discriminatedUnion("field", [
  z.strictObject({
    field: z.literal("priority"),
    op: z.enum(["eq", "gte", "lte"]),
    value: priority,
  }),
  z.strictObject({
    field: z.literal("title"),
    op: z.enum(["eq", "prefix", "contains"]),
    value: z.string(),
  }),
  z.strictObject({
    field: z.literal("body"),
    op: z.enum(["eq", "prefix", "contains"]),
    value: z.string(),
  }),
]);

const ruleTargetIds = z.array(z.string().min(1)).min(1);
const ruleSchema = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  all: z.array(conditionSchema).min(1),
  target_ids: ruleTargetIds.transform((ids) => [...new Set(ids)].sort()).pipe(ruleTargetIds),
});

export const routingSchema = z.strictObject({
  revision: z.int().nonnegative(),
  rules: z.array(ruleSchema).refine(
    (rules) => new Set(rules.map((rule) => rule.id)).size === rules.length,
    "Rule IDs must be unique",
  ),
});

export type MessageInput = z.output<typeof messageSchema>;
export type RoutingCondition = z.output<typeof conditionSchema>;
export type RoutingInput = z.output<typeof routingSchema>;
export type TargetInput = z.output<typeof targetSchema>;
export type TargetUpdate = z.output<typeof targetUpdateSchema>;
