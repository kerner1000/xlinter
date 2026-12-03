/** Compare strings lexicographically by UTF-16 code unit, independent of locale. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
