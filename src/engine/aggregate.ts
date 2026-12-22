import type { RawExemption } from "../config/types.js";
import type { Finding, Note, RuleOutcome } from "../rule/types.js";
import { deriveOutcome, failsRun } from "../report/lattice.js";
import { compareStrings } from "./compare-strings.js";
import { joinRootPath, normalizeRootPath, shouldEmitRoot } from "./root-path.js";

const EXEMPTION_AUDIT_RULE_TYPE = "exemptions";

export interface InvocationResult {
  ruleId: string;
  ruleType: string;
  /** Lexically normalized configured root path; omitted defaults to ".". */
  root?: string;
  findings: Finding[];
  notes: Note[];
  targetsMatched: number;
  skippedReason?: string;
  naReason?: string;
  onEmpty: "na" | "warn" | "error";
  remediation: string;
  /**
   * Findings outside a narrowed run's lint paths. They are not reported, but an exemption they
   * match still counts as having suppressed something.
   */
  unreported?: Finding[];
  /** The `unreported` findings that may have kept a selected target from being checked. */
  blockedBy?: ReadonlySet<Finding>;
}

export interface InstanceRollup {
  ruleId: string;
  ruleType: string;
  /** Lexically normalized configured root path when `.` is not the run's only root. */
  root?: string;
  outcome: RuleOutcome;
  findingCount: number;
  targetsMatched: number;
  reason?: string;
}

export interface RunSummary {
  errors: number;
  warns: number;
  /** Advisory messages in RunResult.notes. */
  notes: number;
  /** Findings at severity "note". Older schema-version 1 results omit this count. */
  noteFindings?: number;
  /** Exemption audit findings included in errors. Older results omit this count. */
  exemptionErrors?: number;
  instances: number;
  pass: number;
  na: number;
  skipped: number;
}

export interface RunResult {
  schemaVersion: 1;
  findings: Finding[];
  notes: Note[];
  instances: InstanceRollup[];
  summary: RunSummary;
  failed: boolean;
}

function exemptionKey(ruleId: string, file: string): string {
  return JSON.stringify([ruleId, file]);
}

/**
 * The pinned aggregation order — the ordering contract several original
 * systems regression-test (a stale exemption must never be masked by an
 * empty input):
 *
 *   1. collect all findings
 *   2. exemption filter + audit (zero-effect entries are ERRORS)
 *   3. per-instance onEmpty guard
 *   4. summary / failure derivation
 *
 * `audited` selects the entries a restricted run covers; the others are neither reported nor
 * checked, though they still suppress.
 */
export function aggregate(
  invocations: readonly InvocationResult[],
  exemptions: readonly RawExemption[],
  failOn: "error" | "warn",
  configNotes: readonly Note[] = [],
  audited: (exemption: RawExemption) => boolean = () => true,
): RunResult {
  const notes = [...configNotes];
  const findings: Finding[] = [];
  const instances: InstanceRollup[] = [];
  const invRoots = invocations.map((inv) => normalizeRootPath(inv.root ?? "."));
  const emitRoot = shouldEmitRoot(invRoots);

  // Only the first entry for each target participates in suppression.
  const firstExemptionByTarget = new Map<string, { entry: RawExemption; suppressed: boolean }>();
  const exemptionAudit = exemptions.map((entry) => {
    const key = exemptionKey(entry.rule, entry.file);
    const duplicate = firstExemptionByTarget.has(key);
    const audit = { entry, duplicate, suppressed: false };
    if (!duplicate) firstExemptionByTarget.set(key, audit);
    return audit;
  });

  const exemptionFor = (f: Finding) =>
    f.kind === "absence"
      ? firstExemptionByTarget.get(exemptionKey(f.ruleId, f.locator.file))
      : undefined;

  const exemptedNote = (f: Finding, ex: RawExemption, root: string): Note => ({
    message: `exempted: ${f.message} (${ex.reason}${ex.issue ? `, ${ex.issue}` : ""})`,
    ruleId: f.ruleId,
    ...(emitRoot ? { root } : {}),
    locator: f.locator,
  });

  // Keep findings per invocation (not per ruleId): with multiple roots, several
  // invocations share one ruleId and each owns its own findings, onEmpty guard, and rollup.
  const keptByInvocation: Finding[][] = [];
  const invIndicesByRule = new Map<string, number[]>();

  for (const [index, inv] of invocations.entries()) {
    const invRoot = invRoots[index] ?? ".";
    const kept: Finding[] = [];
    for (const f of inv.unreported ?? []) {
      const match = exemptionFor(f);
      if (match) match.suppressed = true;
      if (!inv.blockedBy?.has(f)) continue;
      if (match) {
        notes.push(exemptedNote(f, match.entry, invRoot));
        continue;
      }
      const { file, line } = f.locator;
      const where = line === undefined ? file : `${file}:${line}`;
      kept.push({
        ...f,
        ...(emitRoot ? { root: invRoot } : {}),
        message: `stopped at ${where} and may not have checked every target in the lint paths: ${f.message}`,
        locator: { file: "." },
      });
    }
    for (const f of inv.findings) {
      const match = exemptionFor(f);
      if (match) {
        match.suppressed = true;
        notes.push(exemptedNote(f, match.entry, invRoot));
        continue;
      }
      kept.push(emitRoot ? { ...f, root: invRoot } : f);
    }
    keptByInvocation.push(kept);
    const indices = invIndicesByRule.get(inv.ruleId);
    if (indices) indices.push(index);
    else invIndicesByRule.set(inv.ruleId, [index]);
    notes.push(...(emitRoot ? inv.notes.map((n) => ({ ...n, root: invRoot })) : inv.notes));
  }

  // Exemption audit — anti-monotone ratchet: an entry that suppressed nothing
  // is itself an error, diagnosed by sub-case.
  for (const { entry: ex, duplicate, suppressed } of exemptionAudit) {
    if (suppressed || !audited(ex)) continue;
    const ruleIndices = invIndicesByRule.get(ex.rule);
    let message: string;
    if (duplicate) {
      message = `duplicate exemption for ${ex.rule} on ${ex.file} — an earlier entry targets the same rule and file`;
    } else if (!ruleIndices || ruleIndices.length === 0) {
      message = `stale exemption: no rule instance "${ex.rule}" ran`;
    } else {
      const hadNonAbsence = ruleIndices.some((i) =>
        (keptByInvocation[i] ?? []).some((f) => f.locator.file === ex.file),
      );
      message = hadNonAbsence
        ? `exemption for ${ex.rule} on ${ex.file} cannot cover a present-but-wrong value — exemptions suppress absence only`
        : `exemption for ${ex.rule} on ${ex.file} suppressed nothing — the target passes or is out of scope; remove the entry (the list may only shrink)`;
    }
    findings.push({
      ruleId: ex.rule,
      ruleType: EXEMPTION_AUDIT_RULE_TYPE,
      severity: "error",
      kind: "other",
      message,
      locator: { file: ex.file },
      remediation: duplicate
        ? "Remove the later entry from `exemptions`."
        : "Delete this exemptions entry, or fix its `rule`/`file` reference if it drifted.",
    });
  }

  // Step 3: per-invocation onEmpty guard + rollups.
  for (const [index, inv] of invocations.entries()) {
    const invRoot = invRoots[index] ?? ".";
    const invocationFindings = keptByInvocation[index] ?? [];
    if (
      inv.targetsMatched === 0 &&
      inv.skippedReason === undefined &&
      inv.naReason === undefined &&
      inv.onEmpty !== "na"
    ) {
      invocationFindings.push({
        ruleId: inv.ruleId,
        ruleType: inv.ruleType,
        ...(emitRoot ? { root: invRoot } : {}),
        severity: inv.onEmpty,
        kind: "absence",
        message: `no targets matched this rule instance — its scope may have rotted`,
        locator: { file: "." },
        remediation:
          "Fix the instance's targets.include patterns, or set onEmpty: na if zero matches is legitimate.",
      });
    }
    const flags = {
      skipped: inv.skippedReason,
      notApplicable:
        inv.naReason ??
        (inv.targetsMatched === 0 && inv.onEmpty === "na" && inv.skippedReason === undefined
          ? "no targets matched"
          : undefined),
    };
    const outcome = deriveOutcome(invocationFindings, flags);
    const reason = flags.skipped ?? flags.notApplicable;
    instances.push({
      ruleId: inv.ruleId,
      ruleType: inv.ruleType,
      ...(emitRoot ? { root: invRoot } : {}),
      outcome,
      findingCount: invocationFindings.length,
      targetsMatched: inv.targetsMatched,
      ...(reason !== undefined ? { reason } : {}),
    });
    findings.push(...invocationFindings);
  }

  findings.sort(
    (a, b) =>
      compareStrings(joinRootPath(a.root, a.locator.file), joinRootPath(b.root, b.locator.file)) ||
      (a.locator.line ?? 0) - (b.locator.line ?? 0) ||
      compareStrings(a.ruleId, b.ruleId) ||
      compareStrings(a.root ?? "", b.root ?? ""),
  );

  const bySeverity = { error: 0, warn: 0, note: 0 };
  let exemptionErrors = 0;
  for (const finding of findings) {
    bySeverity[finding.severity] += 1;
    if (finding.severity === "error" && finding.ruleType === EXEMPTION_AUDIT_RULE_TYPE) {
      exemptionErrors += 1;
    }
  }

  const summary: RunSummary = {
    errors: bySeverity.error,
    warns: bySeverity.warn,
    notes: notes.length,
    noteFindings: bySeverity.note,
    exemptionErrors,
    instances: instances.length,
    pass: instances.filter((i) => i.outcome === "pass").length,
    na: instances.filter((i) => i.outcome === "na").length,
    skipped: instances.filter((i) => i.outcome === "skipped").length,
  };

  return {
    schemaVersion: 1,
    findings,
    notes,
    instances,
    summary,
    failed: failsRun(findings, failOn),
  };
}
