import type { DocFormat } from "../rule/types.js";
import type { StructuredDoc } from "../structured/doc.js";

export interface ReadCacheOptions {
  /** Maximum estimated heap bytes retained across cached text and parsed documents. */
  maxBytes?: number;
  /** Maximum number of cached entries retained at once. */
  maxEntries?: number;
}

/** Per-entry floor so tiny or empty files still count against the byte budget. */
export const ENTRY_OVERHEAD_BYTES = 1024;
/** Worst-case UTF-16 code-unit footprint for a cached JS string. */
export const TEXT_BYTES_PER_CHAR = 2;
/**
 * Estimated V8 heap expansion of a parsed StructuredDoc relative to source length.
 * Calibrated on Node 24 (~15.3-15.6 MiB for 24 451-line YAML files of ~8.5 KiB each, ~78x).
 */
export const DOC_BYTES_PER_CHAR = 80;
/** Default estimated heap ceiling (256 MiB, ~380 parsed 451-line YAML docs). */
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
/** Hard upper bound on total cached entries. */
export const DEFAULT_MAX_ENTRIES = 1024;

type CacheEntry =
  | { kind: "text"; value: string; bytes: number }
  | { kind: "doc"; value: StructuredDoc; bytes: number };

/**
 * Bounded single-run cache for built-in rule reads, keyed by `(format, absPath)`.
 * Only successful reads/parses are stored; thrown errors propagate uncached. When storing an
 * entry would exceed `maxBytes` or `maxEntries` (or a single entry exceeds `maxBytes`), caching
 * is skipped without evicting existing entries, avoiding LRU thrashing on large repeated scans.
 */
export class ReadCache {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly keysByPath = new Map<string, Set<string>>();
  private usedBytes = 0;

  constructor(options: ReadCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get bytes(): number { return this.usedBytes; }
  get size(): number { return this.entries.size; }

  async getText(absPath: string, load: () => Promise<string>): Promise<string> {
    const key = `text\0${absPath}`;
    const hit = this.entries.get(key);
    if (hit?.kind === "text") return hit.value;
    const value = await load();
    this.store(key, absPath, { kind: "text", value, bytes: ENTRY_OVERHEAD_BYTES + value.length * TEXT_BYTES_PER_CHAR });
    return value;
  }

  async getDoc(
    absPath: string,
    format: DocFormat,
    load: () => Promise<{ doc: StructuredDoc; sourceLength: number }>,
  ): Promise<StructuredDoc> {
    const key = `${format}\0${absPath}`;
    const hit = this.entries.get(key);
    if (hit?.kind === "doc") return hit.value;
    const { doc, sourceLength } = await load();
    this.store(key, absPath, { kind: "doc", value: doc, bytes: ENTRY_OVERHEAD_BYTES + sourceLength * DOC_BYTES_PER_CHAR });
    return doc;
  }

  deletePath(absPath: string): void {
    const keys = this.keysByPath.get(absPath);
    if (!keys) return;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) { this.usedBytes -= entry.bytes; this.entries.delete(key); }
    }
    this.keysByPath.delete(absPath);
  }

  clear(): void {
    this.entries.clear();
    this.keysByPath.clear();
    this.usedBytes = 0;
  }

  private store(key: string, absPath: string, entry: CacheEntry): void {
    if (this.entries.has(key) || entry.bytes > this.maxBytes ||
        this.usedBytes + entry.bytes > this.maxBytes || this.entries.size >= this.maxEntries) {
      return;
    }
    this.entries.set(key, entry);
    this.usedBytes += entry.bytes;
    const keys = this.keysByPath.get(absPath) ?? new Set<string>();
    keys.add(key);
    this.keysByPath.set(absPath, keys);
  }
}
