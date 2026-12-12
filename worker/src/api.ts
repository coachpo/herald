import { z } from "zod";
import { deliveryPolicy, scanStaleSeconds, type Clock } from "./delivery-policy.ts";
import type { DeliveryStore } from "./delivery-store.ts";
import { ApiError } from "./errors.ts";
import type { MessageHistory } from "./message-history.ts";
import { cursorAlphabet, cursorMaxLength, decodeCursor, historyPageSize, previewLength } from "./message-page.ts";
import { messageSchema, routingSchema, targetEnabledSchema, targetSchema, targetUpdateSchema, targetViewSchema, type MessageInput } from "./models.ts";
import { requireToken } from "./security.ts";
import type { Store } from "./store.ts";

type Scope = "admin" | "ingest";
type Services = { store: Store; deliveries: DeliveryStore; history: MessageHistory; version: string; clock?: Clock };
type Result = { description: string; schema?: z.ZodType };
type QueryParameter = { name: string; description: string; schema: z.ZodType };
type Route = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  scope?: Scope;
  summary: string;
  requestSchema?: z.ZodType;
  queryParameters?: readonly QueryParameter[];
  responses: Record<number, Result>;
  handle(request: Request, services: Services, resourceId: string): Promise<Response>;
};

const BODY_LIMIT = 1024 * 1024;
const nonIntegerLiteral = Symbol();

async function jsonBody<Schema extends z.ZodType>(
  request: Request,
  schema: Schema,
  strictIntegers: boolean,
): Promise<z.output<Schema>> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new ApiError("application_json_required", 415);

  const reader = request.body?.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let input: unknown;
  try {
    let text = "";
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > BODY_LIMIT) {
          await reader.cancel().catch(() => undefined);
          throw new ApiError("body_too_large", 413);
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    input = JSON.parse(text, (key: string, value: unknown, context?: { source: string }) => {
      // Zod's record parser discards this key; reject it instead of silently
      // accepting an unrecognized provider configuration field.
      if (key === "__proto__") {
        throw new ApiError("validation_error", 422, [{ field: "body", code: "unrecognized_keys" }]);
      }
      if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) {
        throw new ApiError("validation_error", 422, [{ field: "body", code: "string_unicode" }]);
      }
      // JSON.parse normally makes 4.0 and 4 indistinguishable; strict API integers
      // reject the former, including exponent notation.
      if (strictIntegers && typeof value === "number" && context?.source && /[.eE]/.test(context.source)) {
        return nonIntegerLiteral;
      }
      return value;
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("validation_error", 422, [{ field: "body", code: "json_invalid" }]);
  } finally {
    reader?.releaseLock();
  }
  const result = schema.safeParse(input);
  if (!result.success) {
    if (result.error.issues.some(({ message }) => message === "unsupported_target")) {
      throw new ApiError("unsupported_target", 422);
    }
    throw new ApiError("validation_error", 422, result.error.issues.map((issue) => ({
      field: ["body", ...issue.path].map(String).join("."),
      code: issue.code,
    })));
  }
  return result.data;
}

function bodyRoute<Schema extends z.ZodType>(
  schema: Schema,
  route: Omit<Route, "requestSchema" | "handle"> & {
    handle(data: z.output<Schema>, store: Store, targetId: string): Promise<Response>;
  },
  strictIntegers = false,
): Route {
  return {
    ...route,
    requestSchema: schema,
    handle: async (request, { store }, targetId) =>
      route.handle(await jsonBody(request, schema, strictIntegers), store, targetId),
  };
}

const errorSchema = z.object({
  detail: z.string(),
  errors: z.array(z.object({ field: z.string(), code: z.string() })).optional(),
});
const receiptSchema = z.object({ message_id: z.string(), duplicate: z.boolean() });
const errorResult = (description: string): Result => ({ description, schema: errorSchema });
const writeErrors = {
  413: errorResult("Request body exceeds 1 MiB"),
  415: errorResult("Content-Type must be application/json"),
  422: errorResult("Validation failed"),
};
const receiveResponses = {
  200: { description: "Existing receipt", schema: receiptSchema },
  201: { description: "Message and all selected deliveries committed", schema: receiptSchema },
  400: errorResult("No destination, or a selected target is unavailable"),
  409: errorResult("Idempotency key already used with a different request"),
  ...writeErrors,
};

async function receive(data: MessageInput, store: Store) {
  const result = await store.receive(data);
  return Response.json(result, { status: result.duplicate ? 200 : 201 });
}

const scanHealthFields = {
  last_success_at: z.iso.datetime().nullable(),
  due_count: z.int().nonnegative(),
};
const healthOk = z.object({
  status: z.literal("ok"),
  database: z.literal("connected"),
  version: z.string(),
  scheduler: z.object({ status: z.literal("active"), ...scanHealthFields }),
});
const healthUnavailable = z.object({
  status: z.literal("degraded"),
  database: z.literal("unavailable"),
});
const healthInactive = z.object({
  status: z.literal("degraded"),
  database: z.literal("connected"),
  version: z.string(),
  scheduler: z.object({ status: z.enum(["not_scanned", "stale"]), ...scanHealthFields }),
});
const deliveryViewSchema = z.object({
  id: z.string(),
  message_id: z.string(),
  target_id: z.string().nullable(),
  target_name: z.string(),
  kind: z.string(),
  status: z.enum(["pending", "sending", "retry", "sent", "failed"]),
  attempts: z.int().nonnegative(),
  cycle_attempts: z.int().nonnegative(),
  available_at: z.iso.datetime(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  completed_at: z.iso.datetime().nullable(),
  last_error: z.string().nullable(),
});
const retryManySchema = z.strictObject({
  delivery_ids: z.array(z.string().min(1)).min(1).max(100)
    .describe("Explicit delivery IDs. Duplicates are ignored, keeping first occurrence order."),
});
const retryManyResult = z.object({
  results: z.array(z.discriminatedUnion("status", [
    z.object({ delivery_id: z.string(), status: z.literal("requeued") }),
    z.object({
      delivery_id: z.string(),
      status: z.literal("skipped"),
      reason: z.enum(["delivery_not_found", "only_failed_deliveries_can_retry", "target_unavailable"]),
    }),
  ])),
});
const ingestPath = "/api/ingest";
const messages = "/api/messages";
const targets = "/api/targets";
const oneTarget = `${targets}/{target_id}`;
const deleteRevision = targetViewSchema.shape.revision.describe("Nonnegative revision of the reviewed target.");
const privateRead = { headers: { "Cache-Control": "no-store" } };
const settings = {
  ingest_path: ingestPath,
  retention_days: deliveryPolicy.retentionDays,
  max_attempts: deliveryPolicy.maxAttempts,
  delivery_timeout: deliveryPolicy.timeoutSeconds,
};
const settingsSchema = z.object({
  ingest_path: z.literal(ingestPath),
  retention_days: z.int().positive(),
  max_attempts: z.int().positive(),
  delivery_timeout: z.number().positive().describe("Per-attempt time limit in seconds."),
});
const pageLimit = z.int().min(1).max(historyPageSize.max).default(historyPageSize.default);
const pageCursor = z.string().max(cursorMaxLength).regex(cursorAlphabet);
const deliveryStatusParam = "delivery_status";
const pageDeliveryStatus = z.literal("failed");
const pageQuery = [
  { name: "limit", description: "Number of message summaries to return.", schema: pageLimit },
  { name: "before", description: "Opaque next_cursor from a previous page with the same filter.", schema: pageCursor },
  { name: deliveryStatusParam, description: "Include only messages with at least one currently failed delivery. Omit for all messages.", schema: pageDeliveryStatus },
];
const messageFields = { id: z.string(), priority: z.int().min(1).max(5), received_at: z.iso.datetime() };
const statusCount = z.int().nonnegative();
const preview = z.string().meta({ maxLength: previewLength });
const messagePageSchema = z.object({
  messages: z.array(z.object({
    ...messageFields,
    title_preview: preview,
    body_preview: preview,
    delivery_counts: z.object({ pending: statusCount, sending: statusCount, retry: statusCount, sent: statusCount, failed: statusCount }),
  })),
  next_cursor: pageCursor.nullable(),
});
const messageDetailSchema = z.object({
  ...messageFields,
  title: z.string(),
  body: z.string(),
  routing_decision: z.object({
    mode: z.enum(["explicit", "rules", "defaults"]),
    rules_revision: z.int().nonnegative().nullable(),
    matched_rule_ids: z.array(z.string()),
  }).nullable(),
  deliveries: z.array(deliveryViewSchema),
});

function messagePageQuery(url: string) {
  const params = new URL(url).searchParams;
  const limits = params.getAll("limit");
  if (limits.length > 1 || (limits.length === 1 && !/^\d+$/.test(limits[0]))) {
    throw new ApiError("invalid_page_size", 400);
  }
  const limit = pageLimit.safeParse(limits.length ? Number(limits[0]) : undefined);
  if (!limit.success) throw new ApiError("invalid_page_size", 400);
  const cursors = params.getAll("before");
  if (cursors.length > 1) throw new ApiError("invalid_cursor", 400);
  const statuses = params.getAll(deliveryStatusParam);
  if (statuses.length > 1 || (statuses.length === 1 && !pageDeliveryStatus.safeParse(statuses[0]).success)) {
    throw new ApiError("invalid_delivery_status", 400);
  }
  return {
    limit: limit.data,
    before: cursors.length ? decodeCursor(cursors[0]) : undefined,
    onlyFailed: statuses.length === 1,
  };
}

const routes: Route[] = [
  {
    method: "GET", path: "/health", summary: "Check this Worker's D1 connection and scheduled delivery scan",
    responses: {
      200: { description: "Database is reachable and delivery scan is recent", schema: healthOk },
      503: { description: "Database is unavailable or delivery scan is missing or stale", schema: z.union([healthUnavailable, healthInactive]) },
    },
    async handle(_request, { deliveries, version, clock }) {
      try {
        const { now, last_success_at, due_count } = await deliveries.health(await clock?.());
        const scanStatus = last_success_at === null ? "not_scanned"
          : now - last_success_at > scanStaleSeconds ? "stale" : "active";
        const active = scanStatus === "active";
        return Response.json({
          status: active ? "ok" : "degraded",
          database: "connected",
          version,
          scheduler: {
            status: scanStatus,
            last_success_at: last_success_at === null ? null : new Date(last_success_at * 1000).toISOString(),
            due_count,
          },
        }, { status: active ? 200 : 503 });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 503) throw error;
        return Response.json({ status: "degraded", database: "unavailable" }, { status: 503 });
      }
    },
  },
  bodyRoute(messageSchema, {
    method: "POST", path: ingestPath, scope: "ingest", summary: "Receive a sender message",
    responses: receiveResponses, handle: receive,
  }, true),
  bodyRoute(messageSchema, {
    method: "POST", path: messages, scope: "admin", summary: "Receive a management message",
    responses: receiveResponses, handle: receive,
  }, true),
  {
    method: "GET", path: "/api/session", scope: "admin", summary: "Check the management session",
    responses: { 200: { description: "Authenticated", schema: z.object({ authenticated: z.literal(true) }) } },
    async handle() {
      return Response.json({ authenticated: true }, privateRead);
    },
  },
  {
    method: "GET", path: "/api/settings", scope: "admin", summary: "Read the public delivery policy for this workspace",
    responses: { 200: { description: "Ingest path and delivery policy", schema: settingsSchema } },
    async handle() {
      return Response.json(settings, privateRead);
    },
  },
  {
    method: "GET", path: messages, scope: "admin", summary: "List message previews and delivery status counts",
    queryParameters: pageQuery,
    responses: {
      200: { description: "A page in descending receipt order", schema: messagePageSchema },
      400: errorResult("Invalid page size, cursor, or delivery status filter"),
    },
    async handle(request, { history }) {
      return Response.json(await history.list(messagePageQuery(request.url)), privateRead);
    },
  },
  {
    method: "GET", path: `${messages}/{message_id}`, scope: "admin", summary: "Read an accepted message and its stored delivery history",
    responses: {
      200: { description: "Full message, saved routing decision, and delivery attempts", schema: messageDetailSchema },
      404: errorResult("Message not found"),
    },
    async handle(_request, { history }, id) {
      return Response.json(await history.detail(id), privateRead);
    },
  },
  {
    method: "GET", path: "/api/routing", scope: "admin", summary: "Read the current routing revision",
    responses: { 200: { description: "Current routing configuration", schema: routingSchema } },
    async handle(_request, { store }) {
      return Response.json(await store.getRouting(), privateRead);
    },
  },
  bodyRoute(routingSchema, {
    method: "PUT", path: "/api/routing", scope: "admin", summary: "Replace a routing revision",
    responses: {
      200: { description: "Updated routing configuration", schema: routingSchema },
      400: errorResult("Referenced target does not exist"),
      409: errorResult("Routing revision has changed"),
      ...writeErrors,
    },
    async handle(data, store) {
      return Response.json(await store.updateRouting(data));
    },
  }, true),
  {
    method: "GET", path: targets, scope: "admin", summary: "List redacted targets",
    responses: {
      200: { description: "Redacted targets", schema: z.object({ targets: z.array(targetViewSchema) }) },
    },
    async handle(_request, { store }) {
      return Response.json({ targets: await store.listTargets() }, privateRead);
    },
  },
  bodyRoute(targetSchema, {
    method: "POST", path: targets, scope: "admin", summary: "Create a forwarding target",
    responses: { 201: { description: "Redacted target", schema: targetViewSchema }, ...writeErrors },
    async handle(data, store) {
      return Response.json(await store.createTarget(data), { status: 201 });
    },
  }),
  bodyRoute(targetUpdateSchema, {
    method: "PUT", path: oneTarget, scope: "admin", summary: "Replace a forwarding target",
    responses: {
      200: { description: "Redacted target", schema: targetViewSchema },
      404: errorResult("Target not found"),
      409: errorResult("Target revision has changed, or its kind cannot change with unfinished deliveries"),
      ...writeErrors,
    },
    async handle(data, store, targetId) {
      return Response.json(await store.updateTarget(targetId, data));
    },
  }),
  bodyRoute(targetEnabledSchema, {
    method: "PATCH", path: oneTarget, scope: "admin", summary: "Set target availability for new receipts",
    responses: {
      204: { description: "Target availability set; already accepted deliveries are unchanged" },
      404: errorResult("Target not found"),
      409: errorResult("Target revision has changed"),
      ...writeErrors,
      422: errorResult("Validation failed, or the stored destination could not be validated for enablement"),
    },
    async handle({ enabled, revision }, store, targetId) {
      await store.setTargetEnabled(targetId, enabled, revision);
      return new Response(null, { status: 204 });
    },
  }),
  {
    method: "DELETE", path: oneTarget, scope: "admin", summary: "Delete an unreferenced target",
    queryParameters: [{
      name: "revision",
      description: "Delete only if the target still has this revision. Omit to skip the revision check.",
      schema: deleteRevision,
    }],
    responses: {
      204: { description: "Target deleted" },
      400: errorResult("Invalid or repeated target revision"),
      404: errorResult("Target not found"),
      409: errorResult("Target revision has changed, a rule references it, or it has a pending, sending, or retrying delivery"),
    },
    async handle(request, { store }, targetId) {
      const values = new URL(request.url).searchParams.getAll("revision");
      const revision = values.length === 0 ? undefined : Number(values[0]);
      if (values.length > 1 || (revision !== undefined && (!/^\d+$/.test(values[0]) || !deleteRevision.safeParse(revision).success))) {
        throw new ApiError("invalid_target_revision", 400);
      }
      await store.deleteTarget(targetId, revision);
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "POST", path: "/api/deliveries/{delivery_id}/retry", scope: "admin", summary: "Reopen a failed delivery",
    responses: {
      200: { description: "Delivery made pending; total attempts retained", schema: deliveryViewSchema },
      404: errorResult("Delivery not found"),
      409: errorResult("Delivery is not failed, or its target no longer exists"),
    },
    async handle(_request, { deliveries, clock }, id) {
      return Response.json(await deliveries.retry(id, await clock?.()));
    },
  },
  {
    method: "POST", path: "/api/deliveries/retry", scope: "admin", summary: "Reopen selected failed deliveries",
    requestSchema: retryManySchema,
    responses: {
      200: { description: "Result per distinct delivery ID; requeued jobs are not sent yet", schema: retryManyResult },
      ...writeErrors,
    },
    async handle(request, { deliveries, clock }) {
      const { delivery_ids } = await jsonBody(request, retryManySchema, false);
      return Response.json(await deliveries.retryMany(delivery_ids, await clock?.()));
    },
  },
  {
    method: "POST", path: "/api/cleanup", scope: "admin", summary: "Remove expired, fully delivered messages",
    responses: { 200: { description: "Number of messages deleted", schema: z.object({ deleted: z.int().nonnegative() }) } },
    async handle(_request, { deliveries, clock }) {
      return Response.json({ deleted: await deliveries.cleanup(deliveryPolicy.retentionDays, await clock?.()) });
    },
  },
];

const pathParameter = /\{(\w+)\}/;

function routeResourceId(template: string, path: string): string | null {
  if (!pathParameter.test(template)) return template === path ? "" : null;
  const [prefix, , suffix] = template.split(pathParameter);
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) return null;
  const segment = path.slice(prefix.length, path.length - suffix.length);
  if (!segment || segment.includes("/")) return null;
  try {
    const id = decodeURIComponent(segment);
    return id.includes("/") ? null : id;
  } catch {
    return null;
  }
}

export async function handleRequest(
  request: Request,
  services: Services,
  tokens: { admin?: string; ingest?: string },
): Promise<Response> {
  const response = await routeRequest(request, services, tokens);
  if (request.method !== "HEAD") return response;
  // HEAD runs the GET route, including its authentication, and drops the body.
  await response.body?.cancel();
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function routeRequest(
  request: Request,
  services: Services,
  tokens: { admin?: string; ingest?: string },
): Promise<Response> {
  try {
    const path = new URL(request.url).pathname;
    const method = request.method === "HEAD" ? "GET" : request.method;
    const allowed: string[] = [];
    for (const route of routes) {
      const resourceId = routeResourceId(route.path, path);
      if (resourceId === null) continue;
      if (method !== route.method) {
        allowed.push(...(route.method === "GET" ? ["GET", "HEAD"] : [route.method]));
        continue;
      }
      if (route.scope) await requireToken(request, tokens[route.scope]);
      return await route.handle(request, services, resourceId);
    }
    if (allowed.length) {
      return Response.json({ detail: "Method Not Allowed" }, {
        status: 405,
        headers: { Allow: allowed.join(", ") },
      });
    }
    return Response.json({ detail: "Not Found" }, { status: 404 });
  } catch (error) {
    if (!(error instanceof ApiError)) {
      return Response.json({ detail: "internal_error" }, { status: 500 });
    }
    return Response.json({
      detail: error.detail,
      ...(error.errors ? { errors: error.errors } : {}),
    }, {
      status: error.status,
      headers: error.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined,
    });
  }
}

function jsonSchema(schema: z.ZodType, io: "input" | "output") {
  const { $schema: _dialect, ...model } = z.toJSONSchema(schema, { io });
  return model;
}

function jsonContent(schema: z.ZodType, io: "input" | "output") {
  return { "application/json": { schema: jsonSchema(schema, io) } };
}

export function buildOpenApi(version: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const responses = {
      500: errorResult("Unexpected server error"),
      ...(route.scope ? {
        401: errorResult("Bearer token is missing or invalid for this operation"),
        503: errorResult("Required service is unavailable, including invalid Worker token configuration (auth_not_configured)"),
      } : {}),
      ...route.responses,
    };
    const path = paths[route.path] ??= {};
    const parameter = pathParameter.exec(route.path)?.[1];
    const parameters = [
      ...(parameter ? [{ name: parameter, in: "path", required: true, schema: { type: "string" } }] : []),
      ...(route.queryParameters?.map(({ name, description, schema }) => ({
        name, description, in: "query", required: false, schema: jsonSchema(schema, "input"),
      })) ?? []),
    ];
    path[route.method.toLowerCase()] = {
      summary: route.summary,
      ...(route.scope ? { security: [{ [route.scope]: [] }] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(route.requestSchema ? {
        requestBody: { required: true, content: jsonContent(route.requestSchema, "input") },
      } : {}),
      responses: Object.fromEntries(Object.entries(responses).map(([status, { description, schema }]) => [
        status, { description, ...(schema ? { content: jsonContent(schema, "output") } : {}) },
      ])),
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Herald Worker", version },
    paths,
    components: { securitySchemes: {
      admin: { type: "http", scheme: "bearer", description: "Management token" },
      ingest: { type: "http", scheme: "bearer", description: "Ingest token" },
    } },
  };
}
