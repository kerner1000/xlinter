import {
  type Alias,
  LineCounter,
  Pair,
  YAMLMap,
  isAlias,
  isCollection,
  isPair,
  isScalar,
  isMap,
  isSeq,
  parseDocument,
  parseAllDocuments,
  type Document,
} from "yaml";
import { toJS, type ToJSContext } from "yaml/util";
import { DocParseError, type DocFormat } from "../rule/types.js";
import {
  makeDoc,
  type EmbeddedSource,
  type Embedding,
  type OrderOf,
  type PositionOf,
  type SourceOf,
  type StructuredDoc,
} from "./doc.js";

/**
 * How to relocate the positions of a document that was decoded out of a
 * string inside another file. `offset` maps inner line/column onto the outer
 * file exactly; `pin` is the fallback that puts every inner finding on the
 * containing scalar when exact mapping is impossible.
 */
export interface EmbeddedOptions extends Embedding {
  offset?: EmbeddedSource;
  pin?: { line?: number; column?: number };
}

/**
 * Parse target content into a StructuredDoc with node→position mapping.
 * JSON is parsed with the YAML parser (JSON is a YAML subset) so positions
 * come for free and one code path serves both. `frontmatter` extracts the
 * leading `---` block of a markdown file and parses it as YAML with line
 * offsets preserved.
 *
 * Malformed content throws DocParseError — the engine converts that into an
 * ERROR finding (kind "parse-error") attributed to the requesting instance;
 * it is never routed through onUnobservable.
 */
export function parseStructured(
  file: string,
  content: string,
  format: DocFormat,
  embedded?: EmbeddedOptions,
): StructuredDoc {
  const relocate: (base: PositionOf) => PositionOf = relocator(embedded);
  switch (format) {
    case "json":
    case "yaml": {
      const lineCounter = new LineCounter();
      const doc = parseDocument(content, { lineCounter, keepSourceTokens: true });
      throwOnErrors(doc, file);
      if (format === "json") {
        // Enforce actual JSON syntax: the YAML parser is laxer; re-check with JSON.parse.
        try {
          JSON.parse(content);
        } catch (e) {
          throw new DocParseError(
            `invalid JSON: ${(e as Error).message}`,
            file,
          );
        }
      }
      const { value, lookup, orderOf } = convertDocument(doc);
      return makeDoc(
        file,
        [
          {
            value,
            positionOf: relocate(positionLookup(lookup, lineCounter)),
            orderOf,
            ...(format === "yaml" ? { sourceOf: sourceLookup(lookup, lineCounter) } : {}),
          },
        ],
        embedded,
      );
    }
    case "yaml-multi": {
      const lineCounter = new LineCounter();
      const docs = parseAllDocuments(content, { lineCounter, keepSourceTokens: true });
      for (const d of docs) throwOnErrors(d, file);
      return makeDoc(
        file,
        docs.map((d, i) => {
          const { value, lookup, orderOf } = convertDocument(d);
          return {
            value,
            positionOf: relocate(positionLookup(lookup, lineCounter)),
            orderOf,
            sourceOf: sourceLookup(lookup, lineCounter),
            docIndex: i,
          };
        }),
        embedded,
      );
    }
    case "frontmatter": {
      const fm = extractFrontmatter(content);
      if (fm === undefined) {
        throw new DocParseError("no frontmatter block found", file, 1);
      }
      const lineCounter = new LineCounter();
      const doc = parseDocument(fm.block, { lineCounter, keepSourceTokens: true });
      throwOnErrors(doc, file, fm.lineOffset);
      const { value, lookup, orderOf } = convertDocument(doc);
      const base = positionLookup(lookup, lineCounter);
      const offset: PositionOf = (path) => {
        const p = base(path);
        if (!p || p.line === undefined) return p;
        return { ...p, line: p.line + fm.lineOffset };
      };
      return makeDoc(
        file,
        [{
          value,
          positionOf: relocate(offset),
          orderOf,
        }],
        embedded,
      );
    }
  }
}

/**
 * Wrap a position lookup so an embedded document's positions land in the
 * outer file. `pin` wins over `offset` only when `offset` is absent — a
 * degraded decode reports at the containing scalar rather than at an inner
 * line number that means nothing in the outer file.
 */
function relocator(
  embedded: EmbeddedOptions | undefined,
): (base: PositionOf) => PositionOf {
  if (!embedded) return (base) => base;
  const { offset, pin } = embedded;
  return (base) => (path) => {
    if (!offset) return pin ? { ...pin } : undefined;
    const p = base(path);
    if (!p || p.line === undefined) return pin ? { ...pin } : p;
    return {
      line: offset.contentStartLine + p.line - 1,
      ...(p.column !== undefined ? { column: p.column + offset.indent } : {}),
    };
  };
}

/**
 * Locate the content of literal block scalars (`|`, `|-`) so a decoded inner
 * document's positions can be mapped back exactly. Folded (`>`) and quoted
 * scalars re-wrap or unescape their source, so inner line N is not outer line
 * N + k for any k — they get no entry and the decode degrades instead of
 * reporting a confidently wrong position.
 */
function sourceLookup(lookup: SourceNodeLookup, lineCounter: LineCounter): SourceOf {
  return (path) => {
    const found = lookup(path, { followMerges: true, resolveFinalAlias: true });
    const node = found?.node;
    if (!isScalar(node) || node.type !== "BLOCK_LITERAL") return undefined;
    const src = node.srcToken;
    if (!src || src.type !== "block-scalar") return undefined;
    // Carriage returns make the inner parser's column arithmetic diverge from
    // the outer source; do not pretend to map them.
    if (src.source.includes("\r")) return undefined;
    const lastProp = src.props[src.props.length - 1] as
      | { offset?: number; source?: string }
      | undefined;
    if (!lastProp || typeof lastProp.offset !== "number") return undefined;
    if (typeof lastProp.source !== "string") return undefined;
    const contentStart = lastProp.offset + lastProp.source.length;
    const firstContentLine = src.source.split("\n").find((line) => /[^ ]/.test(line));
    if (firstContentLine === undefined) return undefined;
    const header = src.props[0];
    if (header?.type !== "block-scalar-header") return undefined;
    const explicitIndent = /[1-9]/.exec(header.source)?.[0];
    // The parser strips parent indentation plus an explicit indicator; any
    // remaining spaces already contribute to the inner parser's columns.
    const indent = explicitIndent === undefined
      ? firstContentLine.search(/[^ ]/)
      : src.indent + Number(explicitIndent);
    return {
      contentStartLine: lineCounter.linePos(contentStart).line,
      indent,
      ...(found?.anchorRef !== undefined ? { throughAlias: true } : {}),
    };
  };
}

function throwOnErrors(doc: Document, file: string, lineOffset = 0): void {
  const err = doc.errors[0];
  if (err) {
    const line = err.linePos?.[0]?.line;
    throw new DocParseError(
      err.message.split("\n")[0] ?? err.message,
      file,
      line === undefined ? undefined : line + lineOffset,
    );
  }
}

function positionLookup(lookup: SourceNodeLookup, lineCounter: LineCounter): PositionOf {
  return (path) => {
    const found = lookup(path, { followMerges: true });
    if (!found) return undefined;
    // Content reached through an alias (or a << merge alias) reports at the
    // alias site so findings distinguish alias uses and stay consistent with
    // document order, which places aliased content where the alias is written.
    const node = found.anchorRef ?? found.node;
    if ((isScalar(node) || isCollection(node) || isAlias(node)) && node.range) {
      const pos = lineCounter.linePos(node.range[0]);
      return { line: pos.line, column: pos.col };
    }
    return undefined;
  };
}

interface LookupOptions {
  followMerges?: boolean;
  resolveFinalAlias?: boolean;
}

type SourceNodeLookup = (
  path: readonly (string | number)[],
  options?: LookupOptions,
) => { node: unknown; steps: readonly number[]; anchorRef: unknown } | undefined;

/** Convert a YAML document once and bind lookups to its anchor map. */
function convertDocument(doc: Document): {
  value: unknown;
  lookup: SourceNodeLookup;
  orderOf: OrderOf;
} {
  const docCtx: ToJSContext = {
    anchors: new Map(),
    doc,
    keep: true,
    mapAsMap: false,
    mapKeyWarned: false,
    maxAliasCount: 100,
  };
  const value: unknown = toJS(doc.contents, "", docCtx);
  const lookup = sourceNodeLookup(doc, docCtx);
  return {
    value,
    lookup,
    orderOf: (path) => lookup(path)?.steps,
  };
}

const UNPLACEABLE = Symbol("unplaceable");

interface MapIndexInfo {
  indices: Map<string, number | undefined>;
  merges: unknown[];
}

/** Find the source pair or sequence item that supplied each path step. */
function sourceNodeLookup(doc: Document, docCtx: ToJSContext): SourceNodeLookup {
  const mapInfo = new WeakMap<YAMLMap, MapIndexInfo>();
  const mergedMapIndices = new WeakMap<YAMLMap, Map<string, number | undefined>>();
  // Seed non-scalar key probes from the document conversion's anchor map (so
  // merge aliases inside complex keys stringify without throwing Unresolved
  // alias) and disable the alias limit that convertDocument already enforced.
  const conversion: ToJSContext = {
    anchors: new Map(),
    ...(docCtx.aliasResolveCache ? { aliasResolveCache: docCtx.aliasResolveCache } : {}),
    doc,
    keep: true,
    mapAsMap: false,
    mapKeyWarned: true,
    maxAliasCount: -1,
  };
  const emptyMap = new YAMLMap();
  // Alias.resolve scans yaml's resolve cache linearly, so resolve each alias once.
  const resolvedAliases = new WeakMap<Alias, unknown>();
  function resolveAlias(alias: Alias): unknown {
    if (!resolvedAliases.has(alias)) resolvedAliases.set(alias, alias.resolve(doc, conversion));
    return resolvedAliases.get(alias);
  }

  /**
   * The property name `toJS` gives a mapping key, or undefined for a merge key.
   * A merge source's keys are named the way yaml's mergeValue installs them:
   * `source.toJSON(null, ctx, Map)` keeps raw JS keys and
   * `Object.defineProperty` coerces them with `String`, so a null key is
   * `"null"` there and `""` in an ordinary mapping.
   */
  function propertyName(key: unknown, asMergeSource = false): string | undefined {
    if (isScalar(key) && typeof key.value === "string" && key.value !== "<<") {
      return key.value;
    }
    // Let yaml normalize other keys with a stand-in value. A merge key merges
    // the empty map and contributes no property of its own.
    const pair = new Pair(key, emptyMap);
    conversion.mapAsMap = asMergeSource;
    // Scalar keys never read the anchor map, so avoid cloning it per scalar key.
    if (!isScalar(key)) conversion.anchors = new Map(docCtx.anchors);
    try {
      const converted = pair.toJSON("", conversion);
      if (converted instanceof Map) {
        for (const k of converted.keys()) return String(k);
        return undefined;
      }
      return Object.keys(converted)[0];
    } finally {
      conversion.mapAsMap = false;
      // Drop probe-local entries without mutating docCtx.anchors, while keeping
      // aliasResolveCache across calls.
      conversion.anchors.clear();
      delete conversion.onCreate;
    }
  }

  function isSupportedKey(rawKey: unknown): boolean {
    const key = isAlias(rawKey) ? resolveAlias(rawKey) : rawKey;
    return (
      key === null || (isScalar(key) && (key.value === null || typeof key.value !== "object"))
    );
  }

  function mapInfoFor(map: YAMLMap): MapIndexInfo {
    let info = mapInfo.get(map);
    if (info) return info;
    const indices = new Map<string, number | undefined>();
    const merges: unknown[] = [];
    for (const [index, pair] of map.items.entries()) {
      const name = propertyName(pair.key);
      if (name === undefined) {
        merges.push(pair.value);
        continue;
      }
      // An unsupported key can still overwrite a supported key with the same
      // name. Record that winner so its value is never attributed to the old pair.
      indices.set(name, isSupportedKey(pair.key) ? index : undefined);
    }
    info = { indices, merges };
    mapInfo.set(map, info);
    return info;
  }

  function mergedIndicesFor(map: YAMLMap): Map<string, number | undefined> {
    let indices = mergedMapIndices.get(map);
    if (indices) return indices;
    indices = new Map();
    for (const [index, pair] of map.items.entries()) {
      const name = propertyName(pair.key, true);
      // mergeValue defines a property only if it is not defined yet, so the
      // first key with a given string form supplies the value.
      if (name === undefined || indices.has(name)) continue;
      indices.set(name, isSupportedKey(pair.key) ? index : undefined);
    }
    mergedMapIndices.set(map, indices);
    return indices;
  }

  /**
   * The merge source that supplies `key` to `map`, in yaml's precedence: the
   * first `<<` entry, the first source of a sequence, and a source's own keys
   * before its nested merges. `UNPLACEABLE` means a source supplies the key
   * from a pair of an unsupported kind, which ends the search: no later
   * source supplies the value.
   */
  function resolveMerged(
    map: YAMLMap,
    key: string,
    visited: Set<YAMLMap>,
  ): { value: unknown; ref: unknown } | typeof UNPLACEABLE | undefined {
    const { merges } = mapInfoFor(map);
    for (const mergeVal of merges) {
      const topRef = isAlias(mergeVal) ? mergeVal : undefined;
      const resolved = isAlias(mergeVal) ? resolveAlias(mergeVal) : mergeVal;
      const sources: { target: unknown; ref: unknown }[] = isSeq(resolved)
        ? resolved.items.map((item) => ({
            target: isAlias(item) ? resolveAlias(item) : item,
            ref: topRef ?? (isAlias(item) ? item : undefined),
          }))
        : [{ target: resolved, ref: topRef }];
      for (const { target, ref } of sources) {
        if (!isMap(target) || visited.has(target)) continue;
        visited.add(target);
        const own = mergedIndicesFor(target);
        if (own.has(key)) {
          const i = own.get(key);
          if (i === undefined) return UNPLACEABLE;
          return { value: target.items[i]?.value, ref };
        }
        const nested = resolveMerged(target, key, visited);
        if (nested === UNPLACEABLE) return UNPLACEABLE;
        if (nested) return { value: nested.value, ref: ref ?? nested.ref };
      }
    }
    return undefined;
  }

  return (path, options = {}) => {
    const { followMerges = false, resolveFinalAlias = false } = options;
    const steps: number[] = [];
    let node: unknown = doc.contents;
    let anchorRef: unknown = undefined;
    for (const key of path) {
      // Descendants take the alias's place in document order and keep their
      // order at the anchor; positionLookup uses anchorRef for the alias site.
      if (isAlias(node)) {
        anchorRef ??= node;
        node = resolveAlias(node);
      }
      if (isMap(node)) {
        if (typeof key !== "string") return undefined;
        const info = mapInfoFor(node);
        if (info.indices.has(key)) {
          const i = info.indices.get(key);
          if (i === undefined) return undefined;
          steps.push(i);
          node = node.items[i]?.value;
        } else if (followMerges && info.merges.length > 0) {
          const merged = resolveMerged(node, key, new Set([node]));
          if (!merged || merged === UNPLACEABLE) return undefined;
          anchorRef ??= merged.ref;
          node = merged.value;
        } else {
          return undefined;
        }
      } else if (isSeq(node)) {
        if (typeof key !== "number" || key < 0 || key >= node.items.length) return undefined;
        steps.push(key);
        node = node.items[key];
      } else if (isPair(node)) {
        // Items of a !!pairs sequence are Pair nodes that convert to one-key objects.
        if (typeof key !== "string") return undefined;
        if (propertyName(node.key) !== key || !isSupportedKey(node.key)) return undefined;
        steps.push(0);
        node = node.value;
      } else {
        return undefined;
      }
    }
    if (resolveFinalAlias && isAlias(node)) {
      anchorRef ??= node;
      node = resolveAlias(node);
    }
    return { node, steps, anchorRef };
  };
}

function extractFrontmatter(
  content: string,
): { block: string; lineOffset: number } | undefined {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i]?.trim();
    if (t === "---" || t === "...") {
      return { block: lines.slice(1, i).join("\n"), lineOffset: 1 };
    }
  }
  return undefined;
}
