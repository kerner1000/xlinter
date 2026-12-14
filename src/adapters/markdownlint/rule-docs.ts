import { getVersion, type Rule } from "markdownlint";

type RuleDoc = Pick<Rule, "names" | "information">;

/** Upstream's list of rule IDs and aliases for the pinned version. */
export function markdownlintRuleList(): string {
  return `https://github.com/DavidAnson/markdownlint/blob/v${getVersion()}/README.md#rules--aliases`;
}

export async function markdownlintRuleDoc(name: string): Promise<string | undefined> {
  // The exact-pinned package has no public catalog export, so this imports the module beside
  // its `markdownlint/promise` entry by file URL, which the package's `exports` map does not
  // cover. Its lint implementations use this same catalog for the rule names and
  // ruleInformation in their results. A dependency bump that moves the file fails the explain
  // tests in test/integration/cli.test.ts.
  const catalogUrl = new URL("./rules.mjs", import.meta.resolve("markdownlint/promise"));
  const { default: rules } = (await import(catalogUrl.href)) as { default: readonly RuleDoc[] };
  const lowerName = name.toLowerCase();
  const rule = rules.find(({ names }) => names.some((alias) => alias.toLowerCase() === lowerName));
  if (!rule) return undefined;
  const href = rule.information?.href;
  if (!href) throw new Error(`markdownlint rule "${name}" has no documentation URL`);
  return href;
}
