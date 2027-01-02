import path from "node:path";
import { readFileSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { discoverConfigFile, loadConfig } from "../config/extends.js";
import { flattenIssue } from "../config/schema.js";
import {
  XlinterConfigError,
  type ConfigErrorDetail,
  type ResolvedConfig,
  type ResolvedRuleEntry,
} from "../config/types.js";
import {
  builtinRegistry,
  builtinRules,
  loadPlugins,
  qualifiedTypesNamed,
  resolveType,
} from "../rule/registry.js";
import { describeThrown } from "../rule/describe-thrown.js";
import { describeReadError, parseErrorReport } from "../rule/parse-error.js";
import { prerequisiteFor, reportPrerequisite } from "../rule/prerequisite.js";
import { assertNoteInput, assertReportInput } from "../rule/report-input.js";
import {
  DocParseError,
  TargetReadError,
  UnavailableError,
  type DocFormat,
  type Finding,
  type Locator,
  type Note,
  type ReportInput,
  type RuleContext,
  type RuleDescriptor,
  type Target,
  type TargetRoot,
} from "../rule/types.js";
import { parseStructured } from "../structured/parse.js";
import { realServices, type Services } from "./services.js";
import { resolveTargets, scopeMatcher } from "./targets.js";
import {
  aggregate,
  type InvocationResult,
  type ResolvedExemption,
  type RunResult,
} from "./aggregate.js";
import { shouldEmitRoot } from "./root-path.js";
import { ReadCache } from "./read-cache.js";
import { runMarkdownlint } from "../adapters/markdownlint/index.js";

export interface LintOptions {
  /** Working directory for config discovery and path options (default: process.cwd()). */
  cwd?: string;
  /** Explicit config file (absolute or relative to cwd). Overrides discovery. */
  configFile?: string;
  /**
   * Report only findings in these paths (files or directory prefixes, relative to cwd). Rules still
   * read their whole configured scope, and only exemptions for files in these paths are audited. A
   * path that does not exist rejects with XlinterConfigError; one that exists but matches no target
   * is a normal run.
   */
  paths?: string[];
  /**
   * Run only these rule instance ids, and audit only their exemptions. An id that names no enabled
   * instance, including a disabled one, rejects with XlinterConfigError.
   */
  rulesFilter?: string[];
  failOn?: "error" | "warn";
}

export function engineVersion(): string {
  const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
  return pkg.version;
}

export async function resolveConfigForCwd(opts: LintOptions): Promise<ResolvedConfig> {
  if (opts.configFile === "") {
    throw XlinterConfigError.single(
      "configFile option is empty — pass a config file path or omit configFile",
    );
  }
  const cwd = opts.cwd ?? process.cwd();
  const configFile = opts.configFile ?? discoverConfigFile(cwd);
  if (!configFile) {
    throw XlinterConfigError.single(
      `no .xlinter.yaml found from ${cwd} upward — create one or pass --config`,
    );
  }
  return loadConfig(path.resolve(cwd, configFile), engineVersion());
}

/**
 * The engine: pure async function, no process.exit, no direct stdout — this is
 * the seam a future MCP server imports.
 */
export async function lintProject(opts: LintOptions = {}): Promise<RunResult> {
  const cwd = opts.cwd ?? process.cwd();
  // Ahead of the config: the CLI reads a mistyped subcommand as a path, and it should be reported
  // as such whatever state the config is in, without running any plugin code.
  await assertPathsExist(opts.paths, cwd);

  const config = await resolveConfigForCwd(opts);
  // Ahead of the plugins, so a mistyped id runs no plugin code.
  assertRulesExist(opts.rulesFilter, config);
  const selected = [...config.rules.values()].filter(
    (entry) => !opts.rulesFilter || opts.rulesFilter.includes(entry.id),
  );
  const instances = await resolveInstances(config, selected);

  const services = realServices();
  const { roots, targets, rootPaths } = await resolveTargets(config);

  // Lint paths narrow the report, not what rules read: a rule that judges a set of files, such as
  // an index or a cross-file relation, still needs the files outside the paths.
  const inPaths = await lintPathMatcher(opts.paths, cwd, roots);

  // An exemption's root resolves like the configured roots, from the entry config's directory.
  const exemptions = config.exemptions.map((ex): ResolvedExemption => {
    const rootName =
      ex.root === undefined ? undefined : rootPaths.get(path.resolve(config.rootBase, ex.root));
    return rootName === undefined ? ex : { ...ex, rootName };
  });
  /** The directories an entry's file is relative to; an unknown root stands for its own path. */
  const exemptionDirs = (ex: ResolvedExemption): string[] =>
    ex.root !== undefined && ex.rootName === undefined
      ? [path.resolve(config.rootBase, ex.root)]
      : roots
          .filter((r) => ex.root === undefined || rootPaths.get(r.absPath) === ex.rootName)
          .map((r) => r.absPath);

  // A run restricted by paths or --rules audits only the exemptions it covers; a full run audits
  // every entry.
  const audited = (ex: ResolvedExemption): boolean =>
    (!opts.rulesFilter || opts.rulesFilter.includes(ex.rule)) &&
    (!inPaths || exemptionDirs(ex).some((dir) => inPaths(path.join(dir, ex.file))));

  const remainingUses = new Map<string, number>();
  const planned = instances.map((instance) => {
    const isBuiltin = BUILTIN_RULES.has(instance.rule);
    const matches = scopeMatcher(instance.entry.include, instance.entry.exclude);
    const hasAuditedExemption =
      inPaths !== undefined &&
      exemptions.some((ex) => ex.rule === instance.entry.id && audited(ex));
    const perRoot = roots.map((root) => {
      const rootName = rootPaths.get(root.absPath);
      const matched = targets.filter((t) => t.root === root && matches(t.relPath));
      const targetsInPaths = inPaths ? matched.filter((t) => inPaths(t.absPath)) : matched;
      const skip =
        inPaths !== undefined && matched.length > 0 && targetsInPaths.length === 0 && !hasAuditedExemption;
      if (isBuiltin && !skip) {
        for (const t of matched) remainingUses.set(t.absPath, (remainingUses.get(t.absPath) ?? 0) + 1);
      }
      return { root, rootName, matched, targetsInPaths, skip };
    });
    return { instance, isBuiltin, perRoot };
  });

  const readCache = new ReadCache();
  const invocations: InvocationResult[] = [];

  for (const { instance, isBuiltin, perRoot } of planned) {
    for (const { root, rootName, matched, targetsInPaths, skip } of perRoot) {
      let inv: InvocationResult;
      if (skip) {
        inv = {
          ruleId: instance.entry.id,
          ruleType: instance.canonical,
          ...(rootName !== undefined ? { root: rootName } : {}),
          findings: [],
          unreported: [],
          notes: [],
          targetsMatched: matched.length,
          targetsInPaths: 0,
          onEmpty: instance.entry.onEmpty,
          remediation: instance.rule.meta.remediation,
          naReason: NOT_IN_PATHS,
        };
      } else {
        const ran = await runInstance(
          instance.rule,
          instance.canonical,
          instance.entry,
          instance.options,
          root,
          matched,
          services,
          isBuiltin ? readCache : undefined,
        );
        if (isBuiltin) {
          for (const t of matched) {
            const left = (remainingUses.get(t.absPath) ?? 0) - 1;
            if (left <= 0) {
              remainingUses.delete(t.absPath);
              readCache.deletePath(t.absPath);
            } else {
              remainingUses.set(t.absPath, left);
            }
          }
        }
        const ranInv: InvocationResult =
          rootName !== undefined ? { ...ran.inv, root: rootName } : ran.inv;
        inv = inPaths
          ? narrowReport(ranInv, root, targetsInPaths, inPaths, ran.prerequisites)
          : ranInv;
      }
      invocations.push(inv);
    }
  }
  readCache.clear();

  if (config.adapters.markdownlint) {
    // markdownlint judges each file on its own, so it reads only the files in the paths.
    for (const root of roots) {
      const rootName = rootPaths.get(root.absPath);
      const mdInv = await runMarkdownlint(
        config.adapters.markdownlint,
        root,
        targets.filter(
          (t) =>
            t.root === root && t.relPath.endsWith(".md") && (!inPaths || inPaths(t.absPath)),
        ),
      );
      invocations.push(rootName !== undefined ? { ...mdInv, root: rootName } : mdInv);
    }
  }

  const runNotes = [
    ...config.notes,
    ...instances.filter((i) => i.viaAlias).map(aliasNote),
  ];
  return aggregate(invocations, exemptions, opts.failOn ?? "error", {
    configNotes: runNotes,
    audited,
    emitRoot: shouldEmitRoot(rootPaths.values()),
  });
}

const NOT_IN_PATHS = "no targets in the lint paths";

/** Findings that keep other files from being checked, with those files (see reportPrerequisite). */
type Prerequisites = ReadonlyMap<Finding, readonly string[] | undefined>;

/**
 * Restrict one invocation's report to the lint paths. Findings outside them stay in `unreported`,
 * where they can still satisfy an exemption. A finding or note at the root (`.`) or without a
 * locator concerns the instance rather than a file, so it is reported. An instance with targets
 * but none in the paths is n/a unless it failed while running for an exemption audit.
 * An out-of-path prerequisite that a selected target depends on is reported at the root,
 * or noted if exempted.
 */
function narrowReport(
  inv: InvocationResult,
  root: TargetRoot,
  targetsInPaths: readonly Target[],
  inPaths: (absPath: string) => boolean,
  prerequisites: Prerequisites,
): InvocationResult {
  const reported = (locator: Locator | undefined): boolean =>
    locator === undefined ||
    locator.file === "." ||
    inPaths(path.join(root.absPath, locator.file));

  if (targetsInPaths.length === 0 && inv.targetsMatched > 0 && !inv.executionFailed) {
    return {
      ruleId: inv.ruleId,
      ruleType: inv.ruleType,
      ...(inv.root !== undefined ? { root: inv.root } : {}),
      findings: [],
      unreported: inv.findings,
      notes: [],
      targetsMatched: inv.targetsMatched,
      targetsInPaths: 0,
      onEmpty: inv.onEmpty,
      remediation: inv.remediation,
      naReason: NOT_IN_PATHS,
    };
  }
  const narrowed = {
    ...inv,
    findings: inv.findings.filter((f) => reported(f.locator)),
    unreported: inv.findings.filter((f) => !reported(f.locator)),
    notes: inv.notes.filter((n) => reported(n.locator)),
    targetsInPaths: targetsInPaths.length,
  };
  // With no selected targets an out-of-path prerequisite cannot block one.
  if (targetsInPaths.length === 0) return narrowed;
  const selected = new Set(targetsInPaths.map((t) => t.relPath));
  const blockedBy = new Set<Finding>();
  for (const [finding, dependents] of prerequisites) {
    if (
      !reported(finding.locator) &&
      (dependents === undefined || dependents.some((file) => selected.has(file)))
    ) {
      blockedBy.add(finding);
    }
  }
  return { ...narrowed, blockedBy };
}

/** A configured rule instance whose type resolved and whose options passed the type's schema. */
export interface ResolvedInstance {
  entry: ResolvedRuleEntry;
  rule: RuleDescriptor<unknown>;
  canonical: string;
  viaAlias: boolean;
  options: unknown;
}

/**
 * Load the config's plugins, then resolve each entry's rule type and check its options. Lint and
 * validate-config share this, so both report the same config errors. Every invalid entry is
 * reported in one XlinterConfigError rather than stopping at the first.
 */
export async function resolveInstances(
  config: ResolvedConfig,
  entries: readonly ResolvedRuleEntry[],
): Promise<ResolvedInstance[]> {
  const registry = builtinRegistry();
  await loadPlugins(registry, config.plugins);

  const instances: ResolvedInstance[] = [];
  const errors: ConfigErrorDetail[] = [];
  for (const entry of entries) {
    const resolved = resolveType(registry, entry.type);
    if (!resolved) {
      const candidates = qualifiedTypesNamed(registry, entry.type).map((c) => `"${c}"`);
      const hint =
        config.plugins.length === 0
          ? " (no plugins configured)"
          : candidates.length > 0
            ? "; plugin rule types are qualified by their plugin specifier:" +
              ` did you mean ${candidates.join(" or ")}?`
            : "";
      errors.push({
        message: `unknown rule type "${entry.type}" for instance "${entry.id}"${hint}`,
        file: entry.definedIn,
      });
      continue;
    }
    const optionsParse = resolved.rule.meta.optionsSchema.safeParse(entry.params);
    if (!optionsParse.success) {
      for (const { message, path: issuePath } of optionsParse.error.issues.flatMap((i) =>
        flattenIssue(i),
      )) {
        errors.push({
          message: `invalid options for "${entry.id}" (${resolved.canonical}): ${message}`,
          file: entry.definedIn,
          ...(issuePath.length ? { path: `rules.${entry.id}.${issuePath.join(".")}` } : {}),
        });
      }
      continue;
    }
    instances.push({
      entry,
      rule: resolved.rule,
      canonical: resolved.canonical,
      viaAlias: resolved.viaAlias,
      options: optionsParse.data,
    });
  }
  if (errors.length > 0) throw new XlinterConfigError(errors);
  return instances;
}

/** The note for an instance whose configured type is a deprecated alias. */
export function aliasNote(instance: ResolvedInstance): Note {
  return {
    message: `rule type "${instance.entry.type}" is a deprecated alias of "${instance.canonical}"`,
    ruleId: instance.entry.id,
  };
}

/**
 * A path the caller named must exist, or a typo narrows to nothing and reads as a clean run. The
 * check is lstat-based, so a dangling symlink, which resolveTargets keeps as a target, is not
 * missing. fs.stat also reports an unreadable path as missing, hence "not found".
 */
export async function assertPathsExist(
  paths: readonly string[] | undefined,
  cwd: string,
): Promise<void> {
  const { fs } = realServices();
  const missing: ConfigErrorDetail[] = [];
  for (const p of paths ?? []) {
    const abs = path.resolve(cwd, p);
    if ((await fs.stat(abs)).nodeType === "missing") {
      missing.push({ message: `lint path not found: ${p} (${abs})` });
    }
  }
  if (missing.length > 0) throw new XlinterConfigError(missing);
}

/**
 * An id in the rules filter must name an enabled instance, or a typo filters every instance out and
 * reads as a clean run. A disabled instance is not in the resolved config, so it is rejected too.
 */
function assertRulesExist(ids: readonly string[] | undefined, config: ResolvedConfig): void {
  const missing = [...new Set(ids)].filter((id) => !config.rules.has(id));
  if (missing.length > 0) {
    throw new XlinterConfigError(
      missing.map((id) => ({
        message: `no enabled rule instance "${id}" in the resolved config`,
        file: config.file,
      })),
    );
  }
}

export interface PathStat {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: number;
  ino: number;
}

export interface PathFsOps {
  lstat(p: string): Promise<PathStat>;
  stat(p: string): Promise<Pick<PathStat, "isDirectory">>;
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<string[]>;
}

const realPathFsOps: PathFsOps = { lstat, stat, realpath, readdir };

/**
 * Whether an absolute path is a lint path or lies inside one, or undefined when no paths restrict
 * the run. Targets, finding locators, and exemption files all go through this one test.
 * `resolveTargets` keeps the configured root spelling. Match both that spelling and arguments
 * that arrive through directory aliases or case/Unicode variants, while keeping file symlinks
 * scoped to their own entry rather than their target file.
 */
export async function lintPathMatcher(
  paths: readonly string[] | undefined,
  cwd: string,
  roots: readonly TargetRoot[],
  ops: PathFsOps = realPathFsOps,
): Promise<((absPath: string) => boolean) | undefined> {
  if (!paths || paths.length === 0) return undefined;

  const realCache = new Map<string, Promise<string | undefined>>();
  const realpathCached = (p: string): Promise<string | undefined> => {
    let entry = realCache.get(p);
    if (!entry) {
      entry = ops.realpath(p).catch(() => undefined);
      realCache.set(p, entry);
    }
    return entry;
  };
  const dirCache = new Map<string, Promise<string[]>>();

  const rootAliases = (
    await Promise.all(
      roots.map(async (root) => ({
        lexical: root.absPath,
        physical: (await realpathCached(root.absPath)) ?? root.absPath,
      })),
    )
  ).filter(({ lexical, physical }) => lexical !== physical);

  const candidates = await Promise.all(
    paths.map(async (p) => {
      const resolved = path.resolve(cwd, p);
      const baseSpellings = await lintPathSpellings(resolved, realpathCached, dirCache, ops);
      const spellings = [resolved, ...baseSpellings];
      for (const candidate of baseSpellings) {
        for (const { lexical, physical } of rootAliases) {
          if (withinPath(candidate, physical)) {
            spellings.push(path.join(lexical, path.relative(physical, candidate)));
          } else if (withinPath(physical, candidate)) {
            spellings.push(lexical);
          }
        }
      }
      return spellings;
    }),
  );
  const absPaths = [...new Set(candidates.flat())];

  // Every rule instance asks about the same targets, so each path is compared only once.
  const known = new Map<string, boolean>();
  return (absPath) => {
    let inside = known.get(absPath);
    if (inside === undefined) {
      inside = absPaths.some((p) => withinPath(absPath, p));
      known.set(absPath, inside);
    }
    return inside;
  };
}

function withinPath(candidate: string, boundary: string): boolean {
  const prefix = boundary.endsWith(path.sep) ? boundary : boundary + path.sep;
  return candidate === boundary || candidate.startsWith(prefix);
}

async function lintPathSpellings(
  resolved: string,
  realpathCached: (p: string) => Promise<string | undefined>,
  dirCache: Map<string, Promise<string[]>>,
  ops: PathFsOps,
): Promise<string[]> {
  try {
    const lst = await ops.lstat(resolved);
    if (lst.isDirectory()) {
      return [(await realpathCached(resolved)) ?? resolved];
    }
    const parent = path.dirname(resolved);
    const realParent = parent === resolved ? resolved : ((await realpathCached(parent)) ?? parent);
    const base = path.basename(resolved);
    const lexical = parent === resolved ? resolved : path.join(realParent, base);
    if (!lst.isSymbolicLink()) {
      const physical = await realpathCached(resolved);
      return physical !== undefined && physical !== lexical ? [lexical, physical] : [lexical];
    }
    const spellings = [lexical];
    if (parent !== resolved) {
      const diskName = await onDiskEntryName(realParent, base, lst, dirCache, ops);
      if (diskName !== undefined) spellings.push(path.join(realParent, diskName));
    }
    try {
      if ((await ops.stat(resolved)).isDirectory()) {
        const physical = await realpathCached(resolved);
        if (physical !== undefined) spellings.push(physical);
      }
    } catch {
      // Dangling symlink or unreadable target: keep lexical spelling(s) under real parent.
    }
    return spellings;
  } catch {
    return [resolved];
  }
}

async function onDiskEntryName(
  realParent: string,
  base: string,
  lst: PathStat,
  dirCache: Map<string, Promise<string[]>>,
  ops: PathFsOps,
): Promise<string | undefined> {
  let entriesPromise = dirCache.get(realParent);
  if (!entriesPromise) {
    entriesPromise = ops.readdir(realParent).catch(() => []);
    dirCache.set(realParent, entriesPromise);
  }
  const entries = await entriesPromise;
  if (entries.includes(base)) return undefined;
  const folded = base.normalize("NFKC").toLowerCase();
  const matches = entries.filter((entry) => entry.normalize("NFKC").toLowerCase() === folded);
  if (matches.length === 1) return matches[0];
  for (const entry of matches) {
    const st = await ops.lstat(path.join(realParent, entry)).catch(() => undefined);
    if (st && st.dev === lst.dev && st.ino === lst.ino) return entry;
  }
  return undefined;
}

const BUILTIN_RULES = new Set<RuleDescriptor<unknown>>(
  builtinRules as readonly RuleDescriptor<unknown>[],
);

/**
 * Read a target's text. A file system error is about the file, so it becomes a TargetReadError;
 * anything else is a bug and passes through.
 */
async function readTarget(target: Target, services: Services): Promise<string> {
  try {
    return await services.fs.readText(target.absPath);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    const { code }: NodeJS.ErrnoException = e;
    if (code === undefined) throw e;
    throw new TargetReadError(describeReadError(e), target.relPath, code, e);
  }
}

async function runInstance(
  rule: RuleDescriptor<unknown>,
  canonicalType: string,
  entry: ResolvedRuleEntry,
  options: unknown,
  root: TargetRoot,
  matched: readonly Target[],
  services: Services,
  readCache?: ReadCache,
): Promise<{ inv: InvocationResult; prerequisites: Prerequisites }> {
  const severity = entry.severity ?? rule.meta.defaultSeverity;

  const findings: Finding[] = [];
  const notes: Note[] = [];
  let internalError: Note | undefined;
  let executionFailed = false;
  let skippedReason: string | undefined;
  let naReason: string | undefined;
  const prerequisites = new Map<Finding, readonly string[] | undefined>();

  // Kept so that a rule which catches the error does not lose the finding without a trace.
  let malformedInput: { error: unknown } | undefined;
  const checkInput = (assertInput: () => void): void => {
    try {
      assertInput();
    } catch (error) {
      malformedInput ??= { error };
      throw error;
    }
  };

  const ctx: RuleContext = {
    instanceId: entry.id,
    options,
    targets: matched,
    root,
    services,
    readText: readCache
      ? (t) => readCache.getText(t.absPath, () => readTarget(t, services))
      : (t) => readTarget(t, services),
    readDoc: readCache
      ? (t, format: DocFormat) =>
          readCache.getDoc(t.absPath, format, async () => {
            const text = await readTarget(t, services);
            return { doc: parseStructured(t.relPath, text, format), sourceLength: text.length };
          })
      : async (t, format: DocFormat) =>
          parseStructured(t.relPath, await readTarget(t, services), format),
    stat: (t) => services.fs.stat(t.absPath),
    report: (input: ReportInput) => {
      checkInput(() => assertReportInput(input));
      const finding: Finding = {
        ruleId: entry.id,
        ruleType: canonicalType,
        severity: input.severity ?? severity,
        kind: input.kind,
        message: input.message,
        locator: input.locator,
        remediation: input.remediation ?? rule.meta.remediation,
        ...(input.expected !== undefined ? { expected: input.expected } : {}),
        ...(input.found !== undefined ? { found: input.found } : {}),
        ...(input.repairHint !== undefined ? { repairHint: input.repairHint } : {}),
        ...(input.fix !== undefined ? { fix: input.fix } : {}),
        ...(input.sourceRuleId !== undefined ? { sourceRuleId: input.sourceRuleId } : {}),
        ...(input.sourceRuleAliases !== undefined
          ? { sourceRuleAliases: input.sourceRuleAliases }
          : {}),
      };
      findings.push(finding);
      if (prerequisiteFor in input) {
        const dependents = input[prerequisiteFor];
        if (dependents === undefined || Array.isArray(dependents)) {
          prerequisites.set(finding, dependents);
        }
      }
    },
    note: (message, locator) => {
      checkInput(() => assertNoteInput(message, locator));
      notes.push({ message, ruleId: entry.id, ...(locator ? { locator } : {}) });
    },
    markSkipped: (reason) => {
      skippedReason = reason;
    },
    markNotApplicable: (reason) => {
      naReason = reason;
    },
  };

  try {
    await rule.check(ctx);
    if (malformedInput) throw malformedInput.error;
  } catch (e) {
    if (e instanceof DocParseError) {
      // Target content the rule asked for is malformed or unreadable: always a deterministic
      // ERROR — the content is the thing under test, never an observability gap.
      reportPrerequisite(ctx, undefined, parseErrorReport(e));
    } else if (e instanceof UnavailableError) {
      executionFailed = true;
      if (rule.meta.onUnobservable === "skipped") {
        skippedReason = `capability unavailable: ${e.capability}`;
      } else {
        findings.push({
          ruleId: entry.id,
          ruleType: canonicalType,
          severity: "error",
          kind: "unobservable",
          message: `required capability unavailable: ${e.capability}`,
          locator: { file: "." },
          remediation:
            "Make the capability available, or declare the rule fail-open (onUnobservable: skipped).",
        });
      }
    } else {
      // A rule crash must never kill the run: surface it via the rule's
      // observability contract plus an internal-error note.
      executionFailed = true;
      const crash = describeThrown(e);
      internalError = {
        message: `internal error in ${entry.id}: ${crash.detail}`,
        ruleId: entry.id,
      };
      notes.push(internalError);
      if (rule.meta.onUnobservable === "skipped") {
        skippedReason = `rule crashed: ${crash.message}`;
      } else {
        findings.push({
          ruleId: entry.id,
          ruleType: canonicalType,
          severity: "error",
          kind: "unobservable",
          message: `rule implementation crashed: ${crash.message}`,
          locator: { file: "." },
          remediation: "This is a bug in the rule implementation — report it upstream.",
        });
      }
    }
  }

  return {
    inv: {
      ruleId: entry.id,
      ruleType: canonicalType,
      findings,
      notes,
      targetsMatched: matched.length,
      onEmpty: entry.onEmpty,
      remediation: rule.meta.remediation,
      executionFailed,
      ...(internalError !== undefined ? { internalError } : {}),
      ...(skippedReason !== undefined ? { skippedReason } : {}),
      ...(naReason !== undefined ? { naReason } : {}),
    },
    prerequisites,
  };
}

/** Testing seam used by the published fixture harness (`xlinter/testing`). */
export async function runInstanceForTesting(
  rule: RuleDescriptor<unknown>,
  entry: ResolvedRuleEntry,
  options: unknown,
  root: TargetRoot,
  targets: readonly Target[],
  services: Services,
): Promise<InvocationResult> {
  const matches = scopeMatcher(entry.include, entry.exclude);
  const matched = targets.filter((t) => matches(t.relPath));
  return (await runInstance(rule, rule.type, entry, options, root, matched, services)).inv;
}
