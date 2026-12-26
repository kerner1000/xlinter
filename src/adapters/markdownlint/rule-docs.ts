import { getVersion } from "markdownlint";
import { loadMarkdownlintRules } from "./rule-catalog.js";

/** Upstream's list of rule IDs and aliases for the pinned version. */
export function markdownlintRuleList(): string {
  return `https://github.com/DavidAnson/markdownlint/blob/v${getVersion()}/README.md#rules--aliases`;
}

export async function markdownlintRuleDoc(name: string): Promise<string | undefined> {
  const lookup = await loadMarkdownlintRules();
  const rule = lookup(name);
  if (!rule) return undefined;
  const href = rule.information?.href;
  if (!href) throw new Error(`markdownlint rule "${name}" has no documentation URL`);
  return href;
}
