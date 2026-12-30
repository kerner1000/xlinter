export interface SerializeOptions {
  /** Replacement emitted when a value references an active ancestor. */
  circular: string;
  /** How non-finite numbers (NaN, Infinity, -Infinity) are formatted. */
  nonFinite: "literal" | "null";
  /** Optional callback notified with `[start, end)` output offsets for each circular replacement. */
  onCircular?: (start: number, end: number) => void;
}

interface Output {
  parts: string[];
  length: number;
}

function append(out: Output, chunk: string): void {
  if (chunk.length > 0) {
    out.parts.push(chunk);
    out.length += chunk.length;
  }
}

/**
 * Cycle-safe JSON-style serializer for parsed target values. Tracks only active
 * ancestors on the recursion stack, so shared non-cyclic YAML aliases (DAGs)
 * serialize normally at every reference while true cycles emit `circular`.
 */
export function serializeValue(value: unknown, options: SerializeOptions): string | undefined {
  const out: Output = { parts: [], length: 0 };
  return writeValue(value, "", new Set(), options, out) ? out.parts.join("") : undefined;
}

function formatScalar(value: unknown, options: SerializeOptions): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isFinite(value)) return JSON.stringify(value);
    return options.nonFinite === "literal" ? String(value) : "null";
  }
  if (typeof value === "bigint") return String(value);
  return undefined;
}

// yaml represents << as a symbol even when it survives as data, e.g. an !!omap key.
function collectionItem(value: unknown): unknown {
  return typeof value === "symbol" && value.description === "<<" ? "<<" : value;
}

function writeValue(
  value: unknown,
  key: string,
  ancestors: Set<object>,
  options: SerializeOptions,
  out: Output,
): boolean {
  if (value === null || typeof value !== "object") {
    const scalar = formatScalar(value, options);
    if (scalar === undefined) return false;
    append(out, scalar);
    return true;
  }

  if (ancestors.has(value)) {
    const start = out.length;
    append(out, options.circular);
    options.onCircular?.(start, out.length);
    return true;
  }
  ancestors.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return writeValue(
        (toJSON as (this: object, k: string) => unknown).call(value, key),
        key,
        ancestors,
        options,
        out,
      );
    }
    if (value instanceof Map || value instanceof Set) {
      // Keep the original collection in ancestors while writing its ordered contents.
      const items = value instanceof Map
        ? Array.from(value, ([k, v]) => [collectionItem(k), collectionItem(v)])
        : Array.from(value, collectionItem);
      return writeValue(items, key, ancestors, options, out);
    }
    if (Array.isArray(value)) {
      append(out, "[");
      for (let i = 0; i < value.length; i++) {
        if (i > 0) append(out, ",");
        if (!writeValue(value[i], String(i), ancestors, options, out)) {
          append(out, "null");
        }
      }
      append(out, "]");
      return true;
    }
    append(out, "{");
    let written = 0;
    for (const k of Object.keys(value)) {
      const savedParts = out.parts.length;
      const savedLength = out.length;
      if (written > 0) append(out, ",");
      append(out, `${JSON.stringify(k)}:`);
      if (writeValue((value as Record<string, unknown>)[k], k, ancestors, options, out)) {
        written += 1;
      } else {
        out.parts.length = savedParts;
        out.length = savedLength;
      }
    }
    append(out, "}");
    return true;
  } finally {
    ancestors.delete(value);
  }
}
