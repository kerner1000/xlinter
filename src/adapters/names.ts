/**
 * Names that belong to adapters. An adapter reports findings as `<name>/<rule>` and `explain`
 * routes `<name>` and `<name>/<rule>` to it, so a config namespace, rule instance key, or plugin
 * alias that uses the name would collide with the adapter's rule IDs.
 */
export const ADAPTER_NAMES: readonly string[] = ["markdownlint"];

/** The adapter that owns `name`, compared case-insensitively as `explain` does. */
export function adapterNamed(name: string): string | undefined {
  const lower = name.toLowerCase();
  return ADAPTER_NAMES.find((adapter) => adapter === lower);
}

/** The adapter whose `<name>/` prefix starts `id`, compared case-insensitively. */
export function adapterPrefixOf(id: string): string | undefined {
  const slash = id.indexOf("/");
  return slash === -1 ? undefined : adapterNamed(id.slice(0, slash));
}
