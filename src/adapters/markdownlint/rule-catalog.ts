import type { Rule } from "markdownlint";

type CatalogRule = Pick<Rule, "names" | "information">;
export type MarkdownlintRuleLookup = (name: string) => CatalogRule | undefined;

/** Match IDs and aliases, excluding tags that can select multiple rules. */
export async function loadMarkdownlintRules(): Promise<MarkdownlintRuleLookup> {
  // The exact-pinned package has no public catalog export. Import the rules used by
  // markdownlint/promise beside its entry point, outside the package's exports map.
  const url = new URL("./rules.mjs", import.meta.resolve("markdownlint/promise"));
  const { default: rules } = (await import(url.href)) as { default: readonly CatalogRule[] };
  const byName = new Map<string, CatalogRule>();
  for (const rule of rules) {
    for (const name of rule.names) byName.set(name.toLowerCase(), rule);
  }
  return (name) => byName.get(name.toLowerCase());
}
