const UNPRINTABLE = "<unprintable thrown value>";

function safeString(read: () => unknown): string {
  try {
    return String(read());
  } catch {
    return UNPRINTABLE;
  }
}

type ThrownLike = { stack?: unknown; message?: unknown } | null | undefined;

/**
 * Detailed representation of any thrown or rejected value (`stack` when present, else `String(e)`),
 * safe for null, undefined, null-prototype objects, symbols, revoked proxies, and throwing getters.
 */
export function describeThrownDetail(e: unknown): string {
  const thrown = e as ThrownLike;
  return safeString(() => thrown?.stack ?? String(e));
}

/**
 * User-facing reason for any thrown value (`message` when present, else `String(e)`), avoiding
 * `"undefined"` when a non-Error value without `.message` is thrown and without reading `.stack`.
 */
export function describeThrownReason(e: unknown): string {
  const thrown = e as ThrownLike;
  return safeString(() => thrown?.message ?? String(e));
}

/**
 * The crash note's detail and the crash message for whatever a rule threw. That can be any value:
 * `await Promise.reject()` throws undefined, and reading or printing an object can itself throw.
 */
export function describeThrown(e: unknown): { detail: string; message: string } {
  const thrown = e as ThrownLike;
  return {
    detail: describeThrownDetail(e),
    message: safeString(() => thrown?.message),
  };
}
