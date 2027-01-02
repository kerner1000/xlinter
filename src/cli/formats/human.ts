import type { RunResult } from "../../engine/aggregate.js";
import { joinRootPath } from "../../engine/root-path.js";
import type { Locator } from "../../rule/types.js";
import { render } from "../../rules/shared/asserts.js";

function location(file: string, locator: Locator): string {
  if (locator.line !== undefined) return `${file}:${printable(locator.line)}`;
  // A JavaScript plugin can supply an unreadable index. Keep the file in that case.
  let index: number | undefined;
  try {
    index = locator.docIndex;
  } catch {
    return file;
  }
  if (index === undefined || !Number.isSafeInteger(index) || index < 0) return file;
  return `${file} (document ${index + 1})`;
}

export function formatHuman(result: RunResult): string {
  const out: string[] = [];
  for (const f of result.findings) {
    const file = f.root !== undefined ? joinRootPath(f.root, f.locator.file) : f.locator.file;
    const loc = location(escapeControls(file), f.locator);
    // The file-name rule repeats the basename in its message. Other rules can use multiline text.
    const message = printable(f.message);
    const header = f.ruleType === "file-name" ? escapeControls(message) : message;
    const docPath = f.locator.docPath ? ` at ${printable(f.locator.docPath)}` : "";
    out.push(`${loc}: [${f.severity}] ${f.ruleId} — ${header}${docPath}`);
    if (f.locator.embeddedIn) {
      out.push(`    in embedded content at ${printable(f.locator.embeddedIn)}`);
    }
    if (f.expected !== undefined || f.found !== undefined) {
      // first-heading substitutes the filename stem into expected.
      const expectedValue = displayValue(f.expected);
      const expected = f.ruleType === "first-heading" ? escapeControls(expectedValue) : expectedValue;
      const found = escapeControls(displayValue(f.found));
      out.push(`    expected: ${expected}  found: ${found}`);
    }
    out.push(`    fix: ${printable(f.remediation)}`);
    if (f.repairHint) out.push(`    run: ${printable(f.repairHint)}`);
  }
  if (result.notes.length > 0) {
    out.push("");
    for (const n of result.notes) {
      out.push(`NOTE: ${n.root !== undefined ? `[${n.root}] ` : ""}${printable(n.message)}`);
    }
  }
  const quiet = result.instances.filter((i) => i.outcome === "skipped" || i.outcome === "na");
  if (quiet.length > 0) {
    out.push("");
    for (const i of quiet) {
      const root = i.root !== undefined ? ` [${i.root}]` : "";
      out.push(`${i.outcome === "na" ? "n/a" : "skipped"}: ${i.ruleId}${root}${i.reason ? ` (${printable(i.reason)})` : ""}`);
    }
  }
  out.push("");
  const s = result.summary;
  const noteFindings = s.noteFindings ? `, ${s.noteFindings} note finding(s)` : "";
  const audit = s.exemptionErrors ? ` (${s.exemptionErrors} from exemption audit)` : "";
  out.push(
    result.failed
      ? `FAIL: ${s.errors} error(s)${audit}, ${s.warns} warning(s)${noteFindings} across ${s.instances} rule instance(s)`
      : `PASS: ${s.instances} rule instance(s) — ${s.pass} pass, ${s.na} n/a, ${s.skipped} skipped, ${s.warns} warning(s)${noteFindings}`,
  );
  return out.join("\n");
}

/** Show invisible differences in comparisons without escaping multiline messages. */
function displayValue(value: unknown): string {
  return printable(value ?? "-").replaceAll("\u200b", "\\u200b").replaceAll("\u007f", "\\u007f");
}

/** What String() returns for a plain object, or for an array of them. It says nothing of the content. */
const OBJECTS_ONLY = /^\[object Object\](,\[object Object\])*$/;

/**
 * The text for a value that a plugin rule supplied. The types say string or number, but a plugin can
 * be plain JavaScript, and one value must not stop the whole report. Strings are returned as they
 * are; other values are converted and their control characters escaped.
 */
function printable(value: unknown): string {
  if (typeof value === "string") return value;
  let text: string | undefined;
  try {
    text = String(value);
  } catch {
    // No usable toString, such as an object without a prototype.
  }
  if (text === undefined || OBJECTS_ONLY.test(text)) {
    try {
      text = render(value);
    } catch {
      text ??= "<unprintable value>";
    }
  }
  return escapeControls(text);
}

export function escapeControls(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => {
    const escaped = JSON.stringify(character).slice(1, -1);
    return escaped === character ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}` : escaped;
  });
}
