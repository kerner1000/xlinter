import type { RunResult } from "../../engine/aggregate.js";
import { joinRootPath } from "../../engine/root-path.js";

export function formatHuman(result: RunResult): string {
  const out: string[] = [];
  for (const f of result.findings) {
    const file = f.root !== undefined ? joinRootPath(f.root, f.locator.file) : f.locator.file;
    const loc = f.locator.line !== undefined ? `${file}:${f.locator.line}` : file;
    const docPath = f.locator.docPath ? ` at ${f.locator.docPath}` : "";
    out.push(`${loc}: [${f.severity}] ${f.ruleId} — ${f.message}${docPath}`);
    if (f.locator.embeddedIn) {
      out.push(`    in embedded content at ${f.locator.embeddedIn}`);
    }
    if (f.expected !== undefined || f.found !== undefined) {
      const found = escapeControls(f.found ?? "-");
      out.push(`    expected: ${f.expected ?? "-"}  found: ${found}`);
    }
    out.push(`    fix: ${f.remediation}`);
    if (f.repairHint) out.push(`    run: ${f.repairHint}`);
  }
  if (result.notes.length > 0) {
    out.push("");
    for (const n of result.notes) {
      out.push(`NOTE: ${n.root !== undefined ? `[${n.root}] ` : ""}${n.message}`);
    }
  }
  const quiet = result.instances.filter((i) => i.outcome === "skipped" || i.outcome === "na");
  if (quiet.length > 0) {
    out.push("");
    for (const i of quiet) {
      const root = i.root !== undefined ? ` [${i.root}]` : "";
      out.push(`${i.outcome === "na" ? "n/a" : "skipped"}: ${i.ruleId}${root}${i.reason ? ` (${i.reason})` : ""}`);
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

function escapeControls(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => {
    const escaped = JSON.stringify(character).slice(1, -1);
    return escaped === character ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}` : escaped;
  });
}
