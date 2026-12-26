export interface SerializeOptions {
  /** Replacement emitted when an object or array references an active ancestor. */
  circular: string;
  /** How non-finite numbers (NaN, Infinity, -Infinity) are formatted. */
  nonFinite: "literal" | "null";
}

/**
 * Cycle-safe JSON-style serializer for parsed target values. Tracks only active
 * ancestors on the recursion stack, so shared non-cyclic YAML aliases (DAGs)
 * serialize normally at every reference while true cycles emit `circular`.
 */
export function serializeValue(value: unknown, options: SerializeOptions): string | undefined {
  return visit(value, "", new Set(), options);
}

function visit(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  options: SerializeOptions,
): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isFinite(value)) return JSON.stringify(value);
    return options.nonFinite === "literal" ? String(value) : "null";
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value !== "object") return undefined;

  if (ancestors.has(value)) return options.circular;
  ancestors.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return visit(
        (toJSON as (this: object, k: string) => unknown).call(value, key),
        key,
        ancestors,
        options,
      );
    }
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        items.push(visit(value[i], String(i), ancestors, options) ?? "null");
      }
      return `[${items.join(",")}]`;
    }
    const entries: string[] = [];
    for (const k of Object.keys(value)) {
      const rendered = visit((value as Record<string, unknown>)[k], k, ancestors, options);
      if (rendered !== undefined) {
        entries.push(`${JSON.stringify(k)}:${rendered}`);
      }
    }
    return `{${entries.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
