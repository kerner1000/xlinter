import {
  type Alias,
  LineCounter,
  Pair,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isCollection,
  isPair,
  isScalar,
  isMap,
  isNode,
  isSeq,
  parseDocument,
  parseAllDocuments,
  visit,
  type Document,
  type Node,
  type Scalar,
} from "yaml";
import { toJS, type ToJSContext } from "yaml/util";
import {
  DeepNestingError,
  DocParseError,
  MultipleDocumentsError,
  type DocFormat,
} from "../rule/types.js";
import {
  makeDoc,
  type DegradeReason,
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
export type EmbeddedOptions = Embedding & (
  | { offset: EmbeddedSource }
  | { pin: { line?: number; column?: number }; degradedReason: DegradeReason }
);

const DEEP_NESTING_MESSAGE = "content is nested too deeply to parse";

function isStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /stack|recursion/i.test(error.message);
}

/**
 * Parse target content into a StructuredDoc with node→position mapping.
 * JSON is parsed with the YAML parser (JSON is a YAML subset) so positions
 * come for free and one code path serves both. `frontmatter` extracts the
 * leading `---` block of a markdown file and parses it as YAML with line
 * offsets preserved.
 *
 * `<<` merge keys are applied in every format but JSON, where `<<` is a key
 * like any other. YAML 1.2 dropped them from its schemas, but the tools that
 * read such files (Compose, GitLab CI, Helm) still merge.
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
  try {
    return parseStructuredContent(file, content, format, embedded);
  } catch (e) {
    if (isStackOverflow(e)) throw new DeepNestingError(DEEP_NESTING_MESSAGE, file);
    throw e;
  }
}

function parseStructuredContent(
  file: string,
  content: string,
  format: DocFormat,
  embedded?: EmbeddedOptions,
): StructuredDoc {
  const relocate: (base: PositionOf) => PositionOf = relocator(embedded, content);
  switch (format) {
    case "json":
    case "yaml": {
      const lineCounter = new LineCounter();
      const merge = format === "yaml";
      const doc = parseDocument(content, {
        lineCounter,
        keepSourceTokens: true,
        merge,
        prettyErrors: false,
      });
      if (merge && doc.errors.length > 0 && !embedded && startsWithOneMark(content)) {
        return parseStructured(file, content.slice(1), format);
      }
      const checked = checkDocument(doc, file, lineCounter, 0, embedded !== undefined);
      if (format === "json") {
        // Enforce actual JSON syntax: the YAML parser is laxer; re-check with JSON.parse.
        try {
          JSON.parse(content);
        } catch (e) {
          if (isStackOverflow(e)) throw e;
          throw new DocParseError(
            `invalid JSON: ${(e as Error).message}`,
            file,
          );
        }
      }
      const { value, lookup, orderOf } = convertDocument(checked, file, lineCounter, 0, embedded !== undefined);
      return makeDoc(
        file,
        [
          {
            value,
            positionOf: relocate(positionLookup(lookup, lineCounter)),
            orderOf,
            sourceOf: sourceLookup(lookup, lineCounter, embedded),
          },
        ],
        embedded,
      );
    }
    case "yaml-multi": {
      const lineCounter = new LineCounter();
      const docs = parseAllDocuments(content, {
        lineCounter,
        keepSourceTokens: true,
        merge: true,
        prettyErrors: false,
      });
      if (docs.some((d) => d.errors.length > 0) && !embedded && startsWithOneMark(content)) {
        return parseStructured(file, content.slice(1), format);
      }
      const checked = docs.map((d) => checkDocument(d, file, lineCounter, 0, embedded !== undefined));
      return makeDoc(
        file,
        checked.map((d, i) => {
          const { value, lookup, orderOf } = convertDocument(d, file, lineCounter, 0, embedded !== undefined);
          return {
            value,
            positionOf: relocate(positionLookup(lookup, lineCounter)),
            orderOf,
            sourceOf: sourceLookup(lookup, lineCounter, embedded),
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
      const doc = parseDocument(fm.block, {
        lineCounter,
        keepSourceTokens: true,
        merge: true,
        prettyErrors: false,
      });
      const checked = checkDocument(doc, file, lineCounter, fm.lineOffset, embedded !== undefined);
      const { value, lookup, orderOf } = convertDocument(
        checked,
        file,
        lineCounter,
        fm.lineOffset,
        embedded !== undefined,
      );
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
          sourceOf: sourceLookup(lookup, lineCounter, embedded, fm.lineOffset),
        }],
        embedded,
      );
    }
  }
}

/**
 * Whether a YAML file with a syntax error is parsed again without its byte order
 * mark. yaml skips the mark but counts its column, so a block sequence after it
 * looks misaligned and an error on line 1 is one column off. A file that parses
 * with the mark keeps its result: yaml ignores the indentation of a first line
 * after the mark, so `  a: 1` above `b: 2` parses only with it. A second mark is
 * data, and yaml would skip it once the first is gone.
 */
function startsWithOneMark(content: string): boolean {
  return content.startsWith("\uFEFF") && content[1] !== "\uFEFF";
}

/**
 * Map both node positions and nested block starts from the decoded string
 * into the file. The first line of the string is the carrier's first line.
 */
function fileLine(line: number, offset: EmbeddedSource): number {
  return offset.contentStartLine + line - 1;
}

function relocator(
  embedded: EmbeddedOptions | undefined,
  content: string,
): (base: PositionOf) => PositionOf {
  if (!embedded) {
    if (!content.startsWith("\uFEFF")) return (base) => base;
    // A byte order mark that starts the file is not text, and editors show
    // what follows it in column 1. The parser's offsets count it, so take it
    // off line 1. Frontmatter starts on line 2 and is never affected.
    return (base) => (path) => {
      const p = base(path);
      if (!p || p.line !== 1 || p.column === undefined) return p;
      return { ...p, column: p.column - 1 };
    };
  }
  if ("pin" in embedded) return () => () => ({ ...embedded.pin });
  const { offset } = embedded;
  return (base) => (path) => {
    const p = base(path);
    if (!p || p.line === undefined) return p;
    return {
      line: fileLine(p.line, offset),
      ...(p.column !== undefined ? { column: p.column + offset.indent } : {}),
    };
  };
}

/**
 * Locate the content of literal block scalars (`|`, `|-`) so a decoded inner
 * document's positions can be mapped back exactly. Folded (`>`) and quoted
 * scalars re-wrap or unescape their source, so inner line N is not outer line
 * N + k for any k — they get a reason instead, and the decode degrades rather
 * than report a confidently wrong position.
 */
function sourceLookup(
  lookup: SourceNodeLookup,
  lineCounter: LineCounter,
  embedded: EmbeddedOptions | undefined,
  lineOffset = 0,
): SourceOf {
  // A literal inside a pinned document cannot recover the lost file position.
  if (embedded && "pin" in embedded) return () => embedded.degradedReason;
  const offset = embedded?.offset;
  return (path) => {
    const found = lookup(path, { followMerges: true, resolveFinalAlias: true });
    if (!found) return "untraceable";
    const node = found.node;
    if (!isScalar(node) || node.type !== "BLOCK_LITERAL") return "not-literal";
    const src = node.srcToken;
    if (!src || src.type !== "block-scalar") return "unlocatable";
    // yaml normalizes a CRLF line break to "\n" in the value, so CRLF content keeps
    // its lines and columns. A lone CR stays in the value without starting a
    // line, so inner lines would no longer be outer lines.
    if (/\r(?!\n)/.test(src.source)) return "bare-cr";
    const lastProp = src.props[src.props.length - 1] as
      | { offset?: number; source?: string }
      | undefined;
    if (!lastProp || typeof lastProp.offset !== "number") return "unlocatable";
    if (typeof lastProp.source !== "string") return "unlocatable";
    const contentStart = lastProp.offset + lastProp.source.length;
    const firstContentLine = src.source.split(/\r?\n/).find((line) => /[^ ]/.test(line));
    if (firstContentLine === undefined) return "empty";
    const header = src.props[0];
    if (header?.type !== "block-scalar-header") return "unlocatable";
    const explicitIndent = /[1-9]/.exec(header.source)?.[0];
    // The parser strips parent indentation plus an explicit indicator; any
    // remaining spaces already contribute to the inner parser's columns.
    const indent = explicitIndent === undefined
      ? firstContentLine.search(/[^ ]/)
      : src.indent + Number(explicitIndent);
    const line = lineCounter.linePos(contentStart).line + lineOffset;
    return {
      contentStartLine: offset ? fileLine(line, offset) : line,
      indent: indent + (offset?.indent ?? 0),
      ...(found?.anchorRef !== undefined ? { throughAlias: true } : {}),
    };
  };
}

type MergeSources = Map<YAMLMap, Set<unknown>>;
interface CheckedDocument {
  doc: Document;
  sources: MergeSources;
}

function checkDocument(
  doc: Document,
  file: string,
  lineCounter: LineCounter,
  lineOffset = 0,
  embedded = false,
): CheckedDocument {
  const err = doc.errors[0];
  if (err) {
    // yaml catches stack overflows inside nested collection composition and
    // records them as RESOURCE_EXHAUSTION. The position depends on how much
    // call stack was free when parsing started, so omit line and column.
    if (err.code === "RESOURCE_EXHAUSTION") {
      throw new DeepNestingError(DEEP_NESTING_MESSAGE, file);
    }
    const pos = err.pos[0] >= 0 ? lineCounter.linePos(err.pos[0]) : undefined;
    // The line in the file, or in the string when the content is a decoded one.
    const contentLine = pos === undefined ? undefined : pos.line + lineOffset;
    const scope = embedded ? " of the embedded string" : "";
    // yaml reports a second document after the errors of the first one, so this
    // is the first error only when the first document is well formed. Its own
    // message names a function of the library.
    if (err.code === "MULTIPLE_DOCS") {
      throw new MultipleDocumentsError(
        "expected a single YAML document, but a second one starts" +
          (contentLine === undefined ? "" : ` at line ${contentLine}${scope}`),
        file,
        contentLine,
      );
    }
    const detail = err.message.split("\n")[0] ?? err.message;
    const location =
      contentLine === undefined || pos === undefined
        ? ""
        : ` at line ${contentLine}, column ${pos.col}${scope}`;
    throw new DocParseError(`${detail}${location}`, file, contentLine);
  }
  const sources = checkMerges(doc, (message, node) => {
    throw errorAt(message, file, lineOf(node, lineCounter, lineOffset), embedded);
  });
  return { doc, sources };
}

/**
 * An error whose message has no position of its own. A decode reports it at the
 * carrier, so only the message can name the line in the embedded string.
 */
function errorAt(
  message: string,
  file: string,
  line: number | undefined,
  embedded: boolean,
): DocParseError {
  const where = embedded && line !== undefined ? ` at line ${line} of the embedded string` : "";
  return new DocParseError(`${message}${where}`, file, line);
}

function lineOf(node: Node, lineCounter: LineCounter, lineOffset: number): number | undefined {
  const start = node.range?.[0];
  return start === undefined ? undefined : lineCounter.linePos(start).line + lineOffset;
}

/** Most merges one document may expand to; see `checkMerges`. */
const MAX_MERGES = 100_000;

/**
 * Reject the merges that yaml's conversion cannot survive. yaml throws a plain
 * error without a position when a merge source is not a mapping, and overflows
 * the stack when a mapping merges one that contains it. It also converts a
 * source again for every merge, outside its alias limit, so mappings that each
 * merge the previous one twice double the work per level.
 */
function checkMerges(doc: Document, fail: (message: string, node: Node) => never): MergeSources {
  const sources: MergeSources = new Map();
  const ctx: ToJSContext = {
    anchors: new Map(),
    doc,
    keep: true,
    mapAsMap: false,
    mapKeyWarned: true,
    maxAliasCount: -1,
  };
  const emptyMap = new YAMLMap();
  // yaml decides what a merge key is: merging an empty map adds no property.
  const isMergeKey = (key: unknown): key is Scalar =>
    isScalar(key) &&
    (key.value === "<<" || typeof key.value === "symbol") &&
    Object.keys(new Pair(key, emptyMap).toJSON("", ctx)).length === 0;

  const counted = new Map<unknown, number>();
  const merging = new Set<YAMLMap>();

  /** How many merges converting `node` performs. */
  function countMerges(node: unknown): number {
    if (isPair(node)) return countMerges(node.key) + countMerges(node.value);
    if (!isMap(node) && !isSeq(node)) return 0;
    const known = counted.get(node);
    if (known !== undefined) return known;
    // !!omap converts its pairs itself and does not merge.
    const merges = isMap(node) || node.toJSON === YAMLSeq.prototype.toJSON;
    let count = 0;
    for (const item of node.items) {
      if (merges && isPair(item) && isMergeKey(item.key)) {
        if (isMap(node)) merging.add(node);
        count += countSources(item.key, item.value);
      } else {
        count += countMerges(item);
      }
      if (count > MAX_MERGES) {
        const at = isPair(item) ? item.key : item;
        fail(
          `merge keys (<<) expand to more than ${MAX_MERGES} merges`,
          isNode(at) ? at : node,
        );
      }
    }
    counted.set(node, count);
    return count;
  }

  function countSources(key: Scalar, value: unknown): number {
    const list = isAlias(value) ? value.resolve(doc, ctx) : value;
    let count = 0;
    for (const item of isSeq(list) ? list.items : [value]) {
      const source = isAlias(item) ? item.resolve(doc, ctx) : item;
      const at = isNode(item) ? item : key;
      if (isAlias(item) && source === undefined) {
        fail(`merge key (<<) uses alias *${item.source}, which has no anchor before it`, at);
      }
      if (!isMap(source)) {
        fail("the value of a merge key (<<) must be a mapping or a list of mappings", at);
      }
      // Aliases only point backwards, so only a mapping that is still open
      // around the merge key can lead back to it.
      if (key.range && source.range && key.range[0] >= source.range[0] && key.range[0] < source.range[1]) {
        fail("a merge key (<<) merges a mapping that contains it", at);
      }
      const nested = countMerges(source);
      if (merging.has(source) && source.toJSON === YAMLMap.prototype.toJSON && !sources.has(source)) {
        const keys = new Set<unknown>();
        for (const pair of source.items) {
          const own = isAlias(pair.key) ? pair.key.resolve(doc, ctx) : pair.key;
          if (isScalar(own)) keys.add(own.value);
        }
        sources.set(source, keys);
      }
      count += 1 + nested;
    }
    return count;
  }

  countMerges(doc.contents);
  return sources;
}

/**
 * yaml converts a merge source to a Map before copying it into an object.
 * A numeric or boolean key and its string spelling occupy separate slots
 * there. If only one is explicit, drop the inherited slot before the first
 * one wins on conversion to an object. Keep collisions between two explicit
 * keys in their original order.
 */
function preferOwnKeys(entries: Map<unknown, unknown>, own: Set<unknown>): void {
  for (const key of entries.keys()) {
    if (typeof key !== "number" && typeof key !== "boolean") continue;
    const name = String(key);
    if (own.has(key) !== own.has(name)) entries.delete(own.has(key) ? name : key);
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

/**
 * Convert a YAML document once and bind lookups to its anchor map. yaml rejects some content only
 * here, such as an alias without an anchor or too many aliases, with an error that names neither
 * the file nor a position.
 */
function convertDocument(
  { doc, sources }: CheckedDocument,
  file: string,
  lineCounter: LineCounter,
  lineOffset = 0,
  embedded = false,
): {
  value: unknown;
  lookup: SourceNodeLookup;
  orderOf: OrderOf;
} {
  const docCtx: ToJSContext = {
    anchors: new Map(),
    doc,
    keep: true,
    mapAsMap: false,
    // Only silences yaml's warning about collection keys, which advises an option xlinter lacks.
    mapKeyWarned: true,
    maxAliasCount: 100,
  };
  // Only forced Map conversions need this. Leave the parsed keys intact so
  // aliases to scalar keys still resolve to their original values.
  for (const [source, own] of sources) {
    const convert = source.toJSON.bind(source);
    source.toJSON = (arg, ctx, Type) => {
      const result = convert(arg, ctx, Type);
      if (result instanceof Map) preferOwnKeys(result, own);
      return result;
    };
  }
  let value: unknown;
  try {
    value = toJS(doc.contents, "", docCtx);
  } catch (e) {
    if (isStackOverflow(e)) throw e;
    const alias = findUnresolvedAlias(doc, docCtx);
    if (!alias) throw new DocParseError((e as Error).message, file);
    throw errorAt(
      `alias *${alias.source} has no anchor before it`,
      file,
      lineOf(alias, lineCounter, lineOffset),
      embedded,
    );
  }
  const lookup = sourceNodeLookup(doc, docCtx, sources);
  return {
    value,
    lookup,
    orderOf: (path) => lookup(path)?.steps,
  };
}

function findUnresolvedAlias(doc: Document, ctx: ToJSContext): Alias | undefined {
  let found: Alias | undefined;
  visit(doc, {
    Alias(_key, alias) {
      if (alias.resolve(doc, ctx) !== undefined) return undefined;
      found = alias;
      return visit.BREAK;
    },
  });
  return found;
}

const MERGE_KEY = Symbol("merge key");
const UNPLACEABLE = Symbol("unplaceable");
const UNCERTAIN_PROPERTY = Symbol("uncertain property name");

type MergedSource = { value: unknown; ref: Alias | undefined } | typeof UNPLACEABLE;
type NamedMergeEntries = Map<string | typeof UNCERTAIN_PROPERTY, MergedSource>;

interface MapIndexInfo {
  indices: Map<string, number | undefined>;
  merges: unknown[];
}

/** Find the source pair or sequence item that supplied each path step. */
function sourceNodeLookup(doc: Document, docCtx: ToJSContext, sources: MergeSources): SourceNodeLookup {
  const mapInfo = new WeakMap<YAMLMap, MapIndexInfo>();
  const rawMergeEntries = new WeakMap<YAMLMap, Map<unknown, MergedSource>>();
  const namedMergeEntries = new WeakMap<YAMLMap, NamedMergeEntries>();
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

  const enclosingAnchorReads = new WeakMap<object, boolean>();
  function readsEnclosingAnchor(node: unknown): boolean {
    if (!isAlias(node) && !isCollection(node)) return false;
    const cached = enclosingAnchorReads.get(node);
    if (cached !== undefined) return cached;
    let found = false;
    visit(node, {
      Alias(_key, alias) {
        const anchor = resolveAlias(alias);
        if (!isCollection(anchor)) return;
        // An earlier anchor that still encloses the alias can be partly built
        // when yaml uses the key. Follow completed anchors too, since their
        // contents can refer to an enclosing collection.
        if (
          !anchor.range || !alias.range || alias.range[0] < anchor.range[1] ||
          readsEnclosingAnchor(anchor)
        ) {
          found = true;
          return visit.BREAK;
        }
      },
    });
    enclosingAnchorReads.set(node, found);
    return found;
  }

  function withProbeContext<T>(readAnchors: boolean, read: () => T): T {
    if (readAnchors) conversion.anchors = new Map(docCtx.anchors);
    try {
      return read();
    } finally {
      // Drop probe-local entries without mutating docCtx.anchors, while keeping
      // aliasResolveCache across calls.
      conversion.anchors.clear();
      delete conversion.onCreate;
    }
  }

  function probeKey(key: unknown, mode: "property" | "merge-source"): unknown {
    if (isScalar(key) && typeof key.value === "string" && key.value !== "<<") {
      return key.value;
    }
    // A stand-in value lets yaml recognize merges without applying them. Scalar
    // keys never read the anchor map, so they can skip cloning it.
    return withProbeContext(!isScalar(key), () => {
      const pair = new Pair(key, emptyMap);
      if (mode === "property") return Object.keys(pair.toJSON("", conversion))[0] ?? MERGE_KEY;

      // yaml forces only the source map to be a Map. Setting mapAsMap in the
      // conversion context would also change the type of a collection key.
      const source = new YAMLMap();
      source.items.push(pair);
      const converted: Map<unknown, unknown> = source.toJSON("", conversion, Map);
      const first = converted.keys().next();
      return first.done ? MERGE_KEY : first.value;
    });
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
      const name = probeKey(pair.key, "property");
      if (typeof name !== "string") {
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

  function* mergeSources(value: unknown): Iterable<{ map: YAMLMap; ref: Alias | undefined }> {
    const outerAlias = isAlias(value) ? value : undefined;
    const resolved = outerAlias ? resolveAlias(outerAlias) : value;
    for (const source of isSeq(resolved) ? resolved.items : [resolved]) {
      const alias = isAlias(source) ? source : undefined;
      const map = alias ? resolveAlias(alias) : source;
      if (isMap(map)) yield { map, ref: outerAlias ?? alias };
    }
  }

  function rawEntriesFor(map: YAMLMap): Map<unknown, MergedSource> {
    const cached = rawMergeEntries.get(map);
    if (cached) return cached;
    const entries = new Map<unknown, MergedSource>();
    const own = sources.get(map);
    if (!own && map.toJSON !== YAMLMap.prototype.toJSON) {
      // Tags such as !!set can override the forced Map conversion. The emitted
      // entries still take precedence, but do not necessarily come from pairs.
      if (readsEnclosingAnchor(map)) {
        entries.set(UNCERTAIN_PROPERTY, UNPLACEABLE);
      } else {
        withProbeContext(true, () => {
          const converted: Iterable<[unknown, unknown]> = map.toJSON(null, conversion, Map);
          for (const [key] of converted) entries.set(key, UNPLACEABLE);
        });
      }
      rawMergeEntries.set(map, entries);
      return entries;
    }

    // yaml builds each merge source in written order. An own pair replaces
    // the value for the same raw key, retaining its slot in the Map. A nested
    // merge only fills slots that are vacant at that point.
    for (const pair of map.items) {
      if (readsEnclosingAnchor(pair.key)) {
        entries.set(UNCERTAIN_PROPERTY, UNPLACEABLE);
        continue;
      }
      const key = probeKey(pair.key, "merge-source");
      if (key !== MERGE_KEY) {
        const source = isSupportedKey(pair.key) ? { value: pair.value, ref: undefined } : UNPLACEABLE;
        entries.set(key, source);
        continue;
      }
      for (const { map: nested, ref } of mergeSources(pair.value)) {
        for (const [rawKey, source] of rawEntriesFor(nested)) {
          if (entries.has(rawKey)) continue;
          entries.set(rawKey, source === UNPLACEABLE ? source : { ...source, ref: ref ?? source.ref });
        }
      }
    }
    if (own) preferOwnKeys(entries, own);
    rawMergeEntries.set(map, entries);
    return entries;
  }

  function namedEntriesFor(map: YAMLMap): NamedMergeEntries {
    const cached = namedMergeEntries.get(map);
    if (cached) return cached;
    const entries: NamedMergeEntries = new Map();
    // Only the merge into an object coerces raw keys to property names.
    // Symbols remain symbol properties, which string selectors cannot match.
    for (const [rawKey, source] of rawEntriesFor(map)) {
      // A key coerced while an anchor was still being built could claim any
      // property that the preceding entries have not already supplied.
      if (rawKey === UNCERTAIN_PROPERTY) {
        entries.set(rawKey, UNPLACEABLE);
        break;
      }
      if (typeof rawKey === "symbol") continue;
      const name = String(rawKey);
      if (!entries.has(name)) entries.set(name, source);
    }
    namedMergeEntries.set(map, entries);
    return entries;
  }

  function resolveMerged(merges: readonly unknown[], key: string): MergedSource | undefined {
    for (const merge of merges) {
      for (const { map, ref } of mergeSources(merge)) {
        const entries = namedEntriesFor(map);
        const source = entries.get(key) ?? entries.get(UNCERTAIN_PROPERTY);
        // An unsupported or uncertain winner ends the lookup. A later
        // source cannot establish where this property was supplied.
        if (source === UNPLACEABLE) return source;
        if (source) return { ...source, ref: ref ?? source.ref };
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
          const merged = resolveMerged(info.merges, key);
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
        if (probeKey(node.key, "property") !== key || !isSupportedKey(node.key)) return undefined;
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

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*\r?$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*\r?$/;

function extractFrontmatter(
  content: string,
): { block: string; lineOffset: number } | undefined {
  const lines = content.split("\n");
  if (!FRONTMATTER_OPEN.test(lines[0] ?? "")) return undefined;
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_CLOSE.test(lines[i] ?? "")) {
      // The line break before the closing delimiter is not part of the block.
      // Splitting on "\n" leaves a CRLF break's "\r" behind; drop it as well.
      const block = lines.slice(1, i).join("\n").replace(/\r$/, "");
      return { block, lineOffset: 1 };
    }
  }
  return undefined;
}
