import {
  LineCounter,
  isAlias,
  isCollection,
  isScalar,
  isMap,
  isSeq,
  parseDocument,
  parseAllDocuments,
  type Document,
} from "yaml";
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
      return makeDoc(
        file,
        [
          {
            value: doc.toJS(),
            positionOf: relocate(positionLookup(doc, lineCounter)),
            orderOf: orderLookup(doc),
            ...(format === "yaml" ? { sourceOf: sourceLookup(doc, lineCounter) } : {}),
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
        docs.map((d, i) => ({
          value: d.toJS(),
          positionOf: relocate(positionLookup(d, lineCounter)),
          orderOf: orderLookup(d),
          sourceOf: sourceLookup(d, lineCounter),
          docIndex: i,
        })),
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
      const base = positionLookup(doc, lineCounter);
      const offset: PositionOf = (path) => {
        const p = base(path);
        if (!p || p.line === undefined) return p;
        return { ...p, line: p.line + fm.lineOffset };
      };
      return makeDoc(
        file,
        [{ value: doc.toJS(), positionOf: relocate(offset), orderOf: orderLookup(doc) }],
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
function sourceLookup(doc: Document, lineCounter: LineCounter): SourceOf {
  return (path) => {
    let node: unknown = doc.contents;
    for (const key of path) {
      if (isMap(node)) {
        if (typeof key === "number") return undefined;
        node = node.get(key, true);
      } else if (isSeq(node)) {
        if (typeof key !== "number") return undefined;
        node = node.get(key, true);
      } else {
        return undefined;
      }
    }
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
    return { contentStartLine: lineCounter.linePos(contentStart).line, indent };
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

function positionLookup(doc: Document, lineCounter: LineCounter): PositionOf {
  return (path) => {
    let node: unknown = doc.contents;
    for (const key of path) {
      if (isMap(node)) {
        if (typeof key === "number") return undefined;
        node = node.get(key, true);
      } else if (isSeq(node)) {
        if (typeof key !== "number") return undefined;
        node = node.get(key, true);
      } else {
        return undefined;
      }
    }
    if ((isScalar(node) || isCollection(node)) && node.range) {
      const pos = lineCounter.linePos(node.range[0]);
      return { line: pos.line, column: pos.col };
    }
    return undefined;
  };
}

/**
 * Where each step of a path sits in the source. `toJS` builds the plain values
 * nodes wrap, and JS objects list integer-like keys first, so the order has to
 * come from the parser's own pairs. A pair is matched by the key `toJS` gives
 * it, which for a scalar key is "" for null and `String(value)` otherwise
 * (`stringifyKey` in yaml's addPairToJSMap). An alias resolves to its anchored
 * node only for the steps below it, so content reached through an alias is
 * ordered where the alias is written and keeps the order written at the
 * anchor. Keys merged in by `<<` under YAML 1.1 have no pair of their own, and
 * keys `toJS` turns into objects (collections, YAML 1.1 timestamps) stringify
 * through the library's internals: both give undefined.
 */
function orderLookup(doc: Document): OrderOf {
  return (path) => {
    const steps: number[] = [];
    let node: unknown = doc.contents;
    for (const key of path) {
      if (isAlias(node)) node = node.resolve(doc);
      if (isMap(node)) {
        if (typeof key !== "string") return undefined;
        // `toJS` keeps the value of the last pair whose key stringifies alike,
        // so the node holds that pair's value.
        const i = node.items.findLastIndex((pair) => jsKey(doc, pair.key) === key);
        if (i < 0) return undefined;
        steps.push(i);
        node = node.items[i]?.value;
      } else if (isSeq(node)) {
        if (typeof key !== "number" || key < 0 || key >= node.items.length) return undefined;
        steps.push(key);
        node = node.items[key];
      } else {
        return undefined;
      }
    }
    return steps;
  };
}

function jsKey(doc: Document, key: unknown): string | undefined {
  const resolved = isAlias(key) ? key.resolve(doc) : key;
  if (resolved === null) return "";
  if (!isScalar(resolved)) return undefined;
  const value: unknown = resolved.value;
  if (value === null) return "";
  // An object is a YAML 1.1 timestamp or binary; a symbol is the 1.1 merge key.
  return typeof value === "object" || typeof value === "symbol" ? undefined : String(value);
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
