/**
 * Deprecation notices for API surfaces that are slated for removal.
 *
 * The policy lives in API_CHANGELOG.md: a deprecated route or field keeps
 * working for at least one minor release, and every response from a
 * deprecated route carries the standard `Deprecation` (RFC 9745), `Sunset`
 * and `Link` headers naming the replacement and the announcement.
 */

/** The API changelog and deprecation policy, also carried in `Link`. */
export const API_CHANGELOG_URL =
  "https://github.com/MMM-pay/payflow-backend/blob/main/API_CHANGELOG.md";

/** One deprecated API surface and the notice its responses carry. */
export interface DeprecationNotice {
  /** Stable identifier for the notice. */
  id: string;
  /** Unix seconds when the deprecation was announced (RFC 9745 `@<unix>`). */
  deprecatedAt: number;
  /** HTTP date after which the surface may be removed. */
  sunset: string;
  /** Documentation link, sent as `Link: <...>; rel="deprecation"`. */
  link: string;
  /** What clients should migrate to. */
  replacement: string;
}

/** An HTTP-date a little over one minor release after the announcement. */
function httpDate(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day, 0, 0, 0)).toUTCString();
}

/**
 * The unversioned `/api/...` alias is deprecated in favour of the versioned
 * `/api/v1/...` root. Both are served by the same handlers, so migrating is a
 * prefix change; the alias keeps working until the sunset date.
 */
export const DEPRECATED_API_ALIAS: DeprecationNotice = {
  id: "api-alias",
  deprecatedAt: Math.floor(Date.UTC(2026, 11, 22, 0, 0, 0) / 1000),
  sunset: httpDate(2027, 5, 22),
  link: API_CHANGELOG_URL,
  replacement: "/api/v1",
};

/** Every deprecation currently in force. */
export const DEPRECATIONS: readonly DeprecationNotice[] = [DEPRECATED_API_ALIAS];

/**
 * Whether a request path uses the unversioned alias. Versioned roots
 * (`/api/v1`, `/api/v2`, any `/api/vN`) and the documentation page are not
 * deprecated.
 */
export function isDeprecatedAliasPath(path: string): boolean {
  if (path !== "/api" && !path.startsWith("/api/")) return false;
  if (/^\/api\/v\d+(?:\/|$)/.test(path)) return false;
  if (path === "/api/docs" || path.startsWith("/api/docs/")) return false;
  return true;
}

/** The deprecation notice that applies to `path`, or null when none does. */
export function deprecationForPath(path: string): DeprecationNotice | null {
  return isDeprecatedAliasPath(path) ? DEPRECATED_API_ALIAS : null;
}

/** Standard headers for a deprecated response. */
export function deprecationHeaders(notice: DeprecationNotice): Record<string, string> {
  return {
    Deprecation: `@${notice.deprecatedAt}`,
    Sunset: notice.sunset,
    Link: `<${notice.link}>; rel="deprecation"`,
  };
}
