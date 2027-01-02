import { DeepNestingError, MultipleDocumentsError, type Locator } from "../rule/types.js";
import {
  parseSelector,
  type FilterConjunct,
  type Segment,
} from "../selector/jsonpath.js";
import { parseStructured } from "./parse.js";

/**
 * A node in a parsed structured document. Wraps the plain JS value plus enough
 * position data to produce a precise Locator. `select()` is node-relative
 * (re-roots `$` at this node) — the semantics the node-table rule type
 * depends on. `path` is the structural address within its document; it names
 * mapping keys, so it says nothing about where they are written. `order` does.
 */
export interface DocNode {
  readonly value: unknown;
  readonly locator: Locator;
  /** Structural address within the document, e.g. ["groups", 0, "rules", 2]. */
  readonly path: readonly (string | number)[];
  /**
   * Where the node is written in its file, compared element-wise with a
   * prefix sorting first: the document's index, then the index of the mapping
   * pair or sequence item each step of `path` goes through in the source. A
   * decoded document's keys start with its carrier's key. Undefined when the
   * node has no place of its own in the source: some step of `path` goes
   * through a key merged in by `<<` or a mapping key that `toJS`
   * turns into an object (a collection, a YAML 1.1 timestamp or binary value),
   * or the node is in a decoded document whose carrier has no `order`.
   */
  readonly order: readonly number[] | undefined;
  get(key: string | number): DocNode | undefined;
  select(path: string): DocNode[];
  /**
   * Embedded-document lens: this node's string value parsed as its own
   * document. Never throws — every failure mode is a value the caller reports,
   * because a throw here would abort the whole rule invocation and leave the
   * remaining targets unlinted.
   */
  decode(format: EmbeddedFormat): DecodeResult;
}

/** Formats an embedded string may be decoded as. Deliberately one member. */
export type EmbeddedFormat = "yaml";

/**
 * Where a block scalar's content begins in the *outer* file, so inner
 * positions can be mapped back onto it. Only literal blocks (`|`, `|-`)
 * preserve their source line-for-line; see `DegradeReason` for the rest.
 */
export interface EmbeddedSource {
  /** 1-based line of the block scalar's first content line. */
  contentStartLine: number;
  /** Columns of indentation stripped from every content line. */
  indent: number;
  /**
   * The block was reached through an alias, so its lines are where the anchor
   * writes it while its order is the alias's place.
   */
  throughAlias?: boolean;
}

/**
 * Why a decoded document's positions could not be mapped onto the outer file:
 * - `not-literal`: the carrier is a folded, quoted or plain scalar, whose
 *   source is re-wrapped or unescaped rather than kept line for line.
 * - `untraceable`: the carrier's path has no single place in the source (a key
 *   on it is a collection, a YAML 1.1 timestamp or binary value, or a merge
 *   supplies it ambiguously).
 * - `bare-cr`: the block contains a carriage return that does not end a CRLF
 *   line break, so its lines are not the outer file's lines.
 * - `empty`: the block has no content lines to map.
 * - `unlocatable`: the parser did not record the block's source.
 */
export type DegradeReason =
  | "not-literal"
  | "untraceable"
  | "bare-cr"
  | "empty"
  | "unlocatable";

/** Where a carrier's content is written, or why that cannot be known. */
export type SourceOf = (
  path: readonly (string | number)[],
) => EmbeddedSource | DegradeReason;

export type DecodeResult =
  | {
      ok: true;
      doc: StructuredDoc;
      /** Inner positions map exactly onto the outer file. */
      degraded: false;
    }
  | {
      ok: true;
      doc: StructuredDoc;
      /**
       * Inner positions could not be mapped. Findings use the position of
       * the first carrier that degraded, when available.
       */
      degraded: true;
      degradedReason: DegradeReason;
    }
  | { ok: false; reason: "not-a-string"; found: string }
  | { ok: false; reason: "parse-error"; message: string };

export interface StructuredDoc {
  /** Root nodes — one per document (multi-doc YAML yields several). */
  readonly roots: readonly DocNode[];
  /** Select across all documents. */
  select(path: string): DocNode[];
}

/** Position lookup the parser provides per document. */
export type PositionOf = (path: readonly (string | number)[]) => {
  line?: number;
  column?: number;
} | undefined;

/**
 * Source-order lookup the parser provides per document: the index of the
 * mapping pair or sequence item each step of `path` goes through, or undefined
 * when some step has no pair or item of its own in the source.
 */
export type OrderOf = (path: readonly (string | number)[]) => readonly number[] | undefined;

/** Where a decoded document sits in the file it was decoded out of. */
export interface Embedding {
  /** Outer docPath of the carrier scalar. */
  embeddedIn: string;
  /** Document containing the carrier in a multi-document file. */
  carrierDocIndex?: number | undefined;
  /** The carrier's `DocNode.order`; undefined when the carrier has none. */
  orderPrefix: readonly number[] | undefined;
  /** Lines come from somewhere other than the place `orderPrefix` names. */
  linesApartFromOrder?: boolean;
}

/** Per-document context shared by every node built from it. */
interface DocContext {
  file: string;
  positionOf: PositionOf;
  orderOf: OrderOf;
  /**
   * Order key of whatever holds this document: empty for a file's own
   * documents, the carrier's key for a decoded one, undefined when unknown.
   */
  orderPrefix: readonly number[] | undefined;
  sourceOf?: SourceOf | undefined;
  docIndex?: number | undefined;
  /**
   * Outer docPath of the scalar this document was decoded out of. Present
   * only on decoded documents; stamped onto every finding they produce.
   */
  embeddedIn?: string | undefined;
  carrierDocIndex?: number | undefined;
  linesApartFromOrder?: boolean | undefined;
}

// Keep the carrier's document separate from the decoded node's public locator.
const carrierDocIndices = new WeakMap<DocNode, number>();

export function carrierDocIndex(node: DocNode): number | undefined {
  return carrierDocIndices.get(node);
}

/**
 * Nodes whose line is not where their order places them: content decoded
 * from a literal block reached through an alias keeps the anchor's exact
 * lines but orders at the alias. Kept here rather than on DocNode, which is
 * public API.
 */
const linesApartFromOrder = new WeakSet<DocNode>();

/** False when a node's line does not show where document order places it. */
export function lineFollowsOrder(node: DocNode): boolean {
  return !linesApartFromOrder.has(node);
}

/**
 * Failed decodes whose string is well-formed YAML with a second document.
 * Kept here rather than on DecodeResult, which is public API through DocNode.
 */
const secondDocumentFailures = new WeakSet<DecodeResult>();

/** True when a decode failed because its string holds more than one document. */
export function failedOnSecondDocument(result: DecodeResult): boolean {
  return secondDocumentFailures.has(result);
}

/**
 * Failed decodes whose string exhausted the parser's call stack.
 * Kept here rather than on DecodeResult, which is public API through DocNode.
 */
const deepNestingFailures = new WeakSet<DecodeResult>();

/** True when a decode failed because its string is nested too deeply to parse. */
export function failedOnDeepNesting(result: DecodeResult): boolean {
  return deepNestingFailures.has(result);
}

export function makeDoc(
  file: string,
  docs: readonly {
    value: unknown;
    positionOf: PositionOf;
    orderOf: OrderOf;
    sourceOf?: SourceOf;
    docIndex?: number;
  }[],
  embedding?: Embedding,
): StructuredDoc {
  const roots = docs.map((d) =>
    makeNode(d.value, [], {
      file,
      positionOf: d.positionOf,
      orderOf: d.orderOf,
      orderPrefix: embedding ? embedding.orderPrefix : [],
      sourceOf: d.sourceOf,
      docIndex: d.docIndex,
      embeddedIn: embedding?.embeddedIn,
      carrierDocIndex: embedding?.carrierDocIndex,
      linesApartFromOrder: embedding?.linesApartFromOrder,
    }),
  );
  return {
    roots,
    select(path: string): DocNode[] {
      return roots.flatMap((r) => r.select(path));
    },
  };
}

function makeNode(
  value: unknown,
  path: readonly (string | number)[],
  ctx: DocContext,
): DocNode {
  const pos = ctx.positionOf(path);
  const locator: Locator = { file: ctx.file, docPath: renderDocPath(path) };
  if (pos?.line !== undefined) locator.line = pos.line;
  if (pos?.column !== undefined) locator.column = pos.column;
  if (ctx.docIndex !== undefined) locator.docIndex = ctx.docIndex;
  if (ctx.embeddedIn !== undefined) locator.embeddedIn = ctx.embeddedIn;
  // Computed on first read: only nodes an order constraint compares pay for
  // the walk through the parser's tree.
  let order: { key: readonly number[] | undefined } | undefined;
  const node: DocNode = {
    value,
    locator,
    path,
    get order(): readonly number[] | undefined {
      order ??= { key: orderKey(path, ctx) };
      return order.key;
    },
    get(key: string | number): DocNode | undefined {
      if (value === null || typeof value !== "object") return undefined;
      let child: unknown;
      let childKey = key;
      if (Array.isArray(value)) {
        if (typeof key !== "number") return undefined;
        childKey = key < 0 ? value.length + key : key;
        child = value[childKey];
      } else {
        if (typeof key !== "string") return undefined;
        // Only keys the mapping has: `constructor`, `toString` and the rest of
        // Object.prototype are not keys of every document.
        if (!Object.hasOwn(value, key)) return undefined;
        child = (value as Record<string, unknown>)[key];
      }
      if (child === undefined) return undefined;
      return makeNode(child, [...path, childKey], ctx);
    },
    select(selector: string): DocNode[] {
      const segments = parseSelector(selector);
      return evaluate(node, segments);
    },
    decode(format: EmbeddedFormat): DecodeResult {
      if (typeof value !== "string") {
        return { ok: false, reason: "not-a-string", found: typeName(value) };
      }
      const located = ctx.sourceOf?.(path) ?? "unlocatable";
      const source = typeof located === "string" ? undefined : located;
      try {
        const inner = parseStructured(ctx.file, value, format, {
          embeddedIn: locator.docPath ?? "$",
          carrierDocIndex: locator.docIndex,
          orderPrefix: node.order,
          ...(source?.throughAlias || ctx.linesApartFromOrder
            ? { linesApartFromOrder: true }
            : {}),
          // The carrier's locator already includes any inherited pin.
          ...(typeof located === "string"
            ? {
                degradedReason: located,
                pin: {
                  ...(locator.line !== undefined ? { line: locator.line } : {}),
                  ...(locator.column !== undefined ? { column: locator.column } : {}),
                },
              }
            : { offset: located }),
        });
        return typeof located === "string"
          ? { ok: true, doc: inner, degraded: true, degradedReason: located }
          : { ok: true, doc: inner, degraded: false };
      } catch (e) {
        const failure: DecodeResult = {
          ok: false,
          reason: "parse-error",
          message: e instanceof Error ? e.message : String(e),
        };
        if (e instanceof MultipleDocumentsError) secondDocumentFailures.add(failure);
        if (e instanceof DeepNestingError) deepNestingFailures.add(failure);
        return failure;
      }
    },
  };
  if (ctx.linesApartFromOrder) linesApartFromOrder.add(node);
  if (ctx.carrierDocIndex !== undefined) carrierDocIndices.set(node, ctx.carrierDocIndex);
  return node;
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function children(node: DocNode): DocNode[] {
  const v = node.value;
  const out: DocNode[] = [];
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const child = node.get(i);
      if (child) out.push(child);
    }
  } else if (v !== null && typeof v === "object") {
    for (const k of Object.keys(v)) {
      const child = node.get(k);
      if (child) out.push(child);
    }
  }
  return out;
}

function conjunctHolds(child: DocNode, c: FilterConjunct): boolean {
  let target: DocNode | undefined = child;
  for (const member of c.members) {
    target = target?.get(member);
  }
  if (c.op === undefined) return target !== undefined;
  if (c.op === "==") {
    if (target === undefined) return false;
    return literalEquals(target.value, c.literal);
  }
  // "!=": RFC semantics — Nothing != value is true.
  if (target === undefined) return true;
  return !literalEquals(target.value, c.literal);
}

function literalEquals(value: unknown, literal: string | number | undefined): boolean {
  if (typeof literal === "number") {
    return typeof value === "number" && value === literal;
  }
  return typeof value === "string" && value === literal;
}

function evaluate(root: DocNode, segments: readonly Segment[]): DocNode[] {
  let current: DocNode[] = [root];
  for (const seg of segments) {
    const next: DocNode[] = [];
    for (const node of current) {
      if (seg.kind === "wildcard") {
        for (const child of children(node)) {
          next.push(child);
        }
      } else if (seg.kind === "filter") {
        for (const child of children(node)) {
          if (seg.conjuncts.every((c) => conjunctHolds(child, c))) {
            next.push(child);
          }
        }
      } else if (seg.kind === "key") {
        const child = node.get(seg.key);
        if (child) next.push(child);
      } else {
        const child = node.get(seg.index);
        if (child) next.push(child);
      }
    }
    current = next;
  }
  return current;
}

function orderKey(
  path: readonly (string | number)[],
  ctx: DocContext,
): readonly number[] | undefined {
  if (ctx.orderPrefix === undefined) return undefined;
  const steps = ctx.orderOf(path);
  if (steps === undefined) return undefined;
  return [...ctx.orderPrefix, ctx.docIndex ?? 0, ...steps];
}

/**
 * Document order of two nodes from the same file: negative when `a` is
 * written first, zero for the same node, positive otherwise. A node precedes
 * its own descendants. Undefined when either node has no `order`.
 */
export function compareDocOrder(a: DocNode, b: DocNode): number | undefined {
  const x = a.order;
  const y = b.order;
  if (x === undefined || y === undefined) return undefined;
  const len = Math.min(x.length, y.length);
  for (let i = 0; i < len; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * Render a path as a selector. A key with both quote characters or a backslash
 * has no selector spelling, so its text cannot be parsed back.
 */
function renderDocPath(path: readonly (string | number)[]): string {
  let out = "$";
  for (const p of path) {
    if (typeof p === "number") out += `[${p}]`;
    else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p)) out += `.${p}`;
    else out += p.includes("'") && !p.includes('"') ? `["${p}"]` : `['${p}']`;
  }
  return out;
}
