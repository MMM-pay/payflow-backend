/**
 * The OpenAPI description of the REST API.
 *
 * The frontend and any third-party developer read the API from the README
 * today. A machine-readable description is better: a client can be
 * generated from it, and a test can compare it with the routes Express
 * actually serves, so a route cannot quietly fall out of the documentation.
 *
 * The document is written by hand rather than derived from the handlers.
 * Deriving it would mean either a framework (a heavy dependency for a service
 * that deliberately has few) or reflection over the route table (which
 * describes the paths but not what they mean). A hand-written document says
 * what a caller needs to know — that an amount is a decimal string in the
 * token's smallest unit, that `limit` is capped, that a `404` means "no such
 * id" — and the test in `test/openapi.test.ts` keeps it honest.
 *
 * Every path the service serves is listed, including the ones an operator
 * enables (`/admin/*`, `/metrics`): the document describes the API surface,
 * and each conditional route says in its description what has to be true for
 * it to answer.
 */

import { API_CHANGELOG_URL, deprecationForPath } from "../lib/deprecations.ts";
import { isTimestampField, NULLABLE_TIMESTAMP_FIELDS } from "../lib/timestamps.ts";

/** A JSON schema, only as far as this document uses one. */
export interface SchemaObject {
  type?: string | string[];
  format?: string;
  description?: string;
  pattern?: string;
  example?: unknown;
  examples?: unknown[];
  enum?: unknown[];
  items?: SchemaObject;
  /** The fewest entries an array must have. */
  maxLength?: number;
  minItems?: number;
  /** The most entries an array may have. */
  maxItems?: number;
  /** Whether an array's entries must all differ. */
  uniqueItems?: boolean;
  properties?: Record<string, SchemaObject>;
  required?: string[];
  additionalProperties?: boolean | SchemaObject;
  /** A schema that must satisfy every listed schema. */
  allOf?: SchemaObject[];
  /** A schema that must satisfy exactly one of the listed schemas. */
  oneOf?: SchemaObject[];
  $ref?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
}

/** A path, query or header parameter. */
export interface ParameterObject {
  name: string;
  in: "path" | "query" | "header";
  required?: boolean;
  description?: string;
  schema: SchemaObject;
  example?: unknown;
}

/** One response of an operation. */
export interface ResponseObject {
  description: string;
  content?: Record<string, { schema: SchemaObject; example?: unknown }>;
  headers?: Record<string, { description?: string; schema: SchemaObject }>;
}

/** One operation (a method on a path). */
export interface OperationObject {
  tags: string[];
  summary: string;
  description?: string;
  operationId: string;
  /** True for an operation deprecated under the API changelog's policy. */
  deprecated?: boolean;
  parameters?: ParameterObject[];
  /** The security schemes the operation needs; empty means it is open. */
  security?: { [scheme: string]: string[] }[];
  requestBody?: {
    required?: boolean;
    content: Record<string, { schema: SchemaObject; example?: unknown }>;
  };
  responses: Record<string, ResponseObject>;
}

/** The methods a path answers. */
export type PathItemObject = Record<string, OperationObject>;

/** The document, as OpenAPI 3.1 describes it. */
export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    summary?: string;
    description?: string;
    license?: { name: string; identifier?: string };
  };
  servers?: { url: string; description?: string }[];
  tags?: { name: string; description?: string }[];
  externalDocs?: { url: string; description?: string };
  paths: Record<string, PathItemObject>;
  components?: {
    schemas?: Record<string, SchemaObject>;
    securitySchemes?: Record<string, { type: string; scheme?: string; description?: string }>;
  };
}

/** The API version, as `package.json` has it. */
const API_VERSION = "0.2.0";

/** The canonical, versioned root of the read API. */
const API_V1 = "/api/v1";
const API_V2 = "/api/v2";
/** The unversioned root, an alias of `API_V1` for existing clients. */
const API_ALIAS = "/api";

/** Mark deprecated paths and document their standard response headers. */
function markDeprecatedPaths(paths: Record<string, PathItemObject>): void {
  for (const [path, item] of Object.entries(paths)) {
    const notice = deprecationForPath(path);
    if (!notice) continue;
    for (const operation of Object.values(item)) {
      if (!operation || typeof operation !== "object") continue;
      operation.deprecated = true;
      const note = `Deprecated: the unversioned /api alias is replaced by ${notice.replacement} (sunset ${notice.sunset}). Responses carry Deprecation, Sunset and Link headers.`;
      operation.description = operation.description ? `${operation.description} ${note}` : note;
      for (const response of Object.values(operation.responses)) {
        response.headers = {
          Deprecation: {
            description: "Unix seconds of the release that announced the deprecation, as @<unix seconds> (RFC 9745).",
            schema: { type: "string" },
          },
          Sunset: {
            description: "HTTP date after which the deprecated route may be removed.",
            schema: { type: "string" },
          },
          Link: {
            description: "Link to API_CHANGELOG.md with rel=deprecation.",
            schema: { type: "string" },
          },
          ...(response.headers ?? {}),
        };
      }
    }
  }
}

/**
 * The human-readable API reference, served at `/api/docs`.
 *
 * The page and its scripts are all served by this process: ReDoc's
 * standalone bundle comes from the npm package at runtime, never from a CDN,
 * so the documentation works offline and inside a locked-down network. The
 * bootstrap is an external module rather than an inline script, which keeps
 * the page compatible with the default `script-src 'self'` policy; it imports
 * the bundle's `init` export (ReDoc 3 ships an ES module).
 */
export const DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Payflow API documentation</title>
    <style>body { margin: 0; padding: 0; }</style>
  </head>
  <body>
    <div id="redoc-container"></div>
    <script type="module" src="/api/docs/docs.js"></script>
  </body>
</html>
`;

/**
 * The page's bootstrap script: point ReDoc at the OpenAPI document this
 * instance serves. ReDoc's own bundle is served beside it.
 */
export const DOCS_INIT_SCRIPT = `import { init } from "/api/docs/redoc.standalone.js";

init("/api/openapi.json", {}, document.getElementById("redoc-container"));
`;


/** How the document is mounted and what it may mention. */
export interface OpenApiOptions {
  /**
   * The networks this instance serves, by name. Each one is reachable under
   * `/api/<name>/...` beside the default network's unprefixed paths.
   */
  networks: string[];
}

const AMOUNT_DESCRIPTION =
  "Decimal string in the token's smallest unit (stroops for XLM). Never a JSON number, so no precision is lost.";

const ADDRESS_DESCRIPTION =
  "A Stellar address: an account (G...) or a contract (C...). The checksum is checked.";

/** `$ref` to the shared amount schema. */
const amount = (): SchemaObject => ({ $ref: "#/components/schemas/AmountString" });

/** The deprecation policy and headers, for the info description. */
const DEPRECATION_DESCRIPTION =
  "Responses from a deprecated route carry `Deprecation: @<unix seconds>`, " +
  "`Sunset: <HTTP date>` and `Link: <API_CHANGELOG.md>; rel=\"deprecation\"` headers, " +
  "and the deprecated operations carry `deprecated: true` in this document.";

/** A decimal string in the token's smallest unit. */
const amountSchema = (): SchemaObject => ({
  type: "string",
  pattern: "^[0-9]+$",
  description: AMOUNT_DESCRIPTION,
  examples: ["10000000"],
});

/** A query parameter holding a page size. */
const limitParameter = (): ParameterObject => ({
  name: "limit",
  in: "query",
  required: false,
  description: "How many rows to return. Capped at 200; a larger value is not an error.",
  schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
});

/**
 * A query parameter bounding a range: unix seconds or an ISO 8601
 * date/date-time, both inclusive at the endpoints. A date-only `from` starts
 * the day and a date-only `to` ends it, both in UTC.
 */
const dateBoundParameter = (name: "from" | "to", description: string): ParameterObject => ({
  name,
  in: "query",
  required: false,
  description,
  schema: {
    oneOf: [
      { type: "integer", minimum: 0, description: "Unix seconds." },
      {
        type: "string",
        description: "An ISO 8601 date or date-time with a timezone, e.g. `2026-10-01`.",
      },
    ],
  },
});

/** A query parameter holding a number of days. */
const daysParameter = (): ParameterObject => ({
  name: "days",
  in: "query",
  required: false,
  description: "How many days into the future to project. Capped at 365.",
  schema: { type: "integer", minimum: 1, maximum: 365, default: 30 },
});

/** A query parameter holding a calendar bucket size. */
const bucketParameter = (): ParameterObject => ({
  name: "bucket",
  in: "query",
  required: false,
  description: "The calendar period the report is grouped by.",
  schema: { type: "string", enum: ["day", "week", "month"], default: "month" },
});

/** A query parameter holding a merchant address. */
const merchantParameter = (): ParameterObject => ({
  name: "merchant",
  in: "query",
  required: false,
  description: "Only rows belonging to this merchant.",
  schema: { type: "string", description: ADDRESS_DESCRIPTION },
});

/** An opaque cursor from a previous page's `nextCursor`; fetch the page after it. */
const cursorParameter = (): ParameterObject => ({
  name: "cursor",
  in: "query",
  required: false,
  description:
    "Opaque cursor returned by a previous page. Page by primary key, not by offset; null on the final page.",
  schema: { type: "string" },
});

/** A query parameter holding a subscriber address. */
const subscriberParameter = (): ParameterObject => ({
  name: "subscriber",
  in: "query",
  required: false,
  description: "Only rows belonging to this subscriber.",
  schema: { type: "string", description: ADDRESS_DESCRIPTION },
});

/** A path parameter holding a plan or mandate id. */
const idParameter = (name = "id"): ParameterObject => ({
  name,
  in: "path",
  required: true,
  description: "The on-chain id of the plan or mandate.",
  schema: { type: "integer", minimum: 1 },
});

/** A path parameter holding an address. */
const addressParameter = (name = "address"): ParameterObject => ({
  name,
  in: "path",
  required: true,
  description: "The account or contract the report is about.",
  schema: { type: "string", description: ADDRESS_DESCRIPTION },
});

/** A path parameter that must be a merchant account rather than a contract. */
const merchantAccountParameter = (): ParameterObject => ({
  name: "address",
  in: "path",
  required: true,
  description: "The merchant's Stellar account address (G...).",
  schema: { type: "string", pattern: "^G[A-Z2-7]{55}$" },
});

/** The structured error envelope every non-2xx response uses. */
const errorResponse = (description: string): ResponseObject => ({
  description,
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/Error" },
    },
  },
});

/** A transient 503 that carries a `Retry-After` header with the suggested wait in seconds. */
const transient503 = (description: string): ResponseObject => ({
  ...errorResponse(description),
  headers: {
    "Retry-After": {
      description: "Suggested number of seconds to wait before retrying the request.",
      schema: { type: "integer", example: 30 },
    },
  },
});

/** The standard "not found" answer of an id-bearing route. */
const notFound = (code: string, what: string): ResponseObject =>
  errorResponse(`No ${what} exists with that id (error.code = "${code}").`);

/** The standard "bad parameter" answer. */
const invalidRequest = (): ResponseObject =>
  errorResponse(
    'A query or path parameter is not valid; error.code = "invalid_request" and error.details names the parameter.',
  );

/** How a merchant-only route is authorised, for its description. */
const MERCHANT_PROOF = (message: string): string =>
  `The caller proves control of the merchant address with an ed25519 signature over \`${message}\` (\`merchant\`, \`timestamp\`, \`signature\`), or with a SEP-10 JWT from \`/api/auth\` as \`Authorization: Bearer <token>\`, in which case \`merchant\` is the token's account and may be omitted.`;

/** The `{ merchant, timestamp, signature }` proof of a merchant-only POST. */
const merchantProofBody = (message: string): NonNullable<OperationObject["requestBody"]> => ({
  required: false,
  content: {
    "application/json": {
      schema: {
        type: "object",
        description: `Omitted under a SEP-10 bearer token. The signature is over \`${message}\`.`,
        properties: {
          merchant: { type: "string", description: ADDRESS_DESCRIPTION },
          timestamp: { type: "integer", description: "Unix seconds. Signatures older than ten minutes are refused." },
          signature: { type: "string", description: `Base64-encoded ed25519 signature of \`${message}\`.` },
        },
      },
    },
  },
});

/** The same proof, as query parameters of a merchant-only GET. */
const merchantProofQuery = (message: string): ParameterObject[] => [
  { name: "merchant", in: "query", required: false, description: ADDRESS_DESCRIPTION, schema: { type: "string" } },
  {
    name: "timestamp",
    in: "query",
    required: false,
    description: "Unix seconds. Signatures older than ten minutes are refused.",
    schema: { type: "integer", minimum: 0 },
  },
  {
    name: "signature",
    in: "query",
    required: false,
    description: `Base64-encoded ed25519 signature of \`${message}\`. All three are required without a bearer token.`,
    schema: { type: "string" },
  },
];

/** A path parameter holding a webhook id. */
const webhookIdParameter = (): ParameterObject => ({
  name: "id",
  in: "path",
  required: true,
  description: "The webhook id returned at registration.",
  schema: { type: "integer", minimum: 1 },
});

const unauthorizedProof = (): ResponseObject =>
  errorResponse('The signature is wrong, malformed or older than ten minutes, or the bearer token is invalid or expired (error.code = "unauthorized").');

/**
 * The paths of the read API, mounted under `root`.
 *
 * `root` is a versioned or unversioned API root for the default network and
 * that root plus `/<name>` for every extra network the instance serves.
 */
function apiPaths(root: string): Record<string, PathItemObject> {
  const p = (path: string): string => `${root}${path}`;
  return {
    [p("/dead-letters")]: {
      get: {
        tags: ["service"],
        summary: "Dead-lettered projection events",
        description:
          "Contract events whose projection threw an error, newest failure first. Each entry keeps the original XDR event and the error message so an operator can inspect and repair it. The indexer moves such an event to this table and advances the cursor instead of crashing the loop.",
        operationId: `listDeadLetters${operationSuffix(root)}`,
        parameters: [limitParameter(), cursorParameter()],
        responses: {
          "200": {
            description: "The dead-lettered events.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DeadLetterPage" },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/plans")]: {
      get: {
        tags: ["plans"],
        summary: "List published plans",
        description:
          "Plans a merchant has published, newest first. Each plan includes the number of distinct subscribers with at least one active mandate. With `sort=subscribers` the plans are ranked by this maintained count, most first, ties broken by plan id ascending: one page of `limit` plans, so `nextCursor` is null and `cursor` is refused.",
        operationId: `listPlans${operationSuffix(root)}`,
        parameters: [
          merchantParameter(),
          {
            name: "q",
            in: "query",
            required: false,
            description: "Case-insensitive substring match on the plan name.",
            schema: { type: "string", maxLength: 256 },
          },
          {
            name: "name_prefix",
            in: "query",
            required: false,
            description:
              "Case-insensitive plan-name prefix for discovery search, served by the normalized-name index. Unlike `q`, it matches only from the start of the name.",
            schema: { type: "string", maxLength: 256 },
          },
          {
            name: "active",
            in: "query",
            required: false,
            description:
              "Only plans with this active status: `true` for open plans, `false` for deactivated ones.",
            schema: { type: "string", enum: ["true", "false"] },
          },
          {
            name: "token",
            in: "query",
            required: false,
            description: "Only plans for this token: `native` or a contract address.",
            schema: { type: "string" },
          },
          cursorParameter(),
          limitParameter(),
          {
            name: "sort",
            in: "query",
            required: false,
            description:
              "`subscribers` ranks the plans by distinct active subscribers, most first, ties broken by plan id ascending. Absent: newest first.",
            schema: { type: "string", enum: ["subscribers"] },
          },
        ],
        responses: {
          "200": {
            description: "The plans.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    plans: { type: "array", items: { $ref: "#/components/schemas/Plan" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description:
                        "Opaque cursor to fetch the next page; null when this is the final page.",
                    },
                  },
                  required: ["plans", "nextCursor"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "429": errorResponse('The per-IP rate limit was reached (error.code = "rate_limited").'),
        },
      },
    },
    [p("/plans/batch")]: {
      post: {
        tags: ["plans"],
        summary: "Batch plan lookup",
        description:
          "Look up up to 50 plans by id in one request. The body is `{ \"ids\": [\"1\", \"2\"] }`. Plans that exist are returned in `plans`, keyed by their decimal id, including deactivated ones (`open: false`); ids that do not exist get an entry in `errors`. Repeated ids are de-duped. Public read endpoint: no authentication is required.",
        operationId: `batchPlans${operationSuffix(root)}`,
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/BatchPlanRequest" } },
          },
        },
        responses: {
          "200": {
            description: "The found plans and the per-id errors.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/BatchPlansResponse" } },
            },
          },
          "400": errorResponse(
            'More than 50 ids (error.code = "too_many_ids"), a malformed body or id (error.code = "invalid_ids"), or an unknown query parameter (error.code = "invalid_request").',
          ),
        },
      },
    },
    [p("/plans/{id}")]: {
      get: {
        tags: ["plans"],
        summary: "One plan",
        operationId: `getPlan${operationSuffix(root)}`,
        parameters: [idParameter()],
        responses: {
          "200": {
            description: "The plan.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Plan" } },
            },
          },
          "400": invalidRequest(),
          "404": notFound("plan_not_found", "plan"),
          "410": errorResponse('The plan was deactivated and is gone (error.code = "plan_gone").'),
        },
      },
    },
    [p("/plans/{id}/stats")]: {
      get: {
        tags: ["plans"],
        summary: "Statistics for one plan",
        description:
          "Active and total mandates, cancellations, the gross amount collected, the average number of settled charges per mandate, and the average and median lifetime value per subscriber net of the protocol fee.",
        operationId: `getPlanStats${operationSuffix(root)}`,
        parameters: [idParameter()],
        responses: {
          "200": {
            description: "The plan's statistics.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/PlanStats" } },
            },
          },
          "400": invalidRequest(),
          "404": notFound("plan_not_found", "plan"),
          "410": errorResponse('The plan was deactivated and is gone (error.code = "plan_gone").'),
        },
      },
    },
    [p("/plans/{id}/funnel")]: {
      get: {
        tags: ["plans"],
        summary: "A plan's page-view conversion funnel",
        description:
          "Page views and indexed mandate starts in a half-open time window. `from` and `to` are Unix seconds; absent bounds default to the previous 30 days. Views are counted from minute buckets whose bucket start falls within the window. `conversion_rate` is `subscribes / views`, or 0 when there are no views.",
        operationId: `getPlanFunnel${operationSuffix(root)}`,
        parameters: [
          idParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the window, inclusive, in Unix seconds. Defaults to 30 days before `to` (or now).",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description: "End of the window, exclusive, in Unix seconds. Defaults to now.",
            schema: { type: "integer", minimum: 0 },
          },
        ],
        responses: {
          "200": {
            description: "The plan's page-view funnel.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/PlanFunnel" } },
            },
          },
          "400": invalidRequest(),
          "404": notFound("plan_not_found", "plan"),
          "410": errorResponse('The plan was deactivated and is gone (error.code = "plan_gone").'),
        },
      },
    },
    [p("/plans/{id}/views")]: {
      post: {
        tags: ["plans"],
        summary: "Record a plan page view",
        description:
          "Increment this plan's page-view count in the current Unix-minute bucket. Public endpoint for the plan page; rate-limited per IP.",
        operationId: `recordPlanView${operationSuffix(root)}`,
        parameters: [idParameter()],
        responses: {
          "204": { description: "The view was recorded." },
          "400": invalidRequest(),
          "404": notFound("plan_not_found", "plan"),
          "410": errorResponse('The plan was deactivated and is gone (error.code = "plan_gone").'),
        },
      },
    },
    [p("/mandates")]: {
      get: {
        tags: ["mandates"],
        summary: "List mandates",
        description:
          "Mandates, newest first. The filters can be combined; an empty value means \"no filter\". " +
          "`subscriber` is served by an index. To list one subscriber's mandates with a merchant, " +
          "pass both `subscriber` and `merchant`.",
        operationId: `listMandates${operationSuffix(root)}`,
        parameters: [
          {
            name: "ids",
            in: "query",
            required: false,
            description:
              "A comma-separated batch of at most 100 mandate ids. Ids that do not exist are omitted.",
            schema: { type: "string" },
          },
          subscriberParameter(),
          merchantParameter(),
          {
            name: "status",
            in: "query",
            required: false,
            description: "Only mandates in this state.",
            schema: { type: "string", enum: ["Active", "Paused", "Cancelled", "Completed"] },
          },
          cursorParameter(),
          limitParameter(),
        ],
        responses: {
          "200": {
            description: "The mandates.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    mandates: { type: "array", items: { $ref: "#/components/schemas/Mandate" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description:
                        "Opaque cursor to fetch the next page; null when this is the final page.",
                    },
                  },
                  required: ["mandates", "nextCursor"],
                },
              },
            },
          },
          "400": errorResponse(
            'A malformed id list (error.code = "invalid_ids") or an invalid parameter (error.code = "invalid_request").',
          ),
        },
      },
    },
    [p("/mandates/batch")]: {
      post: {
        tags: ["mandates"],
        summary: "Batch mandate lookup",
        description:
          "Look up up to 50 mandates by id in one request, avoiding N+1 round trips. The body is `{ \"ids\": [\"1\", \"2\"] }`. Ids that exist are returned in `mandates`, keyed by their decimal id; ids that do not exist get an entry in `errors`, keyed by the same id. More than 50 ids is refused with `400` and `error.code = \"too_many_ids\"`; a malformed body or id is `400` with `error.code = \"invalid_ids\"`. Public read endpoint: no authentication is required.",
        operationId: `batchMandates${operationSuffix(root)}`,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BatchMandateRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "The found mandates and the per-id errors.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/BatchMandatesResponse" },
              },
            },
          },
          "400": errorResponse(
            'More than 50 ids (error.code = "too_many_ids"), or a malformed body or id (error.code = "invalid_ids").',
          ),
        },
      },
    },
    [p("/mandates/{id}")]: {
      get: {
        tags: ["mandates"],
        summary: "One mandate",
        operationId: `getMandate${operationSuffix(root)}`,
        parameters: [idParameter()],
        responses: {
          "200": {
            description: "The mandate.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Mandate" } },
            },
          },
          "400": invalidRequest(),
          "404": notFound("mandate_not_found", "mandate"),
        },
      },
    },
    [p("/mandates/{id}/timeline")]: {
      get: {
        tags: ["mandates"],
        summary: "A mandate's complete lifecycle timeline",
        description: "Subscription, charge, pause/resume, cancellation, ending and completion events in ascending ledger order. Amounts and fees are decimal strings.",
        operationId: `listMandateTimeline${operationSuffix(root)}`,
        parameters: [idParameter()],
        responses: {
          "200": {
            description: "The mandate's ordered lifecycle events.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    events: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          mandateId: { type: "integer" },
                          txHash: { type: "string" },
                          kind: { type: "string", enum: ["subscribed", "charged", "pause_changed", "cancelled", "mandate_ended", "mandate_completed"] },
                          ledger: { type: "integer" },
                          at: { type: ["integer", "null"], description: "Ledger close time in Unix seconds." },
                          details: { type: "object", additionalProperties: { type: ["string", "boolean"] } },
                        },
                        required: ["mandateId", "txHash", "kind", "ledger", "at", "details"],
                      },
                    },
                  },
                  required: ["events"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "404": notFound("mandate_not_found", "mandate"),
        },
      },
    },
    [p("/mandates/{id}/charges")]: {
      get: {
        tags: ["mandates"],
        summary: "A mandate's settlement history",
        description:
          "The charges settled for this mandate, newest first, cursor-paginated: pass `nextCursor` back as `cursor` for the next page (null on the final page). Each charge carries its amount/fee breakdown: `gross_amount` is what the subscriber paid (`amount + fee`) and `net_amount` what the merchant kept (`amount`). `from` and `to` filter by the charge's ledger close time and are both inclusive; `to` covers the whole second. Each accepts unix seconds or an ISO 8601 date/date-time. A date-only `2026-10-01` covers the whole UTC day, while `2026-10-01T12:00:00Z` is that exact instant. A `from` later than `to` is `400 invalid_request`.",
        operationId: `listMandateCharges${operationSuffix(root)}`,
        parameters: [
          idParameter(),
          limitParameter(),
          cursorParameter(),
          dateBoundParameter("from", "Start of the range, inclusive. Unbounded when absent."),
          dateBoundParameter("to", "End of the range, inclusive. Unbounded when absent."),
        ],
        responses: {
          "200": {
            description: "The charges.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    charges: { type: "array", items: { $ref: "#/components/schemas/ChargeHistoryItem" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description: "Opaque cursor to fetch the next page; null when this is the final page.",
                    },
                  },
                  required: ["charges", "nextCursor"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "404": notFound("mandate_not_found", "mandate"),
        },
      },
    },
    [p("/mandates/{id}/attempts")]: {
      get: {
        tags: ["mandates"],
        summary: "The keeper's charge attempts for a mandate",
        description:
          "Every attempt the keeper made to charge this mandate in the last 90 days, newest first: when, how it ended, the error code, the transaction hash and the backoff that followed. `skipped` means the vault could not cover the charge, so nothing was submitted.",
        operationId: `listChargeAttempts${operationSuffix(root)}`,
        parameters: [idParameter(), limitParameter(), cursorParameter()],
        responses: {
          "200": {
            description: "The attempts.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    attempts: { type: "array", items: { $ref: "#/components/schemas/ChargeAttempt" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description: "Opaque cursor to fetch the next page; null when this is the final page.",
                    },
                  },
                  required: ["attempts", "nextCursor"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "404": notFound("mandate_not_found", "mandate"),
        },
      },
    },
    [p("/webhooks")]: {
      post: {
        tags: ["webhooks"],
        summary: "Register a webhook for merchant notifications",
        description:
          "Registers a URL to receive signed POSTs for the merchant's configured notifications, including charge events and monthly reports. The caller proves control of the merchant's Stellar address with an ed25519 signature over `payflow-webhook:v1:<merchant>:<url>:<timestamp>`; the returned secret is used to verify the `Payflow-Signature` header on deliveries. `events` selects the event types this webhook receives; omitted, it receives every supported event. An event is only enqueued for a webhook that lists it, so a filtered webhook never sees it, not even in its delivery history. Compute HMAC-SHA256 over the exact raw request body bytes and compare it with each `sha256=<hex>` value in the comma-separated header using a constant-time comparison. During secret rotation, accept a matching signature under either active secret.",
        operationId: `registerWebhook${operationSuffix(root)}`,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/WebhookRegistrationRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "The webhook registration, including its HMAC signing secret.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Webhook" },
              },
            },
          },
          "400": invalidRequest(),
          "429": errorResponse('The per-IP rate limit was reached (error.code = "rate_limited").'),
        },
      },
      get: {
        tags: ["webhooks"],
        summary: "List a merchant's webhooks",
        description:
          "The merchant's registered webhooks, newest first, including paused endpoints. Secrets are never returned, only their last four characters. Repeated delivery failures open a per-endpoint circuit for a cooldown; `pausedUntil` identifies the pause and `circuitState` reports open, half-open or closed. The caller proves control of the merchant address with an ed25519 signature over `payflow-webhook-list:v1:<merchant>:<timestamp>`.",
        operationId: `listWebhooks${operationSuffix(root)}`,
        parameters: [
          {
            name: "merchant",
            in: "query",
            required: true,
            description: ADDRESS_DESCRIPTION,
            schema: { type: "string" },
          },
          {
            name: "timestamp",
            in: "query",
            required: true,
            description: "Unix seconds. Signatures older than ten minutes are refused.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "signature",
            in: "query",
            required: true,
            description: "Base64-encoded ed25519 signature of `payflow-webhook-list:v1:<merchant>:<timestamp>`.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "The merchant's webhooks.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    merchant: { type: "string", description: ADDRESS_DESCRIPTION },
                    webhooks: { type: "array", items: { $ref: "#/components/schemas/WebhookSummary" } },
                  },
                  required: ["merchant", "webhooks"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "401": errorResponse('The signature is wrong, malformed or older than ten minutes (error.code = "unauthorized").'),
        },
      },
    },
    [p("/webhooks/events")]: {
      get: {
        tags: ["webhooks"],
        summary: "The webhook event catalogue",
        description:
          "Every event type a webhook can receive, with the JSON Schema (draft-07) of its delivery body. Public and static; an SDK generator can build typed event models from it. `subscribable` says whether the type can be listed in a webhook's `events`; `ping` is always delivered by `POST /webhooks/{id}/test` and is not.",
        operationId: `listWebhookEvents${operationSuffix(root)}`,
        responses: {
          "200": {
            description: "The event types and their schemas.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/WebhookEvents" } },
            },
          },
        },
      },
    },
    [p("/webhooks/{id}")]: {
      delete: {
        tags: ["webhooks"],
        summary: "Delete a webhook",
        description:
          "Removes one of the merchant's webhooks: it receives no further deliveries, and retries already scheduled are dropped. The caller proves control of the merchant address with an ed25519 signature over `payflow-webhook-delete:v1:<merchant>:<id>:<timestamp>`, sent as a JSON body or, for clients that cannot send a DELETE body, as `merchant`, `timestamp` and `signature` query parameters.",
        operationId: `deleteWebhook${operationSuffix(root)}`,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            description: "The webhook id returned at registration.",
            schema: { type: "integer", minimum: 1 },
          },
        ],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/WebhookDeleteRequest" },
            },
          },
        },
        responses: {
          "204": { description: "The webhook was deleted." },
          "400": invalidRequest(),
          "401": errorResponse('The signature is wrong, malformed or older than ten minutes (error.code = "unauthorized").'),
          "404": errorResponse('No active webhook with that id belongs to the merchant (error.code = "not_found").'),
        },
      },
    },
    [p("/webhooks/{id}/rotate")]: {
      post: {
        tags: ["webhooks"],
        summary: "Rotate a webhook's signing secret",
        description:
          "Replaces the webhook's HMAC secret and returns the new one, this once. Until `previousSecretExpiresAt` (WEBHOOK_SECRET_OVERLAP_S after the rotation) every delivery carries two signatures, `Payflow-Signature: sha256=<new>, sha256=<old>`, so the receiver can switch secrets without missing a delivery; afterwards only the new secret signs. " +
          MERCHANT_PROOF("payflow-webhook-rotate:v1:<merchant>:<id>:<timestamp>"),
        operationId: `rotateWebhookSecret${operationSuffix(root)}`,
        parameters: [webhookIdParameter()],
        requestBody: merchantProofBody("payflow-webhook-rotate:v1:<merchant>:<id>:<timestamp>"),
        responses: {
          "200": {
            description: "The new secret.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookRotation" } } },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "404": errorResponse('No active webhook with that id belongs to the merchant (error.code = "not_found").'),
        },
      },
    },
    [p("/webhooks/{id}/test")]: {
      post: {
        tags: ["webhooks"],
        summary: "Send a webhook a test event",
        description:
          "Delivers `{ \"event\": \"ping\", \"webhook_id\", \"merchant\" }` through the normal delivery path — the same headers and signatures as a charge, and the same backoff retries when it fails — and answers with the first attempt's outcome. " +
          MERCHANT_PROOF("payflow-webhook-test:v1:<merchant>:<id>:<timestamp>"),
        operationId: `testWebhook${operationSuffix(root)}`,
        parameters: [webhookIdParameter()],
        requestBody: merchantProofBody("payflow-webhook-test:v1:<merchant>:<id>:<timestamp>"),
        responses: {
          "200": {
            description: "How the first attempt went; a failed one is `pending` with its retry time.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookTestResult" } } },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "404": errorResponse('No webhook with that id is receiving deliveries for the merchant (error.code = "not_found").'),
        },
      },
    },
    [p("/webhooks/{id}/deliveries")]: {
      get: {
        tags: ["webhooks"],
        summary: "A webhook's delivery history",
        description:
          "The webhook's last 100 delivery attempts, paginated newest first; a delivery that failed and was retried shows every attempt. Each attempt includes the SHA-256 request-body hash, a response-body snippet capped at 512 bytes, and latency. A deleted webhook keeps its history. " +
          MERCHANT_PROOF("payflow-webhook-deliveries:v1:<merchant>:<id>:<timestamp>"),
        operationId: `listWebhookDeliveries${operationSuffix(root)}`,
        parameters: [
          webhookIdParameter(),
          ...merchantProofQuery("payflow-webhook-deliveries:v1:<merchant>:<id>:<timestamp>"),
          cursorParameter(),
          {
            name: "limit",
            in: "query",
            required: false,
            description: "Number of attempts per page, capped at 100; defaults to 100.",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 100 },
          },
        ],
        responses: {
          "200": {
            description: "The attempts.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    webhookId: { type: "integer" },
                    deliveries: { type: "array", items: { $ref: "#/components/schemas/WebhookDelivery" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description: "Opaque cursor to fetch the next page; null on the final page.",
                    },
                  },
                  required: ["webhookId", "deliveries", "nextCursor"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "404": errorResponse('No webhook with that id belongs to the merchant (error.code = "not_found").'),
        },
      },
    },
    [p("/webhooks/{id}/deliveries/{deliveryId}/redeliver")]: {
      post: {
        tags: ["webhooks"],
        summary: "Redeliver a webhook delivery",
        description:
          "Immediately retries a recorded delivery through the normal signed delivery path. The delivery keeps its original idempotency key and payload. " +
          MERCHANT_PROOF("payflow-webhook-redeliver:v1:<merchant>:<id>:<deliveryId>:<timestamp>"),
        operationId: `redeliverWebhookDelivery${operationSuffix(root)}`,
        parameters: [
          webhookIdParameter(),
          {
            name: "deliveryId",
            in: "path",
            required: true,
            description: "The deliveryId returned in the delivery history.",
            schema: { type: "integer", minimum: 1 },
          },
        ],
        requestBody: merchantProofBody(
          "payflow-webhook-redeliver:v1:<merchant>:<id>:<deliveryId>:<timestamp>",
        ),
        responses: {
          "200": {
            description: "The result of the immediate attempt.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookTestResult" } } },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "404": errorResponse('No active webhook delivery with that id belongs to the merchant (error.code = "not_found").'),
          "409": errorResponse('A redelivery is already in progress (error.code = "conflict").'),
        },
      },
    },
    [p("/auth")]: {
      get: {
        tags: ["auth"],
        summary: "SEP-10 challenge",
        description:
          "A SEP-10 challenge transaction for `account` to sign: sequence number 0, the server account as source, fifteen-minute time bounds, a `<home domain> auth` manage data operation with the account as source and a random nonce, and a `web_auth_domain` operation, signed by the server. `memo` and muxed accounts are not supported; `client_domain` is ignored. Only served when SEP10_SIGNING_KEY is set; every response carries `Access-Control-Allow-Origin: *`.",
        operationId: `getAuthChallenge${operationSuffix(root)}`,
        parameters: [
          { name: "account", in: "query", required: true, description: "The Stellar account (G...) signing in.", schema: { type: "string" } },
          { name: "home_domain", in: "query", required: false, description: "Must be the configured home domain when given.", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "The challenge.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthChallenge" } } },
          },
          "400": invalidRequest(),
        },
      },
      post: {
        tags: ["auth"],
        summary: "Exchange a signed SEP-10 challenge for a JWT",
        description:
          "Verifies the client-signed challenge — the server's signature, time bounds, home and web auth domains, and the client signatures: an existing account's signers must meet its medium threshold, an account not on the network must sign with its master key — and returns a short-lived HS256 JWT (`iss`, `sub`, `iat`, `exp`, `jti`). Each challenge yields one token. Accepts JSON or `application/x-www-form-urlencoded`.",
        operationId: `getAuthToken${operationSuffix(root)}`,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { transaction: { type: "string", description: "The signed challenge, base64 XDR." } },
                required: ["transaction"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "The token.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthToken" } } },
          },
          "400": errorResponse('The challenge is malformed, expired, already used, not this server\'s, or not signed with enough weight (error.code = "invalid_request").'),
        },
      },
    },
    [p("/auth/rotate")]: {
      post: {
        tags: ["auth"],
        summary: "Rotate a refresh token for a new JWT",
        description:
          "Exchanges a refresh token for a new short-lived JWT and the next refresh token. The consumed refresh token is revoked, so a stolen refresh token can be used only once; its second use fails because its hash is already revoked. Only served when SEP10_SIGNING_KEY is set.",
        operationId: `rotateAuthToken${operationSuffix(root)}`,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  refresh_token: { type: "string", description: "The refresh token returned at sign-in or at the last rotation." },
                },
                required: ["refresh_token"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "The new JWT and the next refresh token.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthToken" } } },
          },
          "400": invalidRequest(),
          "401": errorResponse('The refresh token is unknown, revoked or expired (error.code = "unauthorized").'),
        },
      },
    },
    [p("/due")]: {
      get: {
        tags: ["keeper"],
        summary: "Mandates that can be charged right now",
        description:
          "Active mandates whose next charge has come due. `funded` says whether the last known vault balance covers the charge, so a caller can tell a mandate that is merely due from one the keeper would skip.",
        operationId: `listDueMandates${operationSuffix(root)}`,
        parameters: [limitParameter(), cursorParameter()],
        responses: {
          "200": {
            description: "The due mandates.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    now: { type: "integer", description: "The instant the list was built, in unix seconds." },
                    due: { type: "array", items: { $ref: "#/components/schemas/DueMandate" } },
                    nextCursor: {
                      type: ["string", "null"],
                      description: "Opaque cursor to fetch the next page; null when this is the final page.",
                    },
                  },
                  required: ["now", "due", "nextCursor"],
                },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/summary")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's summary",
        description:
          "Active mandates, the gross amount collected, the charge count, MRR and ARR, and the same revenue broken down per token.",
        operationId: `getMerchantSummary${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The merchant's summary.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantSummary" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/analytics")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's mandate analytics",
        description:
          "Current projection analytics: median and p90 mandate tenure in days, median (p50) and nearest-rank p90 lifetime value per distinct subscriber, and cancellations during the previous 30 days divided by the current active mandate count. Values are computed from the projection for each request.",
        operationId: `getMerchantAnalytics${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The merchant's analytics.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MerchantAnalytics" },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/reports/monthly")]: {
      post: {
        tags: ["merchants"],
        summary: "Queue this month's merchant summary",
        description:
          "Queues the current UTC calendar month's MRR, new subscribers, churn and top plan for webhook delivery. A merchant can queue at most one report per calendar month; the webhook must subscribe to `monthly_report` and the merchant must enable that event in notification preferences. Prove control with a SEP-10 bearer token for the account, or sign `payflow-monthly-report:v1:<merchant>:<timestamp>` with the merchant's ed25519 key.",
        operationId: `createMerchantMonthlyReport${operationSuffix(root)}`,
        parameters: [merchantAccountParameter()],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  timestamp: { type: "integer", description: "Unix seconds; required without a SEP-10 bearer token." },
                  signature: { type: "string", description: "Base64 ed25519 signature of the documented report request message; required without a SEP-10 bearer token." },
                },
              },
            },
          },
        },
        responses: {
          "202": {
            description: "The report was queued for webhook delivery.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MerchantMonthlyReportResponse" },
              },
            },
          },
          "200": {
            description: "The report was already queued, notifications are disabled, or no webhook is subscribed.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MerchantMonthlyReportResponse" },
              },
            },
          },
          "400": invalidRequest(),
          "401": errorResponse('The signature is invalid or expired, or the bearer token is invalid (error.code = "unauthorized").'),
          "403": errorResponse('The bearer token belongs to another account (error.code = "forbidden").'),
        },
      },
    },
    [p("/plans/{id}/mandates/cancel-all")]: {
      post: {
        tags: ["mandates"],
        summary: "Queue cancellation of every active plan mandate",
        description:
          "The plan must be deprecated and belong to the authenticated merchant. Supply one merchant-signed Stellar transaction calling `end_mandate` for each active mandate; transactions must use consecutive account sequence numbers and are submitted in sequence order. Each is verified against the configured subscription contract, network, merchant and mandate before a background job submits it. Authenticate with a SEP-10 bearer token or an API key with the `mandates:write` scope.",
        operationId: `cancelAllPlanMandates${operationSuffix(root)}`,
        parameters: [idParameter()],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  transactions: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "object",
                      properties: {
                        mandateId: { type: "integer", minimum: 1 },
                        transaction: {
                          type: "string",
                          maxLength: 16_384,
                          description: "Merchant-signed base64 Stellar transaction XDR.",
                        },
                      },
                      required: ["mandateId", "transaction"],
                      additionalProperties: false,
                    },
                  },
                },
                required: ["transactions"],
                additionalProperties: false,
              },
            },
          },
        },
        responses: {
          "202": {
            description: "The complete batch was queued.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    jobId: { type: "string", format: "uuid" },
                    status: { type: "string", enum: ["queued"] },
                    planId: { type: "integer" },
                    total: { type: "integer" },
                  },
                  required: ["jobId", "status", "planId", "total"],
                },
              },
            },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "403": errorResponse("The authenticated merchant does not own the plan or the API key lacks mandates:write scope."),
          "404": errorResponse("The plan does not exist."),
          "409": errorResponse("The plan must be deprecated before its active mandates can be cancelled."),
        },
      },
    },
    [p("/jobs/{id}")]: {
      get: {
        tags: ["mandates"],
        summary: "Get a batch cancellation job",
        description:
          "Returns progress and per-mandate transaction outcomes. Only the authenticated merchant that created the job can read it; use SEP-10 or an API key with `mandates:write`.",
        operationId: `getBatchCancellationJob${operationSuffix(root)}`,
        parameters: [{
          name: "id",
          in: "path",
          required: true,
          description: "The UUID returned when the batch was queued.",
          schema: { type: "string", format: "uuid" },
        }],
        responses: {
          "200": {
            description: "The cancellation job and its transaction outcomes.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    jobId: { type: "string", format: "uuid" },
                    planId: { type: "integer" },
                    status: { type: "string", enum: ["queued", "running", "completed", "partial_failure", "failed"] },
                    createdAt: { type: "integer" },
                    updatedAt: { type: "integer" },
                    transactions: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          mandateId: { type: "integer" },
                          status: { type: "string", enum: ["pending", "submitted", "completed", "failed"] },
                          txHash: { type: ["string", "null"] },
                          error: { type: ["string", "null"] },
                        },
                        required: ["mandateId", "status", "txHash", "error"],
                      },
                    },
                  },
                  required: ["jobId", "planId", "status", "createdAt", "updatedAt", "transactions"],
                },
              },
            },
          },
          "401": unauthorizedProof(),
          "404": errorResponse("The job does not exist or belongs to another merchant."),
        },
      },
    },
    [p("/merchants/{address}/notification-preferences")]: {
      get: {
        tags: ["merchants"],
        summary: "Get a merchant's notification preferences",
        description:
          "Returns the event types that trigger the merchant's webhook deliveries. If no preference has been saved, every supported event is enabled. The caller proves control of the merchant account with an ed25519 signature over `payflow-notification-preferences:get:v1:<merchant>:<timestamp>`, or with a SEP-10 bearer token for that account.",
        operationId: `getMerchantNotificationPreferences${operationSuffix(root)}`,
        parameters: [
          merchantAccountParameter(),
          { name: "timestamp", in: "query", required: false, description: "Unix seconds; required without a SEP-10 bearer token.", schema: { type: "integer" } },
          { name: "signature", in: "query", required: false, description: "Base64 ed25519 signature of the documented GET message; required without a SEP-10 bearer token.", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "The merchant's notification preferences.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantNotificationPreferences" } },
            },
          },
          "400": invalidRequest(),
          "401": errorResponse('The signature is invalid or expired, or the bearer token belongs to another account (error.code = "unauthorized").'),
        },
      },
      put: {
        tags: ["merchants"],
        summary: "Set a merchant's notification preferences",
        description:
          "Replaces the event types that trigger the merchant's webhook deliveries. An empty list disables all event deliveries. Without a SEP-10 bearer token for this account, sign `payflow-notification-preferences:set:v1:<merchant>:<sorted comma-separated events>:<timestamp>` with the merchant's ed25519 key.",
        operationId: `putMerchantNotificationPreferences${operationSuffix(root)}`,
        parameters: [merchantAccountParameter()],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  events: {
                    type: "array",
                    items: { type: "string", enum: ["charged", "charge.failing", "charge.recovered", "monthly_report"] },
                    description: "Unique event names to enable; an empty array disables all notifications.",
                  },
                  timestamp: { type: "integer", description: "Unix seconds; required without a SEP-10 bearer token." },
                  signature: { type: "string", description: "Base64 ed25519 signature of the documented SET message; required without a SEP-10 bearer token." },
                },
                required: ["events"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "The saved notification preferences.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantNotificationPreferences" } },
            },
          },
          "400": invalidRequest(),
          "401": errorResponse('The signature is invalid or expired, or the bearer token belongs to another account (error.code = "unauthorized").'),
        },
      },
    },
    [p("/merchants/{address}/profile")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's self-declared profile",
        description:
          "The display name and URL the merchant last set through the plan registry's `set_profile`. **Self-declared:** the contract does not verify either value and neither does this API, so treat them as a claim the merchant makes about itself, and treat the URL as untrusted input when rendering it.",
        operationId: `getMerchantProfile${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The merchant's self-declared profile.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantProfile" } },
            },
          },
          "400": invalidRequest(),
          "404": errorResponse('The merchant has not set a profile (error.code = "profile_not_found").'),
        },
      },
    },
    [p("/merchants/{address}/unpaid")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's unpaid mandates",
        description:
          "The merchant's due mandates whose last known vault balance cannot cover the charge (the mandates `/due` reports with `funded: false`), with the shortfall and how long each has been due, longest overdue first, ties broken by mandate id. The balance is the one the indexer last saw, so it can trail the chain.",
        operationId: `listMerchantUnpaid${operationSuffix(root)}`,
        parameters: [addressParameter(), limitParameter()],
        responses: {
          "200": {
            description: "The unpaid mandates.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantUnpaid" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/subscribers")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's subscribers",
        description: "The merchant's distinct subscribers, grouped by lifetime value.",
        operationId: `listMerchantSubscribers${operationSuffix(root)}`,
        parameters: [addressParameter(), limitParameter(), cursorParameter()],
        responses: {
          "200": {
            description: "The subscribers.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MerchantSubscribers" },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/churn")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's churn",
        description:
          "How the mandate base moved over time: mandates started, cancelled by the subscriber, ended by the merchant and completed, plus the net, per calendar bucket. Also reports the subscriber cancellations in the trailing `days` window divided by mandates active at the start of that window (zero when none were active).",
        operationId: `getMerchantChurn${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          bucketParameter(),
          limitParameter(),
          {
            name: "days",
            in: "query",
            required: false,
            description: "Trailing churn-rate window in days (default 30; maximum 3,650).",
            schema: { type: "integer", minimum: 1, maximum: 3_650 },
          },
        ],
        responses: {
          "200": {
            description: "The churn report.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantChurn" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/cohorts")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's cohort retention",
        description:
          "Mandates grouped by the calendar bucket they started in, and for each cohort the share still active after 1, 2, 3... buckets: active means no cancellation, ending or completion before that bucket began. Starts and departures are bucketed by ledger close time. `limit` keeps the most recent cohorts (default 12, capped at 120); each cohort reports at most 120 periods.",
        operationId: `getMerchantCohorts${operationSuffix(root)}`,
        parameters: [addressParameter(), bucketParameter(), limitParameter()],
        responses: {
          "200": {
            description: "The cohorts.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantCohorts" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/dau")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's daily active subscribers",
        description:
          "Distinct subscribers with at least one mandate active for any part of each UTC day, oldest first. Paused, cancelled, ended and completed mandates do not count from the day after they stopped. Every day of the range is present, zeros included, except days that have not begun. The range is half-open and at most 90 days long; a longer one is a 400.",
        operationId: `getMerchantDailyActiveSubscribers${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description:
              "Start of the range, in unix seconds or as an ISO 8601 date or date-time. The whole UTC day it falls in is counted. Defaults to 30 days ending with the day of `to`.",
            schema: { type: "string" },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description:
              "End of the range (exclusive), in unix seconds or as an ISO 8601 date or date-time. A date without a time includes that day. Defaults to now.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "One entry per day.",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/DailyActiveSubscribers" },
                },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/revenue")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's revenue over time",
        description:
          "What the merchant took in, what the protocol took and what was left, per calendar bucket. The range is half-open: a charge exactly at `to` is excluded.",
        operationId: `getMerchantRevenue${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          bucketParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the range, in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description: "End of the range (exclusive), in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          limitParameter(),
        ],
        responses: {
          "200": {
            description: "The revenue report.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MerchantRevenue" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/volume")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's billed volume per token over time",
        description:
          "How much of each token the merchant billed, as a time series: for every bucket and token that holds a settled charge, the gross amount (the charge amount plus the protocol fee, what the subscribers paid) in the token's smallest unit. Buckets are UTC calendar periods of the ledger close time and only buckets with charges appear, oldest first and by token within a bucket. The range is half-open: a charge exactly at `to` is excluded.",
        operationId: `getMerchantVolume${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          {
            name: "token",
            in: "query",
            required: false,
            description: "Only this token, by contract id. Every token when absent.",
            schema: { type: "string" },
          },
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the range, in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description:
              "End of the range (exclusive), in unix seconds; must be after `from`. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "granularity",
            in: "query",
            required: false,
            description:
              "The calendar period the series is grouped by: `hour`, `day` or `week` (weeks start on Monday, UTC).",
            schema: { type: "string", enum: ["hour", "day", "week"], default: "day" },
          },
          {
            name: "limit",
            in: "query",
            required: false,
            description: "How many of the most recent points to return. Capped at 1000, which is also the default.",
            schema: { type: "integer", minimum: 1, maximum: 1000, default: 1000 },
          },
        ],
        responses: {
          "200": {
            description: "The volume series; an empty array when the merchant billed nothing in the range.",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/VolumePoint" } },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/revenue/tokens")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's revenue broken down by token",
        description:
          "Revenue split per settlement token for merchants running multi-token catalogues. Returns the total collected amount and MRR broken down by token, drawn from settled charges and active mandates.",
        operationId: `getMerchantTokenRevenue${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The revenue breakdown by token.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/TokenRevenue" },
              },
            },
          },
        },
      },
    },
    [p("/merchants/{address}/charges.csv")]: {
      get: {
        tags: ["merchants"],
        summary: "Export a merchant's charges as CSV",
        description:
          "Every settled charge for the merchant, oldest first, as a CSV download (`Content-Disposition: attachment`). Columns: `date` (ledger close time, ISO 8601 UTC), `mandate`, `subscriber`, `gross` (what the subscriber paid), `fee` (the protocol's share), `net` (what the merchant kept) and `tx_hash`. Amounts are in token units with seven decimals. The range is half-open: a charge exactly at `to` is excluded.",
        operationId: `exportMerchantCharges${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the range, in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description: "End of the range (exclusive), in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
        ],
        responses: {
          "200": {
            description: "The charges, one per row after a header row.",
            content: { "text/csv": { schema: { type: "string" } } },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/merchants/{address}/forecast")]: {
      get: {
        tags: ["merchants"],
        summary: "A merchant's forecast",
        description:
          "What the merchant's active mandates will bring in over the next N days, net of the protocol fee. Vault funding is not modelled.",
        operationId: `getMerchantForecast${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          daysParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the forecast window as a Unix timestamp in seconds. Defaults to now.",
            schema: { type: "integer", minimum: 0 },
          },
        ],
        responses: {
          "200": {
            description: "The forecast.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Forecast" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/charges.csv")]: {
      get: {
        tags: ["subscribers"],
        summary: "Export a subscriber's payments as CSV",
        description:
          "Every settled charge paid by the subscriber, oldest first, as a CSV download (`Content-Disposition: attachment`). Columns: `date` (ledger close time, ISO 8601 UTC), `merchant`, `plan` (the mandate's plan id), `amount` (what the subscriber paid, the charge amount plus the fee), `fee` (the protocol's share) and `tx_hash`. Amounts are in token units with seven decimals. The range is half-open: a charge exactly at `to` is excluded.",
        operationId: `exportSubscriberCharges${operationSuffix(root)}`,
        parameters: [
          addressParameter(),
          {
            name: "from",
            in: "query",
            required: false,
            description: "Start of the range, in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
          {
            name: "to",
            in: "query",
            required: false,
            description: "End of the range (exclusive), in unix seconds. Unbounded when absent.",
            schema: { type: "integer", minimum: 0 },
          },
        ],
        responses: {
          "200": {
            description: "The payments, one per row after a header row.",
            content: { "text/csv": { schema: { type: "string" } } },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/summary")]: {
      get: {
        tags: ["subscribers"],
        summary: "A subscriber's summary",
        description: "The subscriber's mandates and the gross total paid.",
        operationId: `getSubscriberSummary${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The subscriber's summary.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SubscriberSummary" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/dashboard")]: {
      get: {
        tags: ["subscribers"],
        summary: "A subscriber's wallet home screen",
        description:
          "Active mandates, the next charge of each and the last indexed vault balances, in one call. Public, like the reads it combines. An address with no indexed activity gets empty lists.",
        operationId: `getSubscriberDashboard${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The subscriber's dashboard.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SubscriberDashboard" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/upcoming")]: {
      get: {
        tags: ["subscribers"],
        summary: "A subscriber's upcoming charges",
        description:
          "The charges this subscriber will be billed over the next N days, with the instant each one falls due.",
        operationId: `getSubscriberUpcoming${operationSuffix(root)}`,
        parameters: [addressParameter(), daysParameter()],
        responses: {
          "200": {
            description: "The upcoming charges.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/UpcomingCharges" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/upcoming-charges")]: {
      get: {
        tags: ["subscribers"],
        summary: "A subscriber's next three charges",
        description:
          "The next three charges across all of the subscriber's active mandates, soonest first. `expected_at` is unix seconds, read from the mandate's stored `next_charge` (the projection holds a timestamp, not a ledger number, so no ledger conversion is involved). A mandate that is already due is listed at the current time; later occurrences step by the mandate's period and stop at its remaining `max_charges`. An address with no active mandates gets an empty array.",
        operationId: `getSubscriberUpcomingCharges${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "At most three upcoming charges.",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/SubscriberUpcomingCharge" },
                },
              },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/subscribers/{address}/export")]: {
      get: {
        tags: ["subscribers"],
        summary: "Export a subscriber's data",
        description:
          "Returns everything the backend holds about the subscriber — mandates, settled charges, keeper attempts, and total paid — as a JSON file download. Requires a valid SEP-10 JWT whose subject matches the `:address` path parameter.",
        operationId: `getSubscriberExport${operationSuffix(root)}`,
        parameters: [addressParameter()],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description:
              "The subscriber's full data export. The response carries `Content-Disposition: attachment; filename=\"payflow-export-{address}.json\"` so it saves directly in a browser.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SubscriberExport" } },
            },
          },
          "400": invalidRequest(),
          "401": { description: "No valid SEP-10 bearer token supplied." },
          "403": { description: "The token's subject does not match the requested address." },
        },
      },
    },
    [p("/subscribers/{address}/data")]: {
      delete: {
        tags: ["subscribers"],
        summary: "Erase a subscriber's personal data from the projection",
        description:
          "Right-to-erasure (#459). Soft-deletes the subscriber's rows in the read-side projection by stamping `erased_at`, so subscriber-facing read routes no longer expose them. Aggregate totals and counts used by merchant revenue, plan statistics and protocol statistics are retained, and nothing is changed on chain. Requires a valid SEP-10 JWT whose subject matches the `:address` path parameter. A repeat call is idempotent and keeps the original timestamp.",
        operationId: `eraseSubscriberData${operationSuffix(root)}`,
        parameters: [addressParameter()],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The erasure result, with the timestamp and soft-deleted row counts.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SubscriberErasure" } },
            },
          },
          "400": invalidRequest(),
          "401": { description: "No valid SEP-10 bearer token supplied." },
          "403": { description: "The token's subject does not match the requested address." },
        },
      },
    },
    [p("/vault/{address}")]: {
      get: {
        tags: ["vault"],
        summary: "A subscriber's vault balances",
        description: "The latest indexed balance per token the address holds.",
        operationId: `getVaultBalances${operationSuffix(root)}`,
        parameters: [addressParameter()],
        responses: {
          "200": {
            description: "The balances.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/VaultBalances" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/vault/{address}/events")]: {
      get: {
        tags: ["vault"],
        summary: "A subscriber's vault history",
        description: "Deposits, withdrawals and debits, newest first.",
        operationId: `listVaultEvents${operationSuffix(root)}`,
        parameters: [addressParameter(), limitParameter()],
        responses: {
          "200": {
            description: "The vault events.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/VaultEvents" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/tokens")]: {
      get: {
        tags: ["tokens"],
        summary: "The tokens plans are priced in",
        description:
          "Every distinct token a plan is priced in, ordered by id, with its symbol, name and decimals. When a token contract cannot be read its three metadata fields are null and the rest of the list is unaffected.",
        operationId: `listTokens${operationSuffix(root)}`,
        parameters: [
          {
            name: "cursor",
            in: "query",
            required: false,
            description: "Opaque cursor from the previous page's `nextCursor`.",
            schema: { type: "string" },
          },
          limitParameter(),
        ],
        responses: {
          "200": {
            description: "A page of tokens.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/TokenPage" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/tokens/{id}")]: {
      get: {
        tags: ["tokens"],
        summary: "A token's metadata",
        description:
          "The symbol, name and decimals of a token contract, so an amount can be displayed with the right scale.",
        operationId: `getToken${operationSuffix(root)}`,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            description: "The token's contract id, or `native` for the network's own asset.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "The token's metadata.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/TokenMetadata" } },
            },
          },
          "400": errorResponse('The id is not a token contract id (error.code = "invalid_token_id").'),
          "502": errorResponse(
            'The token contract could not be read (error.code = "token_metadata_unavailable").',
          ),
        },
      },
    },
    [p("/protocol")]: {
      get: {
        tags: ["protocol"],
        summary: "The protocol fee",
        description: "The current fee in basis points and the history of fee changes.",
        operationId: `getProtocol${operationSuffix(root)}`,
        responses: {
          "200": {
            description: "The protocol fee and its history.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Protocol" } },
            },
          },
        },
      },
    },
    [p("/protocol/fees")]: {
      get: {
        tags: ["protocol"],
        summary: "Protocol fee revenue over time",
        description:
          "The fees the protocol collected, summed per calendar bucket of the close time of the ledger each charge was emitted in. The report covers the most recent `limit` buckets (366 by default, at most 1000), ending with the bucket of the newest charge.",
        operationId: `getProtocolFees${operationSuffix(root)}`,
        parameters: [
          bucketParameter(),
          {
            name: "limit",
            in: "query",
            required: false,
            description: "How many of the most recent buckets to report. Capped at 1000; a larger value is not an error.",
            schema: { type: "integer", minimum: 1, maximum: 1000, default: 366 },
          },
        ],
        responses: {
          "200": {
            description: "The fee report.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ProtocolFees" } },
            },
          },
          "400": invalidRequest(),
        },
      },
    },
    [p("/stats")]: {
      get: {
        tags: ["stats"],
        summary: "Protocol-wide totals",
        description:
          "Counts of plans, mandates and charges, the gross volume over the last 24 hours and all time, the fees collected and the last indexed ledger, plus `total_active_mandates`, `total_volume_usd_30d`, `total_merchants` and `indexed_through_ledger`. Public. The answer is cached for one minute, so it can trail the projection by up to that long.",
        operationId: `getStats${operationSuffix(root)}`,
        responses: {
          "200": {
            description: "The protocol totals.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Stats" } },
            },
          },
        },
      },
    },
    [p("/stream")]: {
      get: {
        tags: ["stream"],
        summary: "Live subscription events",
        description:
          "A Server-Sent Events stream of `charged`, `subscribed`, `cancelled` and `mandate_ended` events, with a heartbeat every 25 seconds.",
        operationId: `streamEvents${operationSuffix(root)}`,
        parameters: [merchantParameter(), subscriberParameter()],
        responses: {
          "200": {
            description: "The event stream, in `text/event-stream` format.",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
          "400": invalidRequest(),
          "503": transient503(
            'The concurrent stream cap was reached (error.code = "stream_limit").',
          ),
        },
      },
    },
    [p("/keeper")]: {
      get: {
        tags: ["keeper"],
        summary: "The keeper's recent passes",
        description:
          "The last 20 keeper passes, their failures and the mandates backing off. Only present when the keeper is enabled (KEEPER_ENABLED=true).",
        operationId: `getKeeperHistory${operationSuffix(root)}`,
        responses: {
          "200": {
            description: "The pass history.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/KeeperHistory" } },
            },
          },
          "404": errorResponse("The keeper is not enabled, so this route does not exist."),
        },
      },
    },
    [p("/merchants/{address}/keys")]: {
      post: {
        tags: ["merchants"],
        summary: "Create a merchant API key",
        description:
          "Issues a new scoped API key for the merchant. The raw key is returned this once and cannot be recovered; store it immediately. Requires a valid SEP-10 JWT whose subject matches the `:address` path parameter.",
        operationId: `createMerchantApiKey${operationSuffix(root)}`,
        parameters: [merchantAccountParameter()],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  name: {
                    type: "string",
                    maxLength: 100,
                    description: "A human-readable label for this key, e.g. 'CI deploy'.",
                  },
                  scopes: {
                    type: "array",
                    items: { type: "string", enum: ["read"] },
                    description: "The operations the key permits. Defaults to [\"read\"].",
                  },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "The new key. The `key` field holds the raw secret — this is the only time it is returned.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ApiKeyCreate" } },
            },
          },
          "400": invalidRequest(),
          "401": unauthorizedProof(),
          "403": errorResponse('The token subject does not match the requested merchant address (error.code = "forbidden").'),
        },
      },
      get: {
        tags: ["merchants"],
        summary: "List a merchant's API keys",
        description:
          "All active (non-revoked) API keys for the merchant. Requires a valid SEP-10 JWT or an active API key with `read` scope for the merchant's address.",
        operationId: `listMerchantApiKeys${operationSuffix(root)}`,
        parameters: [merchantAccountParameter()],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The active keys.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ApiKeyList" } },
            },
          },
          "401": unauthorizedProof(),
          "403": errorResponse('The credential does not match the requested merchant address (error.code = "forbidden").'),
        },
      },
    },
    [p("/merchants/{address}/keys/{id}")]: {
      delete: {
        tags: ["merchants"],
        summary: "Revoke a merchant API key",
        description:
          "Marks the key as revoked. It can no longer authenticate requests. Requires a valid SEP-10 JWT for the merchant's address.",
        operationId: `revokeMerchantApiKey${operationSuffix(root)}`,
        parameters: [
          merchantAccountParameter(),
          { name: "id", in: "path", required: true, description: "The key id.", schema: { type: "integer", minimum: 1 } },
        ],
        security: [{ bearerAuth: [] }],
        responses: {
          "204": { description: "The key was revoked." },
          "401": unauthorizedProof(),
          "403": errorResponse('The token subject does not match the requested merchant address (error.code = "forbidden").'),
          "404": notFound("not_found", "API key"),
        },
      },
    },
  };
}

/**
 * A suffix that keeps the operation ids unique across the networks and API
 * versions.
 *
 * OpenAPI operation ids must be unique across the v1, v2, alias and network
 * copies of each route. The unversioned paths keep their original ids.
 */
function operationSuffix(root: string): string {
  const rest = root.split("/").filter(Boolean);
  if (rest[0] === "api") rest.shift();
  const version = rest[0]?.match(/^v(\d+)$/)?.[1];
  if (version) rest.shift();
  const name = rest[0] ?? "";
  const base = name === "" ? "" : `${name[0]!.toUpperCase()}${name.slice(1)}`;
  return version ? `${base}V${version}` : base;
}

/** The paths that do not belong to the read API. */
function servicePaths(): Record<string, PathItemObject> {
  const serverInfoPath = (operationId: string): PathItemObject => ({
    get: {
      tags: ["service"],
      summary: "Server and network information",
      description:
        "Returns this release's semantic version, the default Stellar network, deployed contract addresses and current indexer lag. The lag is null until the indexer reports the latest ledger.",
      operationId,
      responses: {
        "200": {
          description: "Server information.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  version: { type: "string", description: "Semantic version of this backend release." },
                  network: { type: "string", enum: ["mainnet", "testnet", "futurenet"] },
                  contracts: {
                    type: "object",
                    properties: {
                      planRegistry: { type: "string" },
                      vault: { type: "string" },
                      subscription: { type: "string" },
                    },
                    required: ["planRegistry", "vault", "subscription"],
                  },
                  indexer_lag_ledgers: {
                    type: ["integer", "null"],
                    description: "Ledgers between the latest network ledger and the indexed cursor; null until available.",
                  },
                },
                required: ["version", "network", "contracts", "indexer_lag_ledgers"],
              },
            },
          },
        },
      },
    },
  });

  return {
    "/v1/info": serverInfoPath("getServerInfo"),
    [`${API_V1}/info`]: serverInfoPath("getServerInfoV1"),
    [`${API_ALIAS}/info`]: serverInfoPath("getServerInfoAlias"),
    "/version": {
      get: {
        tags: ["service"],
        summary: "Version and build information",
        description:
          "The package version, the git commit the deployment was built from (when the host provides it), the Node.js version, when the process started, and the network and contracts it serves. Contains no secrets.",
        operationId: "getVersion",
        responses: {
          "200": {
            description: "Version information.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    version: { type: "string" },
                    commit: { type: "string" },
                    nodeVersion: { type: "string" },
                    startedAt: { type: "string", format: "date-time" },
                    network: { type: "string" },
                    contracts: {
                      type: "object",
                      properties: {
                        planRegistry: { type: "string" },
                        vault: { type: "string" },
                        subscription: { type: "string" },
                      },
                      required: ["planRegistry", "vault", "subscription"],
                    },
                  },
                  required: ["version", "commit", "nodeVersion", "startedAt", "network", "contracts"],
                },
              },
            },
          },
        },
      },
    },
    "/healthz": {
      get: {
        tags: ["service"],
        summary: "Liveness",
        description: "Always answers 200 while the process is running. Checks nothing else.",
        operationId: "getHealthz",
        responses: {
          "200": {
            description: "The process is up.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { status: { type: "string", enum: ["ok"] } },
                  required: ["status"],
                },
              },
            },
          },
        },
      },
    },
    "/readyz": {
      get: {
        tags: ["service"],
        summary: "Readiness: database and RPC reachable",
        description:
          "Answers 200 when the database and the Stellar RPC both answer, and 503 otherwise. Each dependency is reported in `checks`.",
        operationId: "getReadyz",
        responses: {
          "200": {
            description: "The database and RPC are reachable.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ready"] },
                    checks: {
                      type: "object",
                      properties: { db: { type: "boolean" }, rpc: { type: "boolean" } },
                      required: ["db", "rpc"],
                    },
                  },
                  required: ["status", "checks"],
                },
              },
            },
          },
          "503": {
            description: "The database or RPC is not reachable.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["not_ready"] },
                    checks: {
                      type: "object",
                      properties: { db: { type: "boolean" }, rpc: { type: "boolean" } },
                      required: ["db", "rpc"],
                    },
                  },
                  required: ["status", "checks"],
                },
              },
            },
          },
        },
      },
    },
    "/health": {
      get: {
        tags: ["service"],
        summary: "Liveness and the projection's state",
        description:
          "Always answers 200, so a slow backfill does not get the service restarted. The body says whether the projection trails the network, how far behind it is and how fresh it is.",
        operationId: "getHealth",
        responses: {
          "200": {
            description: "The service's state.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Health" } },
            },
          },
        },
      },
    },
    "/sync": {
      get: {
        tags: ["service"],
        summary: "Sync badge",
        description:
          "Returns the last ledger the indexer has committed (`indexer_ledger`), the latest ledger the network has closed (`chain_ledger`), their difference (`lag`), and whether the indexer is within the acceptable threshold of 120 ledgers (`in_sync`). Always 200; `chain_ledger` and `lag` are null when no indexer is attached.",
        operationId: "getSync",
        responses: {
          "200": {
            description: "The indexer's sync state.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    indexer_ledger: { type: "integer", description: "Last ledger the indexer has committed." },
                    chain_ledger: { type: ["integer", "null"], description: "Latest ledger the network has closed; null when unavailable." },
                    lag: { type: ["integer", "null"], description: "chain_ledger − indexer_ledger; null when chain_ledger is null." },
                    in_sync: { type: "boolean", description: "True when lag is known and within 120 ledgers." },
                    events_ledger: { type: "integer", description: "Last ledger the raw event stream reaches." },
                    events_lag: { type: "integer", description: "Ledgers the projection trails the raw event stream by." },
                  },
                  required: ["indexer_ledger", "chain_ledger", "lag", "in_sync", "events_ledger", "events_lag"],
                },
              },
            },
          },
        },
      },
    },
    "/ready": {
      get: {
        tags: ["service"],
        summary: "Readiness",
        description:
          "Answers 200 once the projection trails the network by no more than 120 ledgers, and 503 (`starting` or `catching_up`) until then.",
        operationId: "getReady",
        responses: {
          "200": {
            description: "The service is ready.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ready"] },
                    lag: { type: ["integer", "null"], description: "Ledgers the projection trails the network by." },
                  },
                  required: ["status", "lag"],
                },
              },
            },
          },
          "503": {
            description: "The projection is not current yet.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["starting", "catching_up"] },
                    lag: { type: ["integer", "null"] },
                  },
                  required: ["status", "lag"],
                },
              },
            },
          },
        },
      },
    },
    "/metrics": {
      get: {
        tags: ["service"],
        summary: "Prometheus metrics",
        description:
          "The service's counters and gauges in the Prometheus text format. Only present when METRICS_ENABLED=true. `payflow_indexer_lag` is how many ledgers the indexer is behind the chain head, per network; it is absent until the head is known, and `payflow_indexer_latest_ledger_timestamp_seconds` says when the head was last read.",
        operationId: "getMetrics",
        responses: {
          "200": {
            description: "The metrics, in the Prometheus text exposition format.",
            content: { "text/plain": { schema: { type: "string" } } },
          },
          "404": errorResponse("Metrics are not enabled, so this route does not exist."),
        },
      },
    },
    "/api/openapi.json": {
      get: {
        tags: ["service"],
        summary: "This document",
        description: "The OpenAPI 3.1 description of the REST API.",
        operationId: "getOpenApi",
        responses: {
          "200": {
            description: "The OpenAPI document.",
            content: {
              "application/json": {
                schema: { type: "object", description: "An OpenAPI 3.1 document." },
              },
            },
          },
        },
      },
    },
    "/api/docs": {
      get: {
        tags: ["service"],
        summary: "Human-readable API documentation",
        description:
          "A self-contained HTML page rendering this document with ReDoc. Its scripts are served by this process, so the page works without network access; the only CSP addition ReDoc needs is `worker-src 'self' blob:` for its search worker.",
        operationId: "getDocs",
        responses: {
          "200": {
            description: "The documentation page.",
            content: { "text/html": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/api/docs/redoc.standalone.js": {
      get: {
        tags: ["service"],
        summary: "The self-hosted ReDoc bundle",
        description:
          "ReDoc's standalone browser bundle, served from this process so `/api/docs` never reaches a third-party CDN.",
        operationId: "getDocsRedocBundle",
        responses: {
          "200": {
            description: "The ReDoc JavaScript bundle.",
            content: { "text/javascript": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/api/docs/docs.js": {
      get: {
        tags: ["service"],
        summary: "The documentation bootstrap",
        description: "Points ReDoc at `/api/openapi.json`.",
        operationId: "getDocsScript",
        responses: {
          "200": {
            description: "The bootstrap JavaScript.",
            content: { "text/javascript": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/admin/reindex": {
      post: {
        tags: ["admin"],
        summary: "Run one indexer pass now",
        description:
          "Runs an indexer pass immediately. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postReindex",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The pass ran.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    result: { type: ["object", "null"] },
                  },
                  required: ["status", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("This process has no indexer to run."),
          "500": errorResponse("The pass threw; the message is kept for the operator."),
        },
      },
    },
    "/admin/keeper/run": {
      post: {
        tags: ["admin"],
        summary: "Run one keeper pass now",
        description:
          "Runs a settlement pass immediately. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postKeeperRun",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The pass ran.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    result: { type: ["object", "null"] },
                  },
                  required: ["status", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("The keeper is not enabled."),
          "500": errorResponse("The pass threw; the message is kept for the operator."),
        },
      },
    },
    "/admin/keeper/backoff": {
      get: {
        tags: ["admin"],
        summary: "Mandates backing off",
        description:
          "The mandates whose last charge failed, with when they are tried again. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "getKeeperBackoff",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The backing-off mandates.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    backoff: { type: "array", items: { type: "object" } },
                  },
                  required: ["status", "backoff"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("The keeper is not enabled."),
        },
      },
    },
    "/admin/keeper/dry-run": {
      get: {
        tags: ["admin"],
        summary: "List what the keeper would charge, without charging it",
        description:
          "Builds and simulates every due charge read-only and returns the intended charges as a list. Nothing is signed, submitted or recorded: no claim, no charge attempt, no backoff. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "getKeeperDryRun",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The dry-run report.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    dry_run: {
                      type: ["object", "null"],
                      properties: {
                        now: { type: "integer", description: "Unix seconds the report was built for." },
                        chargeable: { type: "integer", description: "How many the pass would attempt to charge." },
                        skipped: { type: "integer", description: "How many it would skip before submitting." },
                        due: {
                          type: "array",
                          items: {
                            type: "object",
                            properties: {
                              mandateId: { type: "integer" },
                              subscriber: { type: "string" },
                              merchant: { type: "string" },
                              planId: { type: "integer" },
                              amount: amount(),
                              nextCharge: { type: "integer", description: "Unix seconds." },
                              balance: {
                                ...amount(),
                                type: ["string", "null"],
                                description:
                                  "Vault balance read, in the token's smallest unit; null when unreadable.",
                              },
                              shortfall: {
                                ...amount(),
                                type: ["string", "null"],
                                description: "What the balance is missing, if short.",
                              },
                              outcome: {
                                type: "string",
                                enum: ["ready", "insufficient_balance", "would_fail", "unverified"],
                              },
                              error: { type: "string", description: "The simulation's refusal, when there is one." },
                            },
                            required: ["mandateId", "subscriber", "merchant", "planId", "amount", "nextCharge", "balance", "shortfall", "outcome"],
                          },
                        },
                      },
                      required: ["now", "due", "chargeable", "skipped"],
                    },
                  },
                  required: ["status", "dry_run"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "403": errorResponse("The token is scoped to another operation."),
          "503": transient503("The keeper is not enabled."),
          "500": errorResponse("The simulation failed unexpectedly; the message is kept for the operator."),
        },
      },
    },
    "/admin/indexer/pause": {
      post: {
        tags: ["admin"],
        summary: "Hold the indexer back",
        description:
          "Makes each scheduled pass a no-op: no RPC reads, no writes, the cursor preserved. The API keeps serving. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postIndexerPause",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The indexer is paused.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    paused: { type: "boolean", enum: [true] },
                    result: { type: ["object", "null"] },
                  },
                  required: ["status", "paused", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("This process has no indexer to pause."),
        },
      },
    },
    "/admin/indexer/resume": {
      post: {
        tags: ["admin"],
        summary: "Let indexer passes run again",
        description:
          "Resumes the indexer after a pause; it continues from the cursor it kept. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postIndexerResume",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The indexer is running again.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    paused: { type: "boolean", enum: [false] },
                    result: { type: ["object", "null"] },
                  },
                  required: ["status", "paused", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("This process has no indexer to resume."),
        },
      },
    },
    "/admin/db/vacuum": {
      post: {
        tags: ["admin"],
        summary: "VACUUM and ANALYZE the database",
        description:
          "Runs `VACUUM` followed by `PRAGMA optimize` (the SQLite equivalent of ANALYZE) against the database. `VACUUM` rewrites the file, reclaims free pages left by `DELETE` operations and rebuilds indexes; `PRAGMA optimize` refreshes the query-planner statistics for tables whose row counts have changed. The two operations run outside any transaction and can take seconds on a large database; the endpoint answers only after both finish. Only supported on the SQLite backend; a PostgreSQL instance answers 503. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postDbVacuum",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The maintenance ran.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    result: {
                      type: "object",
                      properties: {
                        vacuumed: { type: "boolean", enum: [true] },
                        optimized: { type: "boolean", enum: [true] },
                      },
                      required: ["vacuumed", "optimized"],
                    },
                  },
                  required: ["status", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("Database maintenance is not available on this instance (e.g. PostgreSQL backend)."),
          "500": errorResponse("The maintenance operation threw; the message is kept for the operator."),
        },
      },
    },
    "/admin/data/prune": {
      post: {
        tags: ["admin"],
        summary: "Prune old raw events and charge attempts",
        description:
          "Deletes raw contract events older than the configured retention window (`RAW_EVENT_RETENTION_DAYS`, falling back to `DATA_RETENTION_DAYS`, default 30 days) and charge-attempt logs older than `CHARGE_ATTEMPT_RETENTION_DAYS` (default 90 days). Pass `?days=N` to override the raw-event window for this call only; `days=0` keeps everything. Events not yet consumed by the projection are always kept, regardless of age. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "postDataPrune",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "days",
            in: "query",
            required: false,
            description: "Override the raw-event retention window for this call only, in days. 0 keeps everything.",
            schema: { type: "integer", minimum: 0 },
          },
        ],
        responses: {
          "200": {
            description: "The prune ran; the body reports how many rows were deleted.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    result: {
                      type: "object",
                      properties: {
                        deleted: {
                          type: "object",
                          properties: {
                            events: { type: "integer", description: "Raw contract events deleted." },
                            chargeAttempts: { type: "integer", description: "Charge-attempt log rows deleted." },
                          },
                          required: ["events", "chargeAttempts"],
                        },
                      },
                      required: ["deleted"],
                    },
                  },
                  required: ["status", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("The prune operation is not available on this instance."),
          "500": errorResponse("The prune threw; the message is kept for the operator."),
        },
      },
    },
    "/admin/data/retention": {
      get: {
        tags: ["admin"],
        summary: "Current raw-event retention policy",
        description:
          "Returns the configured retention windows (`rawEventRetentionDays`, `chargeAttemptRetentionDays`), when the last automatic prune ran, and the current count of raw events in the `events` table. Zero means indefinite retention. Needs a bearer token, and is only present when ADMIN_TOKEN is set.",
        operationId: "getDataRetention",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "The retention policy.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    result: {
                      type: "object",
                      properties: {
                        rawEventRetentionDays: {
                          type: "integer",
                          description: "Days raw contract events are kept. 0 means indefinite.",
                        },
                        chargeAttemptRetentionDays: {
                          type: "integer",
                          description: "Days keeper charge-attempt rows are kept. 0 means indefinite.",
                        },
                        lastPrunedAt: {
                          type: ["integer", "null"],
                          description: "Unix seconds when the last automatic prune completed; null until the first prune.",
                        },
                        rawEventCount: {
                          type: "integer",
                          description: "Current number of raw events in the events table.",
                        },
                      },
                      required: ["rawEventRetentionDays", "chargeAttemptRetentionDays", "lastPrunedAt", "rawEventCount"],
                    },
                  },
                  required: ["status", "result"],
                },
              },
            },
          },
          "401": errorResponse('The bearer token is missing or wrong (error.code = "unauthorized").'),
          "503": transient503("The retention policy is not available on this instance."),
        },
      },
    },
  };
}

/** The schemas the operations refer to. */
function componentSchemas(): Record<string, SchemaObject> {
  return {
    AmountString: amountSchema(),
    NotificationEvent: {
      type: "string",
      enum: ["charged", "charge.failing", "charge.recovered", "monthly_report"],
      description: "An event type that can trigger a merchant webhook delivery.",
    },
    MerchantNotificationPreferences: {
      type: "object",
      description:
        "The event types that trigger a merchant's webhook deliveries. When no preference has been saved, every supported event is enabled.",
      properties: {
        merchant: { type: "string", description: "The merchant's Stellar account address." },
        events: {
          type: "array",
          items: { $ref: "#/components/schemas/NotificationEvent" },
          description: "Unique event names enabled for delivery; an empty list disables all.",
        },
        updatedAt: {
          type: ["integer", "null"],
          description: "Unix seconds when saved; null when the default applies.",
        },
      },
      required: ["merchant", "events", "updatedAt"],
    },
    MerchantMonthlyReportResponse: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "already_queued", "disabled", "no_webhook"],
        },
        month: { type: "string", pattern: "^\\d{4}-\\d{2}$" },
        mrr: { $ref: "#/components/schemas/AmountString" },
        newSubscribers: { type: "integer" },
        churn: {
          type: "object",
          properties: {
            cancelled: { type: "integer" },
            ended: { type: "integer" },
            completed: { type: "integer" },
            total: { type: "integer" },
          },
          required: ["cancelled", "ended", "completed", "total"],
        },
        topPlan: {
          type: ["object", "null"],
          properties: {
            id: { type: "integer" },
            name: { type: "string" },
            activeSubscribers: { type: "integer" },
          },
          required: ["id", "name", "activeSubscribers"],
        },
      },
      required: ["status", "month", "mrr", "newSubscribers", "churn", "topPlan"],
    },
    ApiKey: {
      type: "object",
      description: "A per-merchant API key (the raw secret is never returned after creation).",
      properties: {
        id: { type: "integer" },
        merchant: { type: "string", description: "The merchant's Stellar account address." },
        keyPrefix: { type: "string", description: "First 12 characters of the key — enough to identify it, not enough to authenticate." },
        name: { type: "string", description: "Human-readable label." },
        scopes: { type: "array",         items: { type: "string", enum: ["read", "mandates:write"] }, description: "Operations this key permits." },
        createdAt: { type: "integer", description: "Unix seconds." },
        lastUsedAt: { type: ["integer", "null"], description: "Unix seconds of the last authenticated request; null if never used." },
      },
      required: ["id", "merchant", "keyPrefix", "name", "scopes", "createdAt", "lastUsedAt"],
    },
    ApiKeyCreate: {
      allOf: [
        { $ref: "#/components/schemas/ApiKey" },
        {
          type: "object",
          properties: {
            key: { type: "string", description: "The full raw API key. Store it now — it cannot be recovered later." },
          },
          required: ["key"],
        },
      ],
    },
    ApiKeyList: {
      type: "object",
      properties: {
        merchant: { type: "string" },
        keys: { type: "array", items: { $ref: "#/components/schemas/ApiKey" } },
      },
      required: ["merchant", "keys"],
    },
    Error: {
      type: "object",
      description:
        "The structured error envelope every non-2xx response uses. `code` is stable per condition and safe to branch on; `message` is safe to display.",
      properties: {
        error: {
          type: "object",
          properties: {
            code: { type: "string", description: "A stable, machine-readable condition." },
            message: { type: "string", description: "Human-readable copy; never carries an internal detail." },
            requestId: {
              type: ["string", "null"],
              description: "The request's id, the same one the X-Request-Id header carries.",
            },
            details: {
              type: "array",
              description: "Present for invalid_request only: one entry per wrong parameter.",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  message: { type: "string" },
                },
                required: ["path", "message"],
              },
            },
          },
          required: ["code", "message", "requestId"],
        },
      },
      required: ["error"],
    },
    TokenFields: {
      type: "object",
      description:
        "The token's symbol and decimals, joined onto a row's amounts. Both are null when the token contract could not be read; the amount stays a string in its own smallest unit either way.",
      properties: {
        tokenSymbol: { type: ["string", "null"] },
        decimals: { type: ["integer", "null"] },
      },
    },
    Plan: {
      allOf: [
        { $ref: "#/components/schemas/TokenFields" },
        {
          type: "object",
          properties: {
            id: { type: "integer" },
            merchant: { type: "string", description: ADDRESS_DESCRIPTION },
            name: { type: "string" },
            token: { type: "string", description: "The token's contract id." },
            amount: amount(),
            period: { type: "integer", description: "The billing period in seconds." },
            active: { type: "integer", description: "1 when the plan is published, 0 when it is not." },
            activeSubscribers: {
              type: "integer",
              description: "Distinct subscribers with at least one active mandate on this plan.",
            },
            committedMrr: {
              ...amount(),
              description:
                "Committed monthly recurring revenue: active mandates on this plan normalised to a 30-day month (amount x 2592000 / period, summed).",
            },
            open: { type: "boolean", description: "True while the plan accepts new subscribers (`active` is 1); false once it is closed." },
            ledger: { type: "integer" },
            merchantName: {
              type: ["string", "null"],
              description:
                "The merchant's self-declared display name (see `/merchants/{address}/profile`); not verified. Null when the merchant has not set a profile.",
            },
            charge_success_rate_30d: {
              type: ["number", "null"],
              minimum: 0,
              maximum: 1,
              description:
                "settled / (settled + failed) over the keeper's charge attempts on this plan's mandates in the last 30 days, as a fraction between 0 and 1. Attempts skipped because the vault could not cover the charge count as neither. Null when the window has no settled or failed attempt.",
            },
          },
          required: ["id", "merchant", "name", "token", "amount", "period", "active", "activeSubscribers", "committedMrr", "ledger"],
        },
      ],
    },
    DeadLetter: {
      type: "object",
      description: "One event whose projection failed, kept for inspection.",
      properties: {
        eventId: { type: "string", description: "Stable identity of the raw event." },
        contract: { type: "string", description: "Contract that emitted the event." },
        ledger: { type: "integer" },
        txHash: { type: "string" },
        index: { type: "string" },
        name: { type: ["string", "null"], description: "Decoded event name when it decoded; null otherwise." },
        topics: { type: "array", items: { type: "string" }, description: "Base64-encoded Soroban XDR topics." },
        data: { type: "string", description: "Base64-encoded Soroban XDR data value." },
        closeTime: { type: ["integer", "null"] },
        error: { type: "string", description: "The projection error message." },
        failedAt: { type: "integer", description: "Unix seconds when the failure was recorded." },
        attempts: { type: "integer", description: "How many times the event has been dead-lettered." },
      },
      required: [
        "eventId",
        "contract",
        "ledger",
        "txHash",
        "index",
        "name",
        "topics",
        "data",
        "closeTime",
        "error",
        "failedAt",
        "attempts",
      ],
    },
    DeadLetterPage: {
      type: "object",
      properties: {
        deadLetters: { type: "array", items: { $ref: "#/components/schemas/DeadLetter" } },
        nextCursor: { type: ["string", "null"], description: "Opaque cursor for the next page; null on the final page." },
      },
      required: ["deadLetters", "nextCursor"],
    },
    MerchantProfile: {
      type: "object",
      description:
        "A merchant's self-declared profile. The plan registry stores it without verifying the name or the URL, so it is a claim the merchant makes about itself.",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        name: { type: "string", description: "Self-declared display name, at most 64 bytes." },
        url: {
          type: "string",
          description: "Self-declared website or terms URL, at most 256 bytes. Not validated; render it as untrusted input.",
        },
        ledger: { type: "integer", description: "The ledger of the profile update this reflects." },
      },
      required: ["merchant", "name", "url", "ledger"],
    },
    Mandate: {
      allOf: [
        { $ref: "#/components/schemas/TokenFields" },
        {
          type: "object",
          properties: {
            id: { type: "integer" },
            subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
            merchant: { type: "string", description: ADDRESS_DESCRIPTION },
            plan_id: { type: "integer" },
            amount: amount(),
            period: { type: "integer" },
            next_charge: { type: "integer", description: "When the mandate falls due, in unix seconds." },
            next_due_at: {
              type: ["string", "null"],
              format: "date-time",
              description:
                "When the next charge falls due, as an RFC 3339 UTC timestamp in every API version. In the past when the charge is overdue. Null when no further charge is due: the mandate is not `Active`, or it has used up `max_charges`.",
            },
            last_charge: { type: "integer" },
            charges_made: { type: "integer" },
            max_charges: { type: "integer", description: "0 means the mandate never expires." },
            fee_bps: { type: "integer", description: "The protocol fee in basis points." },
            status: { type: "string", enum: ["Active", "Paused", "Cancelled", "Completed"] },
            ended_by: { type: ["string", "null"], description: "`subscriber` or `merchant`, or null." },
            ledger: { type: "integer" },
          },
          required: [
            "id",
            "subscriber",
            "merchant",
            "plan_id",
            "amount",
            "period",
            "next_charge",
            "next_due_at",
            "last_charge",
            "charges_made",
            "max_charges",
            "fee_bps",
            "status",
            "ended_by",
            "ledger",
          ],
        },
      ],
    },
    BatchPlanRequest: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          description: "Up to 50 plan ids, each a positive integer string (or integer).",
          maxItems: 50,
          items: {
            oneOf: [
              { type: "string", pattern: "^[0-9]+$" },
              { type: "integer", minimum: 1 },
            ],
          },
        },
      },
      required: ["ids"],
    },
    BatchPlanError: {
      type: "object",
      properties: {
        code: { type: "string", example: "plan_not_found" },
        message: { type: "string" },
      },
      required: ["code", "message"],
    },
    BatchPlansResponse: {
      type: "object",
      properties: {
        plans: {
          type: "object",
          description: "Found plans, keyed by their decimal id.",
          additionalProperties: { $ref: "#/components/schemas/Plan" },
        },
        errors: {
          type: "object",
          description: "Ids that do not exist, keyed by their decimal id.",
          additionalProperties: { $ref: "#/components/schemas/BatchPlanError" },
        },
      },
      required: ["plans", "errors"],
    },
    BatchMandateRequest: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          description: "Up to 50 mandate ids, each a positive integer string (or integer).",
          maxItems: 50,
          items: {
            oneOf: [
              { type: "string", pattern: "^[0-9]+$" },
              { type: "integer", minimum: 1 },
            ],
          },
        },
      },
      required: ["ids"],
    },
    BatchMandateError: {
      type: "object",
      properties: {
        code: { type: "string", example: "mandate_not_found" },
        message: { type: "string" },
      },
      required: ["code", "message"],
    },
    BatchMandatesResponse: {
      type: "object",
      properties: {
        mandates: {
          type: "object",
          description: "Found mandates, keyed by their decimal id.",
          additionalProperties: { $ref: "#/components/schemas/Mandate" },
        },
        errors: {
          type: "object",
          description: "Ids that do not exist, keyed by their decimal id.",
          additionalProperties: { $ref: "#/components/schemas/BatchMandateError" },
        },
      },
      required: ["mandates", "errors"],
    },
    Charge: {
      type: "object",
      properties: {
        tx_hash: { type: "string" },
        mandate_id: { type: "integer" },
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        amount: amount(),
        fee: amount(),
        charges_made: { type: "integer" },
        next_charge: { type: "integer" },
        ledger: { type: "integer" },
        created_at: {
          type: "integer",
          description: "When the charge happened, in unix milliseconds: the close time of its ledger.",
        },
      },
      required: [
        "tx_hash",
        "mandate_id",
        "subscriber",
        "merchant",
        "amount",
        "fee",
        "charges_made",
        "next_charge",
        "ledger",
        "created_at",
      ],
    },
    ChargeHistoryItem: {
      allOf: [
        { $ref: "#/components/schemas/Charge" },
        {
          type: "object",
          properties: {
            gross_amount: { ...amount(), description: "What the subscriber paid: amount + fee." },
            net_amount: { ...amount(), description: "What the merchant kept: the charge amount." },
          },
          required: ["gross_amount", "net_amount"],
        },
      ],
    },
    DueMandate: {
      type: "object",
      properties: {
        id: { type: "integer" },
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        next_charge: { type: "integer" },
        amount: amount(),
        funded: {
          type: "boolean",
          description:
            "Whether the last known vault balance covers this charge. A subscriber the projection has never seen holds nothing, so its mandates are reported as not funded until a deposit is indexed.",
        },
      },
      required: ["id", "subscriber", "merchant", "next_charge", "amount", "funded"],
    },
    UnpaidMandate: {
      type: "object",
      properties: {
        id: { type: "integer" },
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        next_charge: { type: "integer", description: "When the charge fell due, in unix seconds." },
        amount: amount(),
        balance: amount(),
        shortfall: amount(),
        overdue_seconds: { type: "integer", description: "How long the charge has been due: `now` − `next_charge`." },
      },
      required: ["id", "subscriber", "next_charge", "amount", "balance", "shortfall", "overdue_seconds"],
    },
    MerchantUnpaid: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        now: { type: "integer", description: "The instant the report was built, in unix seconds." },
        unpaid: { type: "array", items: { $ref: "#/components/schemas/UnpaidMandate" } },
      },
      required: ["merchant", "now", "unpaid"],
    },
    PlanStats: {
      type: "object",
      properties: {
        planId: { type: "integer" },
        activeMandates: { type: "integer" },
        totalMandates: { type: "integer" },
        cancellations: { type: "integer" },
        totalCollected: amount(),
        committedMrr: {
          ...amount(),
          description:
            "Committed monthly recurring revenue of this plan's active mandates, normalised to a 30-day month.",
        },
        totalCharges: { type: "integer" },
        averageChargesPerMandate: { type: "number" },
        averageLtv: {
          ...amount(),
          description:
            "Mean lifetime value per subscriber, net of the protocol fee: the sum of each subscriber's charge amounts on this plan, averaged over every subscriber with a mandate (one never charged counts as 0). Rounded down; \"0\" when the plan has no mandates.",
        },
        medianLtv: {
          ...amount(),
          description:
            "Median lifetime value per subscriber, net of the protocol fee, over the same subscribers; with an even count, the mean of the middle two rounded down.",
        },
      },
      required: [
        "planId",
        "activeMandates",
        "totalMandates",
        "cancellations",
        "totalCollected",
        "committedMrr",
        "totalCharges",
        "averageChargesPerMandate",
        "averageLtv",
        "medianLtv",
      ],
    },
    PlanFunnel: {
      type: "object",
      properties: {
        views: { type: "integer", minimum: 0 },
        subscribes: { type: "integer", minimum: 0 },
        conversion_rate: {
          type: "number",
          minimum: 0,
          description: "Subscriptions divided by views; 0 when views is 0.",
        },
      },
      required: ["views", "subscribes", "conversion_rate"],
    },
    ChargeAttempt: {
      type: "object",
      properties: {
        id: { type: "integer" },
        mandateId: { type: "integer" },
        attemptedAt: { type: "integer", description: "When the keeper made the attempt, in unix seconds." },
        result: {
          type: "string",
          enum: ["settled", "failed", "skipped"],
          description: "`skipped`: the vault could not cover the charge, so nothing was submitted.",
        },
        errorCode: {
          type: ["string", "null"],
          description:
            "Why the attempt did not settle: an RPC status (`TRY_AGAIN_LATER`, `FAILED`, `NOT_FOUND`), a transaction result code (`txBadSeq`), a Soroban host error (`Error(Contract, #3)`), `INSUFFICIENT_BALANCE`, `CHARGE_MANY_SKIPPED` or `SUBMIT_FAILED`. Null when it settled.",
        },
        txHash: { type: ["string", "null"] },
        shortfall: {
          ...amount(),
          description: "Only on a `skipped` attempt: what the vault was missing.",
        },
        failures: {
          type: "integer",
          description:
            "The mandate's failure streak after this attempt: consecutive failures that are the mandate's own (a vault shortfall, a contract refusal). Network, sequence-number and keeper-signer failures leave it unchanged. 0 once a charge settles.",
        },
        retryAt: {
          type: ["integer", "null"],
          description:
            "When the keeper tries again, in unix seconds; null after a settlement. Grows with `failures` up to the configured cap; one base delay away after a failure that left `failures` unchanged.",
        },
      },
      required: ["id", "mandateId", "attemptedAt", "result", "errorCode", "txHash", "failures", "retryAt"],
    },
    TokenRevenue: {
      type: "object",
      properties: {
        token: { type: "string" },
        totalCollected: amount(),
        mrr: amount(),
      },
      required: ["token", "totalCollected", "mrr"],
    },
    MerchantSummary: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        activeMandates: { type: "integer" },
        totalCollected: amount(),
        chargeCount: { type: "integer" },
        mrr: amount(),
        arr: amount(),
        tokens: { type: "array", items: { $ref: "#/components/schemas/TokenRevenue" } },
      },
      required: ["merchant", "activeMandates", "totalCollected", "chargeCount", "mrr", "arr", "tokens"],
    },
    MerchantAnalytics: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        avg_mandate_tenure_days: {
          type: "object",
          description: "Median and p90 duration from mandate start to departure, or to the current query time if still active.",
          properties: {
            median: { type: "number", minimum: 0, description: "Median tenure in 24-hour days; the middle two durations are averaged when even." },
            p90: { type: "number", minimum: 0, description: "Nearest-rank 90th percentile tenure in 24-hour days." },
          },
          required: ["median", "p90"],
        },
        ltv_p50: {
          ...amount(),
          description: "Median lifetime value per distinct subscriber, net of fees; the middle two are averaged and rounded down when even.",
        },
        ltv_p90: {
          ...amount(),
          description: "Nearest-rank 90th percentile lifetime value per distinct subscriber, net of fees.",
        },
        churn_rate_30d: {
          type: "number",
          minimum: 0,
          description: "Subscriber cancellations in the previous 30 days divided by the current active mandate count; zero when no mandates are active.",
        },
      },
      required: ["merchant", "avg_mandate_tenure_days", "ltv_p50", "ltv_p90", "churn_rate_30d"],
    },
    MerchantSubscriber: {
      type: "object",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        mandateCount: { type: "integer" },
        chargeCount: { type: "integer" },
        totalCollected: amount(),
        ltv: {
          ...amount(),
          description:
            "Lifetime value net of the protocol fee: what this subscriber has paid the merchant across their mandates.",
        },
      },
      required: ["subscriber", "mandateCount", "chargeCount", "totalCollected", "ltv"],
    },
    MerchantSubscribers: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        subscribers: {
          type: "array",
          items: { $ref: "#/components/schemas/MerchantSubscriber" },
        },
        nextCursor: {
          type: ["string", "null"],
          description: "Opaque cursor to fetch the next page; null when this is the final page.",
        },
      },
      required: ["merchant", "subscribers", "nextCursor"],
    },
    ChurnBucket: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's label, in UTC." },
        started: { type: "integer" },
        cancelled: { type: "integer" },
        ended: { type: "integer" },
        completed: { type: "integer" },
        net: { type: "integer", description: "Started minus the departures." },
      },
      required: ["bucket", "started", "cancelled", "ended", "completed", "net"],
    },
    /** The whole period's counts: a bucket's fields without its label. */
    ChurnTotals: {
      type: "object",
      properties: {
        started: { type: "integer" },
        cancelled: { type: "integer" },
        ended: { type: "integer" },
        completed: { type: "integer" },
        net: { type: "integer", description: "Started minus the departures." },
      },
      required: ["started", "cancelled", "ended", "completed", "net"],
    },
    MerchantChurn: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        bucket: { type: "string", enum: ["day", "week", "month"] },
        rate: {
          type: "object",
          description:
            "Subscriber cancellations in the trailing window divided by mandates active at its start; zero when no mandates were active.",
          properties: {
            days: { type: "integer", minimum: 1, maximum: 3_650 },
            cancelled: { type: "integer", description: "Subscriber cancellations in the trailing window." },
            active: { type: "integer", description: "Mandates active at the start of the trailing window." },
            value: { type: "number", minimum: 0, description: "Cancelled ÷ active." },
          },
          required: ["days", "cancelled", "active", "value"],
        },
        buckets: { type: "array", items: { $ref: "#/components/schemas/ChurnBucket" } },
        totals: { $ref: "#/components/schemas/ChurnTotals" },
      },
      required: ["merchant", "bucket", "rate", "buckets", "totals"],
    },
    Cohort: {
      type: "object",
      properties: {
        cohort: { type: "string", description: "The label of the bucket the mandates started in, in UTC." },
        size: { type: "integer", description: "Mandates that started in the bucket." },
        retention: {
          type: "array",
          description: "One entry per bucket that has begun since the cohort's, oldest first.",
          items: {
            type: "object",
            properties: {
              period: { type: "integer", minimum: 1, description: "Buckets after the cohort's own." },
              active: { type: "integer", description: "Mandates with no departure before that bucket began." },
              share: { type: "number", minimum: 0, maximum: 1, description: "`active` ÷ `size`." },
            },
            required: ["period", "active", "share"],
          },
        },
      },
      required: ["cohort", "size", "retention"],
    },
    DailyActiveSubscribers: {
      type: "object",
      properties: {
        date: { type: "string", format: "date", description: "The UTC day, `YYYY-MM-DD`." },
        active_subscribers: {
          type: "integer",
          minimum: 0,
          description: "Distinct subscribers with a mandate active for any part of the day.",
        },
      },
      required: ["date", "active_subscribers"],
    },
    MerchantCohorts: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        bucket: { type: "string", enum: ["day", "week", "month"] },
        cohorts: { type: "array", items: { $ref: "#/components/schemas/Cohort" } },
      },
      required: ["merchant", "bucket", "cohorts"],
    },
    RevenueBucket: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's label, in UTC." },
        gross: amount(),
        fee: amount(),
        net: amount(),
        charges: { type: "integer" },
      },
      required: ["bucket", "gross", "fee", "net", "charges"],
    },
    /** The whole period's money: a bucket's amounts without its label. */
    RevenueTotals: {
      type: "object",
      properties: {
        gross: amount(),
        fee: amount(),
        net: amount(),
        charges: { type: "integer" },
      },
      required: ["gross", "fee", "net", "charges"],
    },
    VolumePoint: {
      type: "object",
      description: "How much of one token a merchant billed in one bucket.",
      properties: {
        date: {
          type: "string",
          description:
            "The start of the bucket, in UTC: `2025-01-15` for a day, the Monday's date for a week, `2025-01-15T09:00:00Z` for an hour.",
        },
        token: { type: "string", description: "The token's contract id." },
        volume: amount(),
      },
      required: ["date", "token", "volume"],
    },
    MerchantRevenue: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        bucket: { type: "string", enum: ["day", "week", "month"] },
        from: { type: ["integer", "null"], description: "Start of the range, in unix seconds." },
        to: { type: ["integer", "null"], description: "End of the range (exclusive), in unix seconds." },
        buckets: { type: "array", items: { $ref: "#/components/schemas/RevenueBucket" } },
        totals: { $ref: "#/components/schemas/RevenueTotals" },
      },
      required: ["merchant", "bucket", "from", "to", "buckets", "totals"],
    },
    Forecast: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        days: { type: "integer" },
        from: { type: "integer" },
        to: { type: "integer" },
        forecast: amount(),
        mandateCount: { type: "integer" },
        assumptions: { type: "array", items: { type: "string" } },
      },
      required: ["merchant", "days", "from", "to", "forecast", "mandateCount", "assumptions"],
    },
    SubscriberSummary: {
      type: "object",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        mandates: { type: "array", items: { $ref: "#/components/schemas/Mandate" } },
        totalPaid: amount(),
      },
      required: ["subscriber", "mandates", "totalPaid"],
    },
    NextCharge: {
      allOf: [
        { $ref: "#/components/schemas/TokenFields" },
        {
          type: "object",
          properties: {
            mandateId: { type: "integer" },
            planId: { type: "integer" },
            merchant: { type: "string", description: ADDRESS_DESCRIPTION },
            token: { type: ["string", "null"], description: "The token's contract id; null when the plan is not indexed." },
            amount: { ...amount(), description: "The gross charge the subscriber pays." },
            dueAt: { type: "string", format: "date-time", description: "When the charge falls due, as an RFC 3339 UTC timestamp." },
            overdue: { type: "boolean", description: "True once `dueAt` has passed and the charge has not settled." },
            funded: {
              type: "boolean",
              description:
                "Whether the last known vault balance covers this charge on its own, as on `/due`. Charges sharing a token are not added up.",
            },
          },
          required: ["mandateId", "planId", "merchant", "token", "amount", "dueAt", "overdue", "funded"],
        },
      ],
    },
    SubscriberDashboard: {
      type: "object",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        generatedAt: { type: "string", format: "date-time", description: "When the dashboard was built, as an RFC 3339 UTC timestamp." },
        activeMandates: {
          type: "array",
          description: "Mandates with status `Active`, soonest due first.",
          items: { $ref: "#/components/schemas/Mandate" },
        },
        nextCharges: {
          type: "array",
          description: "One entry per active mandate with a charge still to come, soonest first.",
          items: { $ref: "#/components/schemas/NextCharge" },
        },
        vaultBalances: {
          type: "array",
          description: "The last indexed vault balance of each token the subscriber holds.",
          items: {
            allOf: [
              { $ref: "#/components/schemas/TokenFields" },
              { $ref: "#/components/schemas/VaultBalance" },
            ],
          },
        },
      },
      required: ["subscriber", "generatedAt", "activeMandates", "nextCharges", "vaultBalances"],
    },
    SubscriberExport: {
      type: "object",
      description: "Full data export for a subscriber (GDPR-style).",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        exportedAt: { type: "string", format: "date-time", description: "When this export was generated." },
        mandates: { type: "array", items: { $ref: "#/components/schemas/Mandate" } },
        charges: { type: "array", items: { $ref: "#/components/schemas/Charge" } },
        chargeAttempts: { type: "array", items: { $ref: "#/components/schemas/ChargeAttempt" } },
        totalPaid: amount(),
      },
      required: ["subscriber", "exportedAt", "mandates", "charges", "chargeAttempts", "totalPaid"],
    },
    SubscriberErasure: {
      type: "object",
      description: "Result of erasing a subscriber's data from the read-side projection (GDPR right-to-erasure).",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        erasedAt: { type: "string", format: "date-time", description: "When the erasure was recorded, ISO 8601 UTC. Repeat calls keep the original timestamp." },
        erased: {
          type: "object",
          description: "Rows soft-deleted by this call; zero on a repeat call.",
          properties: {
            mandates: { type: "integer", description: "Mandate rows marked with erased_at." },
            charges: { type: "integer", description: "Charge rows marked with erased_at." },
            vaultEvents: { type: "integer", description: "Vault event rows marked with erased_at." },
            chargeAttempts: { type: "integer", description: "Keeper charge attempt rows marked with erased_at." },
            planActiveSubscribers: { type: "integer", description: "Plan active-subscriber membership rows marked with erased_at." },
            mandateEvents: { type: "integer", description: "Churn log rows marked with erased_at." },
            mandateTimeline: { type: "integer", description: "Timeline rows marked with erased_at." },
          },
          required: [
            "mandates",
            "charges",
            "vaultEvents",
            "chargeAttempts",
            "planActiveSubscribers",
            "mandateEvents",
            "mandateTimeline",
          ],
        },
        alreadyErased: { type: "boolean", description: "True when the subscriber had already been erased before this call." },
        retained: {
          type: "array",
          items: { type: "string" },
          description: "What was deliberately kept for accounting.",
        },
      },
      required: ["subscriber", "erasedAt", "erased", "alreadyErased", "retained"],
    },
    UpcomingCharge: {
      type: "object",
      properties: {
        mandateId: { type: "integer" },
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        amount: amount(),
        at: { type: "integer", description: "When the charge falls due, in unix seconds." },
      },
      required: ["mandateId", "merchant", "amount", "at"],
    },
    SubscriberUpcomingCharge: {
      type: "object",
      properties: {
        mandate_id: { type: "integer" },
        plan_name: { type: "string", description: "The plan's name; empty when it has none." },
        amount: amount(),
        token: { type: "string", description: "Token contract id." },
        expected_at: { type: "integer", description: "When the charge is expected, in unix seconds." },
      },
      required: ["mandate_id", "plan_name", "amount", "token", "expected_at"],
    },
    WebhookEvents: {
      type: "object",
      properties: {
        events: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", description: "The `event` value of a delivery body." },
              description: { type: "string" },
              subscribable: { type: "boolean" },
              schema: {
                type: "object",
                additionalProperties: true,
                description: "JSON Schema draft-07 for the delivery body.",
              },
            },
            required: ["type", "description", "subscribable", "schema"],
          },
        },
      },
      required: ["events"],
    },
    WebhookRegistrationRequest: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        url: { type: "string", format: "uri", description: "The URL charge events are POSTed to." },
        secret: {
          type: "string",
          description:
            "HMAC key used to sign deliveries. When absent the service generates one and returns it once.",
        },
        events: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: { $ref: "#/components/schemas/NotificationEvent" },
          description:
            "Event types this webhook receives. Omit it to receive every supported event; an empty list, an unknown name or a duplicate is rejected.",
        },
        signature: {
          type: "string",
          description:
            "Base64-encoded ed25519 signature of `payflow-webhook:v1:<merchant>:<url>:<timestamp>`, proving control of the merchant address.",
        },
        timestamp: {
          type: "integer",
          description:
            "Unix seconds. Signatures older than ten minutes are refused, so a captured request cannot be replayed indefinitely.",
        },
      },
      required: ["merchant", "url", "signature", "timestamp"],
    },
    Webhook: {
      type: "object",
      properties: {
        id: { type: "integer" },
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        url: { type: "string", format: "uri" },
        secret: {
          type: "string",
          description: "HMAC key used to sign delivery requests; treat it as a secret.",
        },
        events: {
          type: "array",
          items: { $ref: "#/components/schemas/NotificationEvent" },
          description: "Event types this webhook receives.",
        },
        active: { type: "boolean", description: "Whether deliveries are currently enabled." },
      },
      required: ["id", "merchant", "url", "secret", "events", "active"],
    },
    WebhookSummary: {
      type: "object",
      properties: {
        id: { type: "integer" },
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        url: { type: "string", format: "uri" },
        secretLast4: {
          type: "string",
          description: "The signing secret's last four characters; the secret itself is never returned again.",
        },
        failed: { type: "boolean", description: "The per-endpoint circuit is open or in its half-open cooldown state." },
        failures: { type: "integer" },
        lastAttempt: { type: ["integer", "null"], description: "Unix seconds of the last failed attempt." },
        lastStatus: { type: ["integer", "null"], description: "HTTP status of the last failed attempt." },
        paused: { type: "boolean", description: "True while repeated failures have opened the endpoint circuit." },
        pausedUntil: { type: ["integer", "null"], description: "Unix seconds when the cooldown ends; null outside the open state." },
        circuitState: { type: "string", enum: ["open", "half-open", "closed"], description: "Current per-endpoint circuit state." },
        createdAt: { type: "integer", description: "Unix seconds." },
      },
      required: ["id", "merchant", "url", "secretLast4", "failed", "failures", "lastAttempt", "lastStatus", "paused", "pausedUntil", "circuitState", "createdAt"],
    },
    WebhookDeleteRequest: {
      type: "object",
      properties: {
        merchant: { type: "string", description: ADDRESS_DESCRIPTION },
        signature: {
          type: "string",
          description: "Base64-encoded ed25519 signature of `payflow-webhook-delete:v1:<merchant>:<id>:<timestamp>`.",
        },
        timestamp: {
          type: "integer",
          description: "Unix seconds. Signatures older than ten minutes are refused.",
        },
      },
      required: ["merchant", "signature", "timestamp"],
    },
    WebhookRotation: {
      type: "object",
      properties: {
        id: { type: "integer" },
        secret: { type: "string", description: "The new HMAC key; returned only here, so store it now." },
        previousSecretExpiresAt: {
          type: ["integer", "null"],
          description: "Unix seconds until which the previous secret also signs; null when it was retired at once.",
        },
      },
      required: ["id", "secret", "previousSecretExpiresAt"],
    },
    WebhookTestResult: {
      type: "object",
      properties: {
        deliveryId: { type: "integer" },
        status: { type: "string", enum: ["delivered", "pending", "failed"] },
        statusCode: { type: ["integer", "null"], description: "The endpoint's HTTP status; null when no response arrived." },
        latencyMs: { type: "integer" },
        error: {
          type: ["string", "null"],
          description: "Sanitized failure category; never includes receiver response or transport text.",
        },
        nextRetryAt: { type: ["integer", "null"], description: "Unix seconds of the scheduled retry, when `pending`." },
      },
      required: ["deliveryId", "status", "statusCode", "latencyMs", "error", "nextRetryAt"],
    },
    WebhookDelivery: {
      type: "object",
      properties: {
        id: { type: "integer" },
        deliveryId: { type: "integer", description: "Shared by a delivery's retries." },
        eventId: { type: "string", description: "`charge:<tx hash>` or `ping:<uuid>`." },
        attempt: { type: "integer" },
        status: {
          type: "string",
          enum: ["delivered", "pending", "failed"],
          description: "The delivery's state after this attempt; `pending` means a retry is scheduled.",
        },
        statusCode: { type: ["integer", "null"] },
        error: {
          type: ["string", "null"],
          description: "Sanitized failure category; never includes receiver response or transport text.",
        },
        nextRetryAt: { type: ["integer", "null"], description: "Unix seconds." },
        attemptedAt: { type: "integer", description: "Unix seconds." },
        requestBodyHash: {
          type: ["string", "null"],
          description: "SHA-256 hex digest of the exact JSON request body; null for historical attempts predating this field.",
        },
        responseBodySnippet: {
          type: ["string", "null"],
          description: "Response-body prefix capped at 512 bytes; null if no response arrived.",
        },
        latencyMs: { type: ["integer", "null"], description: "Round-trip time in milliseconds; null for older attempts." },
      },
      required: [
        "id",
        "deliveryId",
        "eventId",
        "attempt",
        "status",
        "statusCode",
        "error",
        "nextRetryAt",
        "attemptedAt",
        "requestBodyHash",
        "responseBodySnippet",
        "latencyMs",
      ],
    },
    AuthChallenge: {
      type: "object",
      properties: {
        transaction: { type: "string", description: "The challenge transaction envelope, base64 XDR." },
        network_passphrase: { type: "string" },
      },
      required: ["transaction", "network_passphrase"],
    },
    AuthToken: {
      type: "object",
      properties: {
        token: { type: "string", description: "A JWT to send as `Authorization: Bearer <token>` to merchant-only routes." },
        refresh_token: {
          type: "string",
          description: "A refresh token, returned once: rotate it at `POST /api/auth/rotate` for a new JWT and the next refresh token.",
        },
      },
      required: ["token", "refresh_token"],
    },
    UpcomingCharges: {
      type: "object",
      properties: {
        subscriber: { type: "string", description: ADDRESS_DESCRIPTION },
        days: { type: "integer" },
        now: { type: "integer" },
        until: { type: "integer" },
        upcoming: { type: "array", items: { $ref: "#/components/schemas/UpcomingCharge" } },
        totalUpcoming: amount(),
        truncated: { type: "boolean" },
        assumptions: { type: "array", items: { type: "string" } },
      },
      required: ["subscriber", "days", "now", "until", "upcoming", "totalUpcoming", "truncated"],
    },
    VaultBalance: {
      type: "object",
      properties: {
        token: { type: "string" },
        balance: amount(),
        ledger: { type: "integer" },
      },
      required: ["token", "balance", "ledger"],
    },
    VaultBalances: {
      type: "object",
      properties: {
        address: { type: "string", description: ADDRESS_DESCRIPTION },
        balances: { type: "array", items: { $ref: "#/components/schemas/VaultBalance" } },
      },
      required: ["address", "balances"],
    },
    VaultEvent: {
      type: "object",
      properties: {
        tx_hash: { type: "string" },
        kind: { type: "string", enum: ["deposit", "withdraw", "debit"] },
        user: { type: "string", description: ADDRESS_DESCRIPTION },
        token: { type: "string" },
        counterparty: { type: ["string", "null"] },
        amount: amount(),
        balance: amount(),
        ledger: { type: "integer" },
      },
      required: ["tx_hash", "kind", "user", "token", "counterparty", "amount", "balance", "ledger"],
    },
    VaultEvents: {
      type: "object",
      properties: {
        address: { type: "string", description: ADDRESS_DESCRIPTION },
        events: { type: "array", items: { $ref: "#/components/schemas/VaultEvent" } },
      },
      required: ["address", "events"],
    },
    KnownToken: {
      type: "object",
      description: "The metadata fields are all null when the token contract could not be read.",
      properties: {
        token: { type: "string", description: "The token id exactly as plans carry it." },
        symbol: { type: ["string", "null"] },
        name: { type: ["string", "null"] },
        decimals: { type: ["integer", "null"], description: "Digits after the decimal point." },
      },
      required: ["token", "symbol", "name", "decimals"],
    },
    TokenPage: {
      type: "object",
      properties: {
        tokens: { type: "array", items: { $ref: "#/components/schemas/KnownToken" } },
        nextCursor: {
          type: ["string", "null"],
          description: "Opaque cursor to fetch the next page; null when this is the final page.",
        },
      },
      required: ["tokens", "nextCursor"],
    },
    TokenMetadata: {
      type: "object",
      properties: {
        token: { type: "string" },
        symbol: { type: "string" },
        name: { type: "string" },
        decimals: { type: "integer", description: "Digits after the decimal point; 7 for XLM's stroops." },
      },
      required: ["token", "symbol", "name", "decimals"],
    },
    Protocol: {
      type: "object",
      properties: {
        fee_bps: { type: ["integer", "null"], description: "The current protocol fee in basis points." },
        history: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tx_hash: { type: "string" },
              old_fee_bps: { type: "integer" },
              new_fee_bps: { type: "integer" },
              ledger: { type: "integer" },
            },
            required: ["tx_hash", "old_fee_bps", "new_fee_bps", "ledger"],
          },
        },
        contract_versions: {
          type: "array",
          description: "The latest code version (wasm hash, hex) of each contract that has been upgraded.",
          items: {
            type: "object",
            properties: {
              contract_id: { type: "string" },
              wasm_hash: { type: "string" },
              ledger: { type: "integer" },
            },
            required: ["contract_id", "wasm_hash", "ledger"],
          },
        },
      },
      required: ["fee_bps", "history", "contract_versions"],
    },
    ProtocolFeeBucket: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's label, in UTC." },
        fee: amount(),
        charges: { type: "integer" },
      },
      required: ["bucket", "fee", "charges"],
    },
    /** The whole period's fee revenue: a bucket's amounts without its label. */
    ProtocolFeeTotals: {
      type: "object",
      properties: {
        fee: amount(),
        charges: { type: "integer" },
      },
      required: ["fee", "charges"],
    },
    ProtocolFees: {
      type: "object",
      properties: {
        bucket: { type: "string", enum: ["day", "week", "month"] },
        buckets: { type: "array", items: { $ref: "#/components/schemas/ProtocolFeeBucket" } },
        totals: { $ref: "#/components/schemas/ProtocolFeeTotals" },
      },
      required: ["bucket", "buckets", "totals"],
    },
    Stats: {
      type: "object",
      properties: {
        plans: { type: "integer" },
        mandates: { type: "integer", description: "All mandates: the sum of the four status counts." },
        activeMandates: { type: "integer" },
        pausedMandates: { type: "integer" },
        cancelledMandates: { type: "integer", description: "Mandates ended early, by the subscriber or by the merchant." },
        completedMandates: { type: "integer", description: "Mandates that ran their full charge count." },
        charges: { type: "integer" },
        chargedByToken: {
          type: "array",
          description:
            "Total charged per token, ordered by token id. `volumeAllTime` adds up every token's smallest units; use this when tokens differ in decimals.",
          items: {
            type: "object",
            properties: {
              token: { type: "string", description: "The token's contract id." },
              totalCharged: { ...amount(), description: "Gross sum (amount + fee) of settled charges." },
              charges: { type: "integer", description: "Settled charges in this token." },
            },
            required: ["token", "totalCharged", "charges"],
          },
        },
        volume24h: amount(),
        volumeAllTime: amount(),
        totalFees: amount(),
        activeMerchants: { type: "integer" },
        lastIndexedLedger: { type: "integer" },
        total_active_mandates: { type: "integer", description: "Same figure as `activeMandates`." },
        total_volume_usd_30d: {
          type: "string",
          description:
            "Gross charge volume over the last 30 days, a decimal in token units with seven decimals. Tokens are summed at par: there is no price feed, so this is USD only when every token is a USD-pegged stablecoin.",
        },
        total_merchants: { type: "integer", description: "Distinct merchants that have created a plan." },
        indexed_through_ledger: { type: "integer", description: "Same figure as `lastIndexedLedger`." },
      },
      required: [
        "plans",
        "mandates",
        "activeMandates",
        "pausedMandates",
        "cancelledMandates",
        "completedMandates",
        "charges",
        "chargedByToken",
        "volume24h",
        "volumeAllTime",
        "totalFees",
        "activeMerchants",
        "lastIndexedLedger",
        "total_active_mandates",
        "total_volume_usd_30d",
        "total_merchants",
        "indexed_through_ledger",
      ],
    },
    KeeperPass: {
      type: "object",
      properties: {
        time: { type: "integer" },
        attempted: { type: "integer" },
        settled: { type: "integer" },
        failures: {
          type: "array",
          items: {
            type: "object",
            properties: {
              mandateId: { type: "integer" },
              error: { type: "string" },
            },
            required: ["mandateId", "error"],
          },
        },
        skipped: {
          type: "array",
          description: "Mandates the vault could not cover, with the shortfall.",
          items: {
            type: "object",
            properties: {
              mandateId: { type: "integer" },
              required: amount(),
              balance: amount(),
              shortfall: amount(),
            },
            required: ["mandateId", "required", "balance", "shortfall"],
          },
        },
        backoff: {
          type: "array",
          items: {
            type: "object",
            properties: {
              mandateId: { type: "integer" },
              failures: { type: "integer" },
              retryAt: { type: "integer" },
              retryIn: { type: "integer" },
            },
            required: ["mandateId", "failures", "retryAt", "retryIn"],
          },
        },
      },
      required: ["time", "attempted", "settled", "failures", "backoff"],
    },
    KeeperHistory: {
      type: "object",
      properties: {
        passes: { type: "array", items: { $ref: "#/components/schemas/KeeperPass" } },
        lastSuccessfulRunAt: {
          type: ["integer", "null"],
          description:
            "Unix timestamp (seconds) when the keeper last completed a pass without throwing. " +
            "Null until the first successful pass or when the keeper is not running. " +
            "A watchdog can alert when this is null or further in the past than the configured interval (#258).",
        },
      },
      required: ["passes", "lastSuccessfulRunAt"],
    },
    Health: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["starting", "ok", "catching_up"] },
        network: { type: "string" },
        indexer: {
          type: ["object", "null"],
          properties: {
            cursor: { type: "integer" },
            latestLedger: { type: "integer" },
            lag: { type: ["integer", "null"] },
            paused: { type: "boolean" },
            freshnessSeconds: { type: ["integer", "null"] },
            lastRunAt: { type: ["string", "null"] },
            lastError: { type: ["string", "null"] },
            mismatchedEvents: { type: "integer" },
            reconciliations: { type: "integer" },
            corrections: { type: "integer" },
            deadLetteredEvents: {
              type: "integer",
              description: "Events whose projection threw and was dead-lettered since process start.",
            },
            eventsLedger: { type: "integer" },
            eventsLag: { type: "integer" },
            reorgs: { type: "integer" },
            lastReorgLedger: { type: ["integer", "null"] },
          },
          required: ["cursor", "latestLedger", "lag", "paused"],
        },
        rpc: {
          type: ["object", "null"],
          properties: {
            active: { type: "string" },
            endpoints: { type: "array", items: { type: "string" } },
          },
          required: ["active", "endpoints"],
        },
        contracts: {
          type: "object",
          properties: {
            planRegistry: { type: "string" },
            vault: { type: "string" },
            subscription: { type: "string" },
          },
          required: ["planRegistry", "vault", "subscription"],
        },
        networks: {
          type: "object",
          description: "The state of every network, when the instance serves more than one.",
          additionalProperties: { $ref: "#/components/schemas/Health" },
        },
        keeper: {
          type: ["object", "null"],
          description:
            "Keeper staleness information. Present when the keeper is running in this process; " +
            "null when the keeper is disabled or not attached (#258).",
          properties: {
            lastSuccessfulRunAt: {
              type: ["integer", "null"],
              description:
                "Unix timestamp (seconds) when the keeper last completed a pass without throwing. " +
                "Null until the first successful pass.",
            },
          },
          required: ["lastSuccessfulRunAt"],
        },
      },
      required: ["status", "network", "contracts"],
    },
  };
}


/**
 * A concrete example value for a schema (#230), so every operation in the
 * rendered docs shows a usable request/response instead of a bare type.
 * Values are derived from the schema itself (enum, pattern, format, name),
 * so an example cannot drift from the shape it illustrates; component
 * `$ref`s resolve against the document's own schemas.
 */
function exampleFor(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  name = "",
  depth = 0,
): unknown {
  if (schema.example !== undefined) return schema.example;
  if (schema.examples?.length) return schema.examples[0];
  if (schema.$ref) {
    const target = schemas[schema.$ref.replace("#/components/schemas/", "")];
    return target && depth < 6 ? exampleFor(target, schemas, name, depth + 1) : {};
  }
  if (schema.allOf?.length) {
    const merged: Record<string, unknown> = {};
    for (const part of schema.allOf) {
      const value = exampleFor(part, schemas, name, depth + 1);
      if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(merged, value);
    }
    return merged;
  }
  if (schema.oneOf?.length) return exampleFor(schema.oneOf[0]!, schemas, name, depth + 1);
  if (schema.enum?.length) return schema.enum[0];
  const type = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== "null") ?? "null"
    : schema.type;
  if (type === "object" || schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      out[key] = exampleFor(child, schemas, key, depth + 1);
    }
    return out;
  }
  if (type === "array") return [exampleFor(schema.items ?? {}, schemas, name, depth + 1)];
  if (type === "boolean") return true;
  if (type === "integer" || type === "number") {
    if (/ledger/i.test(name)) return 123456;
    if (/(^|_)(at|time|timestamp|next_charge|last_charge|created|updated|expires|retry)/i.test(name)) return 1750000000;
    if (/bps/i.test(name)) return 100;
    if (/decimals/i.test(name)) return 7;
    return 1;
  }
  if (type === "null") return null;
  // Strings: name- and format-aware so examples read like real values.
  if (schema.format === "date-time") return "2026-10-01T00:00:00.000Z";
  if (schema.pattern?.includes("0-9")) return "10000000";
  if (/address|merchant|subscriber|counterparty|account|user/i.test(name) || schema.description?.includes("Stellar address")) {
    return "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
  }
  if (/tx_?hash|hash/i.test(name)) return "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  if (/url/i.test(name) || schema.format === "uri") return "https://example.com/webhooks/payflow";
  if (/cursor/i.test(name)) return "eyJpZCI6MX0";
  if (/token/i.test(name)) return "native";
  if (/symbol/i.test(name)) return "XLM";
  if (/secret|signature|token/i.test(name)) return "example-secret";
  if (/bucket/i.test(name)) return "2026-10-01";
  if (/date|day/i.test(name)) return "2026-10-01";
  if (/status|state/i.test(name)) return "Active";
  if (/name/i.test(name)) return "Pro Monthly";
  if (/code/i.test(name)) return "invalid_request";
  if (/message/i.test(name)) return "The request was not valid.";
  if (/requestId/i.test(name)) return "req_01JEXAMPLE";
  return "example";
}

/** The integer timestamp schema of v1, as v2 returns the same field. */
function rfc3339Schema(name: string, schema: SchemaObject): SchemaObject {
  const nullable = Array.isArray(schema.type) || Object.hasOwn(NULLABLE_TIMESTAMP_FIELDS, name);
  const description = (schema.description ?? "RFC 3339 UTC timestamp.")
    .replace(/in unix (milli)?seconds/i, "as an RFC 3339 UTC timestamp")
    .replace(/unix (timestamp \(seconds\)|seconds)/i, "RFC 3339 UTC timestamp");
  return { type: nullable ? ["string", "null"] : "string", format: "date-time", description };
}

/**
 * Point the v2 operations at v2 response schemas (#232).
 *
 * v2 differs from v1 only in its timestamps, so its schemas are derived: every
 * component a v2 response reaches that holds an integer timestamp gets a
 * `<name>V2` copy with that field a `date-time` string. The fields come from
 * the list the response serializer uses, so document and responses agree.
 * Requests are untouched: v2 accepts what v1 accepts.
 */
function describeV2Responses(
  paths: Record<string, PathItemObject>,
  schemas: Record<string, SchemaObject>,
): void {
  const prefix = "#/components/schemas/";
  const isTimestamp = (name: string, schema: SchemaObject): boolean =>
    isTimestampField(name) && [schema.type].flat().includes("integer");

  const children = (schema: SchemaObject): SchemaObject[] => [
    ...Object.values(schema.properties ?? {}),
    ...(schema.items ? [schema.items] : []),
    ...(schema.allOf ?? []),
    ...(schema.oneOf ?? []),
    ...(typeof schema.additionalProperties === "object" ? [schema.additionalProperties] : []),
  ];
  const holdsTimestamp = (schema: SchemaObject, seen: Set<string>): boolean => {
    if (schema.$ref) {
      const name = schema.$ref.slice(prefix.length);
      if (seen.has(name)) return false;
      seen.add(name);
      return holdsTimestamp(schemas[name] ?? {}, seen);
    }
    return (
      Object.entries(schema.properties ?? {}).some(([name, child]) => isTimestamp(name, child)) ||
      children(schema).some((child) => holdsTimestamp(child, seen))
    );
  };

  const convert = (schema: SchemaObject): SchemaObject => {
    if (!holdsTimestamp(schema, new Set())) return schema;
    if (schema.$ref) {
      const name = schema.$ref.slice(prefix.length);
      const v2Name = `${name}V2`;
      if (!schemas[v2Name]) {
        schemas[v2Name] = {}; // Claimed first, so a self-reference terminates.
        schemas[v2Name] = convert(schemas[name]!);
      }
      return { ...schema, $ref: `${prefix}${v2Name}` };
    }
    return {
      ...schema,
      ...(schema.properties && {
        properties: Object.fromEntries(
          Object.entries(schema.properties).map(([name, child]) => [
            name,
            isTimestamp(name, child) ? rfc3339Schema(name, child) : convert(child),
          ]),
        ),
      }),
      ...(schema.items && { items: convert(schema.items) }),
      ...(schema.allOf && { allOf: schema.allOf.map(convert) }),
      ...(schema.oneOf && { oneOf: schema.oneOf.map(convert) }),
      ...(typeof schema.additionalProperties === "object" && {
        additionalProperties: convert(schema.additionalProperties),
      }),
    };
  };

  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith(`${API_V2}/`)) continue;
    for (const operation of Object.values(item)) {
      for (const response of Object.values(operation.responses)) {
        for (const content of Object.values(response.content ?? {})) {
          content.schema = convert(content.schema);
        }
      }
    }
  }
}

/** Attach a request/response example to every operation (#230). */
function withExamples(document: OpenApiDocument): OpenApiDocument {
  const schemas = document.components?.schemas ?? {};
  for (const item of Object.values(document.paths)) {
    for (const operation of Object.values(item)) {
      for (const parameter of operation.parameters ?? []) {
        parameter.example ??= exampleFor(parameter.schema, schemas, parameter.name);
      }
      for (const content of Object.values(operation.requestBody?.content ?? {})) {
        content.example ??= exampleFor(content.schema, schemas);
      }
      for (const response of Object.values(operation.responses)) {
        for (const content of Object.values(response.content ?? {})) {
          content.example ??= exampleFor(content.schema, schemas);
        }
      }
    }
  }
  return document;
}

/**
 * Build the OpenAPI document for this instance.
 *
 * The document covers the default network's unprefixed paths and, for every
 * extra network the instance serves, the same paths under `/api/<name>/`.
 */
export function buildOpenApiDocument(options: OpenApiOptions): OpenApiDocument {
  const service = servicePaths();
  const legacyOpenApi = service[`${API_ALIAS}/openapi.json`];
  const openApiYaml: PathItemObject = {
    get: {
      tags: ["service"],
      summary: "This document in YAML format",
      description: "The OpenAPI 3.1 description of the REST API in YAML format.",
      operationId: "getOpenApiYamlV2",
      responses: {
        "200": {
          description: "The OpenAPI document in YAML format.",
          content: {
            "application/yaml": {
              schema: { type: "object", description: "An OpenAPI 3.1 document." },
            },
          },
        },
      },
    },
  };
  const paths: Record<string, PathItemObject> = {
    ...service,
    // The document is served under both roots too, with a distinct operation
    // id so the alias is visible to a generated client.
    [`${API_V1}/openapi.json`]: {
      get: { ...legacyOpenApi!.get!, operationId: "getOpenApiV1" },
    },
    [`${API_V2}/openapi.json`]: {
      get: { ...legacyOpenApi!.get!, operationId: "getOpenApiV2" },
    },
    [`${API_V2}/openapi.yaml`]: openApiYaml,
    "/v2/openapi.yaml": {
      get: { ...openApiYaml.get!, operationId: "getOpenApiYamlRootV2" },
    },
    ...apiPaths(API_V1),
    ...apiPaths(API_V2),
    ...apiPaths(API_ALIAS),
  };
  for (const network of options.networks) {
    Object.assign(paths, apiPaths(`${API_V1}/${network}`));
    Object.assign(paths, apiPaths(`${API_V2}/${network}`));
    Object.assign(paths, apiPaths(`${API_ALIAS}/${network}`));
  }
  markDeprecatedPaths(paths);
  const schemas = componentSchemas();
  describeV2Responses(paths, schemas);

  return withExamples({
    openapi: "3.1.0",
    info: {
      title: "Payflow API",
      version: API_VERSION,
      summary: "Read API for the Payflow protocol on Stellar.",
      description:
        "The API serves a projection of the Payflow contracts' events: plans, mandates, the charges settled against them and the vault balances behind them.\n\n" +
        "Every amount is a decimal string in the token's smallest unit (stroops for XLM), never a JSON number, so no precision is lost. Every non-2xx response uses the same envelope, `{ \"error\": { \"code\", \"message\", \"requestId\" } }`, where `code` is stable per condition.\n\n" +
        "The versioned API serves `/api/v1/...` and `/api/v2/...` from shared handlers with version-specific response serializers; `/api/...` remains an alias of v1. They differ in one way: v1 returns most timestamps as unix integers, and v2 returns every timestamp as an RFC 3339 string in UTC (`2026-10-01T00:00:00.000Z`).\n\n" +
        "When the instance serves more than one network, the same paths are also reachable under `/api/v1/<network>/...`, `/api/v2/<network>/...` and `/api/<network>/...`.\n\n" +
        "What changed in the API between releases, and how long a deprecated field or route keeps working before it is removed, is recorded in [API_CHANGELOG.md](API_CHANGELOG.md). " +
        DEPRECATION_DESCRIPTION,
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
    },
    servers: [
      {
        url: "/",
        description:
          "This service. API paths are absolute: /api/v1/... and /api/v2/... are versioned APIs; /api/... is an alias of v1.",
      },
    ],
    tags: [
      { name: "plans", description: "Published plans." },
      { name: "mandates", description: "Subscriptions and their settlement history." },
      { name: "merchants", description: "Reports about a merchant's mandates and revenue." },
      { name: "subscribers", description: "Reports about a subscriber's mandates." },
      { name: "vault", description: "The balances and funding history behind the mandates." },
      { name: "keeper", description: "What the settlement keeper is doing." },
      { name: "protocol", description: "Protocol-wide fees and totals." },
      { name: "tokens", description: "Token metadata." },
      { name: "stream", description: "Live events." },
      { name: "stats", description: "Protocol-wide totals." },
      { name: "service", description: "Health, readiness, metrics and this document." },
      { name: "admin", description: "Operator endpoints; they need a bearer token." },
      { name: "auth", description: "SEP-10 sign-in for merchant-only routes." },
      { name: "apiKeys", description: "Per-merchant API keys for server-side access." },
    ],
    externalDocs: {
      url: API_CHANGELOG_URL,
      description: "The API changelog and the deprecation policy.",
    },
    paths,
    components: {
      schemas,
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "A SEP-10 JWT from `/api/auth`, or a `pfk_` merchant API key, as `Authorization: Bearer <token>`.",
        },
      },
    },
  });
}
