# Migrating from API v1 to v2

> **Status: v2 has not shipped.** The API is `/api/v1`, and `/api` is a
> permanent alias for it. There is no `/api/v2` yet (it is tracked in
> [#452](https://github.com/MMM-pay/payflow-backend/issues/452)), nothing is
> deprecated, and no integration needs to change anything today.
>
> This guide is where every breaking change of v2 is listed, with the reason
> and the new shape. It is written ahead of the release so that the list is
> built up change by change, in the same pull request as each change, instead
> of reconstructed afterwards. Until v2 ships, [the list below](#breaking-changes)
> is empty.

## How versions work

- **A breaking change goes into a new version, never into the old one.** The
  rule is in [API conventions](docs/API_CONVENTIONS.md#versioning): removing or
  renaming a field, a parameter, a route or an error code, changing a type or
  a status code, or changing what a value means all count.
- **Versions run side by side.** `/api/v1` keeps answering exactly as it does
  now while `/api/v2` is served next to it, from the same projection. `/api`
  keeps naming v1 until v1 is retired.
- **Retiring v1 follows the deprecation policy** in
  [API_CHANGELOG.md](API_CHANGELOG.md#deprecation-policy): one minor
  release of notice at least, announced in four places.

| Where | What you see |
| --- | --- |
| Responses | `Deprecation: @<unix seconds>`, `Sunset: <HTTP date>` and a `Link: <…/API_CHANGELOG.md>; rel="deprecation"` header on a deprecated route or a response with a deprecated field |
| The OpenAPI document | `deprecated: true` on the operation, parameter or property, with the replacement named in its `description` |
| [API_CHANGELOG.md](API_CHANGELOG.md) | An entry under `Deprecated` in the release that starts the clock, with the earliest release and date the old form may disappear |
| This guide | The full before and after of the change |

Additions are not breaking: a new optional field, parameter or route, and a
new value in an existing enum (a client must already treat an unknown value as
unknown), appear in v1 without a new version.

## Migrating an integration

1. **Read [the list of breaking changes](#breaking-changes)** and mark those
   that touch routes, fields or error codes you use.
2. **Regenerate or update your client** from the OpenAPI document of the
   version you are moving to (`GET /api/openapi.json`), or from the
   [typed client](README.md#typed-api-client) when it ships support for it.
3. **Change the base path** from `/api/v1` (or `/api`) to `/api/v2`. Do it
   one environment at a time; both stay available during the notice period.
4. **Run your own checks against the new shape.** The golden response fixtures
   in `test/fixtures/` and the schema the service publishes (`npm run schema`
   writes `api-schema.json`) are the contract to validate against.
5. **Watch for the headers above** on anything you still call on v1. A
   `Deprecation` or `Sunset` header on a route you use is the signal to move
   it.

## Breaking changes

None yet. v2 has not shipped.

| Id | Area | Summary | Replaces | In release |
| --- | --- | --- | --- | --- |
| | | | | |

Each change gets one row above and one entry below, in the order a client
meets them.

### Entry format

Copy this for each breaking change.

````markdown
#### V2-<n>: <what changed, in one line>

- **Affects:** the routes, fields, parameters, status codes or error codes.
- **Reason:** why v1's shape could not be kept (a bug, an ambiguity, a type
  that cannot hold the value, a security issue).
- **v1:** the old shape.
- **v2:** the new shape.
- **How to migrate:** the steps for a client, including how to handle both
  shapes while moving.
- **Before and after:** a request and the response in each version.
````

An entry looks like this. It is an **illustration of the format, not a real
change**:

````markdown
#### V2-0: `GET /api/plans` returns `closedAt` as an ISO 8601 string (illustration)

- **Affects:** `closedAt` on each plan in `GET /api/plans` and `GET /api/plans/:id`.
- **Reason:** v1 returns a unix timestamp in seconds, which clients read as
  milliseconds by mistake.
- **v1:** `"closedAt": 1766000000`
- **v2:** `"closedAt": "2025-12-17T19:33:20Z"`
- **How to migrate:** parse the field as a date string. A client that
  supports both versions can accept either a number or a string while it
  moves.
- **Before and after:**

  ```bash
  curl -s localhost:8080/api/v1/plans | jq '.[0].closedAt'   # 1766000000
  curl -s localhost:8080/api/v2/plans | jq '.[0].closedAt'   # "2025-12-17T19:33:20Z"
  ```
````

## For contributors: landing a breaking change

A pull request that changes what `/api/v2` returns relative to `/api/v1`, or
that removes something from v1, must in the same pull request:

1. **Leave v1 as it is.** The golden response snapshots (`test/golden.test.ts`,
   `test/fixtures/`) must not change for v1 routes; a v1 snapshot that moves is
   a breaking change made in place. Add snapshots for the v2 routes.
2. **Add a row and an entry to this file**, in the format above, with the
   reason and a real before and after taken from a running server.
3. **Add an entry to [API_CHANGELOG.md](API_CHANGELOG.md)**, under `Added` for
   the v2 route and, if v1 is being deprecated, under `Deprecated` with the
   replacement and the earliest release and date the old form may go.
4. **Mark the v1 operation, parameter or property `deprecated: true`** in the
   OpenAPI document, name the replacement in its description, and make the
   route answer with the `Deprecation`, `Sunset` and `Link` headers.
5. **Keep the documents in step**: run `npm test`, which includes
   `test/openapi.test.ts` and `test/openapi-validation.test.ts`, and
   `npm run schema` when the published schema changes.

## See also

- [API_CHANGELOG.md](API_CHANGELOG.md): what changed in the HTTP API, release
  by release, and the deprecation policy.
- [API conventions](docs/API_CONVENTIONS.md): pagination, filtering, errors,
  amounts and versioning.
- [#452](https://github.com/MMM-pay/payflow-backend/issues/452): the issue for
  the `/api/v2` namespace itself.
