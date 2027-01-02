import type { RawExemption } from "../config/types.js";
import type { Finding, Note, RuleOutcome } from "../rule/types.js";
import { deriveOutcome, failsRun } from "../report/lattice.js";
import { compareStrings } from "./compare-strings.js";
import { joinRootPath } from "./root-path.js";

const EXEMPTION_AUDIT_RULE_TYPE = "exemptions";

export interface InvocationResult {
  ruleId: string;
  ruleType: string;
  /** Lexically normalized configured root path; omitted defaults to ".". */
  root?: string;
  findings: Finding[];
  notes: Note[];
  /** The crash note in `notes`, distinguished from rule-authored advisories for fixture checks. */
  internalError?: Note;
  /** A crash or unavailable capability interrupted check, even under the skipped policy. */
  executionFailed?: boolean;
  /** The configured scope drives onEmpty even when only some matches count in the report. */
  targetsMatched: number;
  targetsInPaths?: number;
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

/** An exemption whose `root`, if it has one, was looked up among the configured roots. */
export interface ResolvedExemption extends RawExemption {
  /** Normalized path of the root that `root` names; absent when no configured root matches. */
  rootName?: string;
}

/** Without a root, the key of the entry that covers every root no other entry names. */
function exemptionKey(ruleId: string, file: string, rootName?: string): string {
  return JSON.stringify(rootName === undefined ? [ruleId, file] : [ruleId, file, rootName]);
}

/**
 * The pinned aggregation order — the ordering contract several original
 * systems regression-test (a stale exemption must never be masked by an
 * empty input):
 *
 *   1. collect all findings
 *   2. exemption filter + audit (confirmed zero-effect entries are ERRORS)
 *   3. per-instance onEmpty guard
 *   4. summary / failure derivation
 *
 * `audited` selects the entries a restricted run covers; the others are neither reported nor
 * checked, though they still suppress.
 */
export function aggregate(
  invocations: readonly InvocationResult[],
  exemptions: readonly ResolvedExemption[],
  failOn: "error" | "warn",
  {
    configNotes = [],
    audited = () => true,
    emitRoot = false,
  }: {
    configNotes?: readonly Note[];
    audited?: (exemption: ResolvedExemption) => boolean;
    emitRoot?: boolean;
  } = {},
): RunResult {
  const notes = [...configNotes];
  const findings: Finding[] = [];
  const instances: InstanceRollup[] = [];

  // Only the first entry for each target participates in suppression. An entry with a root and one
  // without are different targets; one whose root is not configured has no target at all.
  const firstExemptionByTarget = new Map<string, {
    entry: RawExemption;
    suppressed: boolean;
    inconclusive: boolean;
  }>();
  const exemptionAudit = exemptions.map((entry) => {
    const unknownRoot = entry.root !== undefined && entry.rootName === undefined;
    const key = exemptionKey(entry.rule, entry.file, entry.rootName);
    const duplicate = !unknownRoot && firstExemptionByTarget.has(key);
    const audit = { entry, unknownRoot, duplicate, suppressed: false, inconclusive: false };
    if (!unknownRoot && !duplicate) firstExemptionByTarget.set(key, audit);
    return audit;
  });

  /** The entry for one root wins over the entry for every root, whatever their order. */
  const exemptionAt = (rule: string, file: string, root: string) =>
    firstExemptionByTarget.get(exemptionKey(rule, file, root)) ??
    firstExemptionByTarget.get(exemptionKey(rule, file));

  // Use the original file even for findings outside the lint paths. Only an
  // absence is suppressed. A file we could not inspect leaves the audit open.
  function recordEvidence(f: Finding, root: string) {
    if (f.kind !== "absence" && f.kind !== "unobservable") return;
    const audit = exemptionAt(f.ruleId, f.locator.file, root);
    if (!audit) return;
    if (f.kind === "absence") {
      audit.suppressed = true;
      return audit;
    }
    if (f.locator.file !== ".") audit.inconclusive = true;
  }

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
    const invRoot = inv.root ?? ".";
    const kept: Finding[] = [];
    for (const f of inv.unreported ?? []) {
      const match = recordEvidence(f, invRoot);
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
      const match = recordEvidence(f, invRoot);
      if (match) {
        notes.push(exemptedNote(f, match.entry, invRoot));
        continue;
      }
      kept.push(emitRoot ? { ...f, root: invRoot } : f);
    }
    keptByInvocation.push(kept);
    const indices = invIndicesByRule.get(inv.ruleId);
    if (indices) indices.push(index);
    else invIndicesByRule.set(inv.ruleId, [index]);
    if (emitRoot) {
      for (const n of inv.notes) notes.push({ ...n, root: invRoot });
    } else {
      for (const n of inv.notes) notes.push(n);
    }
  }

  // An entry that demonstrably suppressed nothing is itself an error.
  for (const audit of exemptionAudit) {
    const { entry: ex, unknownRoot, duplicate, suppressed } = audit;
    if (suppressed || !audited(ex)) continue;
    const ruleIndices = invIndicesByRule.get(ex.rule);
    const rooted = ex.root !== undefined;
    const rootSuffix = rooted ? ` in root "${ex.root}"` : "";
    const target = `${ex.rule} on ${ex.file}${rootSuffix}`;
    let message: string;
    let remediation = `Delete this exemptions entry, or fix its \`rule\`/\`file\`${rooted ? "/`root`" : ""} reference if it drifted.`;
    if (unknownRoot) {
      message = `exemption for ${ex.rule} on ${ex.file} names root "${ex.root}", which is not a configured root`;
      remediation = "Set `root` to the path of an entry in `roots`, or delete this exemptions entry.";
    } else if (duplicate) {
      message = `duplicate exemption for ${target} — an earlier entry targets the same rule${rooted ? ", file, and root" : " and file"}`;
      remediation = "Remove the later entry from `exemptions`.";
    } else if (!ruleIndices || ruleIndices.length === 0) {
      message = `stale exemption: no rule instance "${ex.rule}" ran${rootSuffix}`;
    } else {
      // Judge the entry only by the roots it covers, not by those another entry covers.
      const covered = ruleIndices.filter(
        (i) => exemptionAt(ex.rule, ex.file, invocations[i]?.root ?? ".") === audit,
      );
      if (covered.some((i) => invocations[i]?.executionFailed)) {
        notes.push({
          ruleId: ex.rule,
          message: `Exemption for ${target} could not be verified because the rule failed to complete.`,
        });
        continue;
      }
      if (audit.inconclusive) {
        notes.push({
          ruleId: ex.rule,
          message: `Exemption for ${target} could not be verified because a check on this file was unobservable.`,
        });
        continue;
      }
      const hadNonAbsence = covered.some(
        (i) => (keptByInvocation[i] ?? []).some((f) => f.locator.file === ex.file),
      );
      const coveredByRooted =
        !rooted &&
        exemptionAudit.some(
          (other) =>
            other.suppressed &&
            other.entry.root !== undefined &&
            other.entry.rule === ex.rule &&
            other.entry.file === ex.file,
        );
      message = hadNonAbsence
        ? `exemption for ${target} cannot cover a present-but-wrong value — exemptions suppress absence only`
        : coveredByRooted
          ? `exemption for ${target} suppressed nothing — entries with \`root\` cover it; remove the entry (the list may only shrink)`
          : `exemption for ${target} suppressed nothing — the target passes or is out of scope; remove the entry (the list may only shrink)`;
    }
    findings.push({
      ruleId: ex.rule,
      ruleType: EXEMPTION_AUDIT_RULE_TYPE,
      severity: "error",
      kind: "other",
      message,
      locator: { file: ex.file },
      remediation,
    });
  }

  // Step 3: per-invocation onEmpty guard + rollups.
  for (const [index, inv] of invocations.entries()) {
    const invRoot = inv.root ?? ".";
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
      targetsMatched: inv.targetsInPaths ?? inv.targetsMatched,
      ...(reason !== undefined ? { reason } : {}),
    });
    for (const f of invocationFindings) findings.push(f);
  }

  const sortPath = (f: Finding) => emitRoot ? joinRootPath(f.root, f.locator.file) : f.locator.file;
  findings.sort(
    (a, b) =>
      compareStrings(sortPath(a), sortPath(b)) ||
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
