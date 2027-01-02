import type { ZodType } from "zod";
import type { StructuredDoc } from "../structured/doc.js";
import type { Services } from "../engine/services.js";

/** Finding severity. `note` is advisory and never fails a run. */
export type Severity = "error" | "warn" | "note";

/**
 * Per (rule-instance × root) outcome. `na` (rule does not apply here) and
 * `skipped` (could not observe) are distinct and both non-failing.
 */
export type RuleOutcome = "error" | "warn" | "pass" | "na" | "skipped";

/**
 * What failed, structurally. Exemptions may suppress only `absence` findings;
 * `parse-error` marks target content the rule asked for but could not read or
 * parse (always an error — the content is the thing under test); `unobservable`
 * marks an observation that could not be made or a rule that could not finish.
 * A file-specific unobservable finding defers the matching exemption audit.
 */
export type FindingKind =
  | "absence"
  | "mismatch"
  | "forbidden"
  | "parse-error"
  | "unobservable"
  | "other";

export type DocFormat = "yaml" | "yaml-multi" | "json" | "frontmatter";

export interface Locator {
  /** Path relative to the target root, POSIX separators. */
  file: string;
  line?: number;
  column?: number;
  /** Optional end of a range supplied by the rule and preserved in JSON findings. */
  endLine?: number;
  endColumn?: number;
  /**
   * Path into a structured document, e.g. "$.groups[0].rules[2].uid". It is a
   * selector for the node unless a key on it contains a backslash or both quote
   * characters, which a selector cannot spell.
   */
  docPath?: string;
  /** Document index within a multi-document file. */
  docIndex?: number;
  /** Node identity (uid/name) — survives reordering; powers node-keyed exemptions later. */
  nodeId?: string;
  /**
   * Path of the immediate carrier in its own document. For nested decodes
   * that document is itself embedded. `docPath` stays relative to the
   * innermost document.
   */
  embeddedIn?: string;
}

export interface Finding {
  /** Instance id (`namespace/name`) or adapter rule id (`markdownlint/MD013`). */
  ruleId: string;
  /** Rule type id (`file-name`, …) or adapter name (`markdownlint`). */
  ruleType: string;
  /**
   * Lexically normalized configured root path. Omitted when `.` is the run's only
   * root, and absent on run-level exemption audit findings; consumers read missing as `.`.
   */
  root?: string;
  severity: Severity;
  kind: FindingKind;
  message: string;
  locator: Locator;
  /** One sentence an agent can act on. Always present (falls back to the rule's default). */
  remediation: string;
  expected?: string;
  found?: string;
  /** Optional copy-pasteable fix (shell command or replacement text). */
  repairHint?: string;
  /** Structured fix data passed through from an adapter (e.g. markdownlint fixInfo). */
  fix?: unknown;
  /** Adapter-native rule id when produced by an adapter. */
  sourceRuleId?: string;
  /** Adapter-native aliases for the source rule. */
  sourceRuleAliases?: string[];
}

/** Advisory line surfaced with the results (honored exemptions, active seams). */
export interface Note {
  message: string;
  ruleId?: string;
  /**
   * Lexically normalized configured root path for root-tied notes when `.` is not
   * the run's only root. Absent on run-level notes (config and deprecated-alias notes).
   */
  root?: string;
  locator?: Locator;
}

export interface TargetRoot {
  absPath: string;
  /** Config-declared classification, e.g. "repo" | "workspace-root". */
  kind: string;
  /** Present for a root with a `.git` entry, or inside a Git work tree in `auto` or `tracked`. */
  git?: { present: true };
}

export interface Target {
  /** Absolute path under the configured root, preserving the target's symlink name. */
  absPath: string;
  /** Path relative to its root, POSIX separators — the locator path. */
  relPath: string;
  root: TargetRoot;
  nodeType: "file" | "symlink";
}

export interface FsNodeInfo {
  nodeType: "file" | "symlink" | "dir" | "missing";
  /** Raw symlink target when nodeType is "symlink". */
  symlinkTarget?: string;
  size?: number;
}

export interface ReportInput {
  kind: FindingKind;
  message: string;
  locator: Locator;
  severity?: Severity;
  expected?: string;
  found?: string;
  remediation?: string;
  repairHint?: string;
  fix?: unknown;
  sourceRuleId?: string;
  sourceRuleAliases?: string[];
}

/**
 * The observation and reporting surface handed to a rule's check().
 * Rules never touch fs/network directly — everything flows through here,
 * which is what makes fixture injection and future concurrency safe.
 */
export interface RuleContext<O = unknown> {
  /** Instance id, e.g. "xlinter/rule-doc-names". */
  readonly instanceId: string;
  readonly options: O;
  /** Files matched for this instance (already include/exclude-filtered). */
  readonly targets: readonly Target[];
  readonly root: TargetRoot;
  readonly services: Services;

  /** Read a target as UTF-8 text. Throws DocParseError if the file cannot be read. */
  readText(target: Target): Promise<string>;
  /**
   * Parse a target as a structured document. Throws DocParseError if the file cannot be read or
   * its content is malformed.
   */
  readDoc(target: Target, format: DocFormat): Promise<StructuredDoc>;
  stat(target: Target): Promise<FsNodeInfo>;

  /**
   * Report a finding. A locator without a string `file`, a missing message, or an unknown severity
   * or kind throws a TypeError and counts as a rule crash, even if the rule catches it.
   */
  report(finding: ReportInput): void;
  /** Add an advisory note. The message and a supplied locator are checked like those of `report`. */
  note(message: string, locator?: Locator): void;
  /** Mark this invocation skipped directly, regardless of onUnobservable. */
  markSkipped(reason: string): void;
  /** Declare the rule inapplicable to this root (reason required). */
  markNotApplicable(reason: string): void;
}

export interface RuleMeta<O = unknown> {
  /** One-liner for `xlinter rules`. */
  summary: string;
  /** Absolute path of the rule's markdown doc page (resolved by defineRule). */
  docsFile: string;
  defaultSeverity: Severity;
  /** Default remediation used when a finding does not carry its own. */
  remediation: string;
  /** How the engine handles an uncaught UnavailableError or rule crash. */
  onUnobservable: "skipped" | "error";
  /** Descriptive capability names, e.g. ["network"]. The engine does not enforce them. */
  requires?: string[];
  /** Accepted historical names for this rule type. */
  aliases?: string[];
  /** Zod schema validating the instance options; folded into the published config schema. */
  optionsSchema: ZodType<O>;
}

export interface RuleDescriptor<O = unknown> {
  /** Stable public type id: builtin "kebab-name"; plugin types are package-qualified at load. */
  type: string;
  meta: RuleMeta<O>;
  check(ctx: RuleContext<O>): void | Promise<void>;
}

/** Thrown when target content is malformed, or cannot be read (see TargetReadError). */
export class DocParseError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly line?: number,
  ) {
    super(message);
    this.name = "DocParseError";
  }
}

/** A target that exists in the scope but cannot be read, such as a dangling symlink. */
export class TargetReadError extends DocParseError {
  constructor(
    message: string,
    file: string,
    /** The file system's error code, such as `ENOENT`. */
    readonly code: string,
    cause: unknown,
  ) {
    super(message, file);
    this.name = "TargetReadError";
    this.cause = cause;
  }
}

/**
 * Well-formed content with a second YAML document where exactly one is read. The fix is how the
 * content is read or split, not its syntax, so the finding gets its own remediation.
 */
export class MultipleDocumentsError extends DocParseError {
  constructor(message: string, file: string, line?: number) {
    super(message, file, line);
    this.name = "MultipleDocumentsError";
  }
}

/**
 * Content nested too deeply for the parser's call stack. The fix is to reduce nesting or exclude
 * the file, not to repair syntax, so the finding gets its own message and remediation without a
 * stack-dependent position.
 */
export class DeepNestingError extends DocParseError {
  constructor(message: string, file: string) {
    super(message, file);
    this.name = "DeepNestingError";
  }
}

/** A rule or service can signal an unavailable capability to the engine. */
export class UnavailableError extends Error {
  constructor(readonly capability: string) {
    super(`capability unavailable: ${capability}`);
    this.name = "UnavailableError";
  }
}
