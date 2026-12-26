import path from "node:path";
import { z } from "zod";
import ignoreFactory from "ignore";
import { lint as lintMarkdown } from "markdownlint/sync";
import type { MicromarkToken } from "markdownlint";
import { defineRule } from "../../rule/define.js";
import { reportPrerequisite } from "../../rule/prerequisite.js";
import { readTextOrReport } from "../shared/read-doc.js";

const options = z.strictObject({
  /** Root-relative path of the index file (e.g. "docs/rules/README.md"). */
  index: z.string().min(1),
  /** Which files (root-relative, gitignore-pattern syntax) must be indexed. */
  scope: z.strictObject({
    include: z.array(z.string()).min(1),
    exclude: z.array(z.string()).default([]),
  }),
  direction: z.enum(["both", "files-to-index", "index-to-files"]).default("both"),
});

const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

interface ExtractedLink {
  destination: string;
  line: number;
}

export const indexCompletenessRule = defineRule<z.infer<typeof options>>({
  type: "index-completeness",
  meta: {
    summary: "An index file and its directory's contents stay a bidirectional map",
    docs: new URL("../../../docs/rules/index-completeness.md", import.meta.url),
    defaultSeverity: "error",
    remediation:
      "Add the missing index row, or remove/fix the dead index link, in the same change as the file addition/removal.",
    optionsSchema: options,
  },
  async check(ctx) {
    const { index, scope, direction } = ctx.options;
    const inScope = ignoreFactory().add(scope.include);
    const excluded = ignoreFactory().add(scope.exclude);
    const isInScope = (rel: string): boolean =>
      rel !== index && inScope.ignores(rel) && !excluded.ignores(rel);
    const scoped = ctx.targets
      .map((t) => t.relPath)
      .filter(isInScope);

    // With index-to-files, only the index itself is checked, so no page depends on it.
    const dependents = direction === "index-to-files" ? [] : scoped;
    const indexTarget = ctx.targets.find((t) => t.relPath === index);
    if (!indexTarget) {
      reportPrerequisite(ctx, dependents, {
        kind: "absence",
        message: `index file ${index} not found among the instance's targets`,
        locator: { file: index },
        expected: index,
        found: "missing",
      });
      return;
    }

    const indexDir = path.posix.dirname(index);
    const text = await readTextOrReport(ctx, indexTarget, dependents);
    if (text === undefined) return;
    const linked = new Set<string>();
    const linkLines = new Map<string, number>();
    for (const { destination, line } of extractMarkdownLinks(index, text)) {
      // Separate URI components first so encoded '?' and '#' stay part of the filename.
      const [raw] = destination.split(/[?#]/, 1);
      if (!raw || URI_SCHEME.test(raw) || raw.startsWith("/")) continue;
      const resolved = path.posix.join(indexDir, decodeLinkPath(raw));
      // Skip paths outside or at the root (".", "./", "..", "../...") that ignore() rejects.
      if (!ignoreFactory.isPathValid(resolved)) continue;
      linked.add(resolved);
      if (!linkLines.has(resolved)) linkLines.set(resolved, line);
    }

    if (direction !== "index-to-files") {
      for (const rel of scoped) {
        if (!linked.has(rel)) {
          ctx.report({
            kind: "absence",
            message: `${rel} is not linked from ${index}`,
            locator: { file: rel },
            expected: `a link in ${index}`,
            found: "no link",
          });
        }
      }
    }

    if (direction !== "files-to-index") {
      const scopedSet = new Set(scoped);
      for (const resolved of linked) {
        // Only judge links that point into the index's scope; foreign links are
        // out of this rule's jurisdiction.
        if (!isInScope(resolved)) continue;
        if (!scopedSet.has(resolved)) {
          // Keep decoded control characters out of the diagnostic text.
          const displayPath = resolved.replace(/\p{Cc}/gu, encodeURIComponent);
          ctx.report({
            kind: "mismatch",
            message: `${index} links to ${displayPath}, which does not exist`,
            locator: { file: index, ...(linkLines.has(resolved) ? { line: linkLines.get(resolved)! } : {}) },
            expected: `${displayPath} to exist`,
            found: "dead link",
          });
        }
      }
    }
  },
});

function decodeLinkPath(raw: string): string {
  try {
    // Protect the percent sign of encoded separators so decoding cannot add path segments.
    return decodeURIComponent(raw.replace(/%(2f|5c)/gi, "%25$1"));
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return raw;
  }
}

function extractMarkdownLinks(name: string, text: string): ExtractedLink[] {
  const results: ExtractedLink[] = [];
  lintMarkdown({
    strings: { [name]: text },
    config: { default: false, "xlinter-extract-links": true },
    noInlineConfig: true,
    customRules: [
      {
        names: ["xlinter-extract-links"],
        description: "Extract Markdown links for index-completeness",
        tags: ["links"],
        parser: "micromark",
        function: (params) => {
          const lineOffset = params.frontMatterLines.length;
          const definitions = new Map<string, string>();
          const links: MicromarkToken[] = [];
          collectTokens(params.parsers.micromark.tokens, definitions, links);
          for (const link of links) {
            const destination = resolveLinkDestination(link, definitions);
            if (destination !== undefined) {
              results.push({ destination, line: link.startLine + lineOffset });
            }
          }
        },
      },
    ],
  });
  return results;
}

function collectTokens(
  tokens: readonly MicromarkToken[],
  definitions: Map<string, string>,
  links: MicromarkToken[],
): void {
  for (const token of tokens) {
    // Raw HTML blocks (and block comments) are not Markdown links; markdownlint reparses
    // non-comment htmlFlow blocks into child tokens, so stop before descending.
    if (token.type === "htmlFlow") continue;
    if (token.type === "definition") {
      const labelToken = findDescendant(token, ["definitionLabel", "definitionLabelString"]);
      const destToken = findDescendant(token, [
        "definitionDestination",
        ["definitionDestinationLiteral", "definitionDestinationRaw"],
        "definitionDestinationString",
      ]);
      if (labelToken) {
        const key = normalizeLabel(readLabelText(labelToken));
        if (!definitions.has(key)) {
          definitions.set(key, destToken ? readDestinationString(destToken) : "");
        }
      }
      continue;
    }
    if (token.type === "link") {
      links.push(token);
      continue;
    }
    if (token.children.length > 0) {
      collectTokens(token.children, definitions, links);
    }
  }
}

function resolveLinkDestination(
  link: MicromarkToken,
  definitions: ReadonlyMap<string, string>,
): string | undefined {
  // Inspect only direct children so an inner image inside a linked-image label does not shadow
  // the outer link's own destination or reference.
  const resource = link.children.find((c) => c.type === "resource");
  if (resource) {
    const destToken = findDescendant(resource, [
      "resourceDestination",
      ["resourceDestinationLiteral", "resourceDestinationRaw"],
      "resourceDestinationString",
    ]);
    return destToken ? readDestinationString(destToken) : "";
  }
  const reference = link.children.find((c) => c.type === "reference");
  if (reference) {
    const refString = reference.children.find((c) => c.type === "referenceString");
    if (refString) {
      return definitions.get(normalizeLabel(readLabelText(refString)));
    }
  }
  const labelText = findDescendant(link, ["label", "labelText"]);
  if (!labelText) return undefined;
  return definitions.get(normalizeLabel(readLabelText(labelText)));
}

function findDescendant(
  parent: MicromarkToken,
  steps: readonly (string | readonly string[])[],
): MicromarkToken | undefined {
  let current: MicromarkToken | undefined = parent;
  for (const step of steps) {
    if (!current) return undefined;
    current = current.children.find((child) =>
      typeof step === "string" ? child.type === step : step.includes(child.type),
    );
  }
  return current;
}

function readLabelText(token: MicromarkToken): string {
  if (token.children.length === 0) {
    return token.type === "blockQuotePrefix" ? "" : token.text;
  }
  let out = "";
  for (const child of token.children) {
    if (child.type === "blockQuotePrefix") continue;
    out += readLabelText(child);
  }
  return out;
}

function readDestinationString(token: MicromarkToken): string {
  if (token.children.length === 0) return token.text;
  let out = "";
  for (const child of token.children) {
    if (child.type === "characterEscape") {
      const value = child.children.find((c) => c.type === "characterEscapeValue");
      out += value ? value.text : child.text;
    } else {
      out += child.text;
    }
  }
  return out;
}

/** CommonMark label normalization (mirrors micromark-util-normalize-identifier). */
function normalizeLabel(value: string): string {
  return value
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();
}
