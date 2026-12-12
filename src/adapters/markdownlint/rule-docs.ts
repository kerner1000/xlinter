import type { Rule } from "markdownlint";

type RuleDoc = Pick<Rule, "names" | "information">;

export async function markdownlintRuleDoc(name: string): Promise<string | undefined> {
  // The exact-pinned package has no public catalog export. Its lint implementations
  // use this same catalog for the rule names and ruleInformation in their results.
  const catalogUrl = new URL("./rules.mjs", import.meta.resolve("markdownlint/promise"));
  const { default: rules } = (await import(catalogUrl.href)) as { default: readonly RuleDoc[] };
  const lowerName = name.toLowerCase();
  const rule = rules.find(({ names }) => names.some((alias) => alias.toLowerCase() === lowerName));
  if (!rule) return undefined;
  const href = rule.information?.href;
  if (!href) throw new Error(`markdownlint rule "${name}" has no documentation URL`);
  return href;
}
