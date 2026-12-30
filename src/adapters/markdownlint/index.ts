import path from "node:path";
import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import type { Configuration } from "markdownlint";
import type { ResolvedMarkdownlintAdapterConfig } from "../../config/types.js";
import { describeThrown } from "../../rule/describe-thrown.js";
import { describeReadError, targetReadMessage } from "../../rule/parse-error.js";
import type { Finding, Note, Severity, Target, TargetRoot } from "../../rule/types.js";
import type { InvocationResult } from "../../engine/aggregate.js";

interface MarkdownlintError {
  lineNumber: number;
  ruleNames: string[];
  ruleDescription: string;
  ruleInformation?: string;
  errorDetail?: string | null;
  errorContext?: string | null;
  errorRange?: [number, number] | null;
  fixInfo?: unknown;
}

type Lint = (options: unknown) => Promise<Record<string, MarkdownlintError[]>>;
type ReadConfig = typeof import("markdownlint/promise").readConfig;

/**
 * First adapter: markdownlint via its native Node library (exact-pinned
 * dependency). Markdownlint loads the config before xlinter applies rule
 * overrides.
 */
export async function runMarkdownlint(
  cfg: ResolvedMarkdownlintAdapterConfig,
  root: TargetRoot,
  mdTargets: readonly Target[],
): Promise<InvocationResult> {
  const findings: Finding[] = [];
  const notes: Note[] = [];
  const base: Omit<InvocationResult, "findings" | "notes"> = {
    ruleId: "markdownlint",
    ruleType: "markdownlint",
    targetsMatched: mdTargets.length,
    onEmpty: "na",
    remediation: "Fix the markdown per the upstream rule's guidance.",
  };

  let markdownlint: {
    lint: Lint;
    readConfig: ReadConfig;
  };
  try {
    if (cfg.catalogError) throw cfg.catalogError;
    markdownlint = (await import("markdownlint/promise")) as typeof markdownlint;
  } catch (e) {
    if (cfg.onUnavailable === "skipped") {
      return { ...base, findings, notes, skippedReason: `markdownlint unavailable: ${(e as Error).message}` };
    }
    findings.push({
      ruleId: "markdownlint",
      ruleType: "markdownlint",
      severity: "error",
      kind: "unobservable",
      message: `markdownlint library could not be loaded: ${(e as Error).message}`,
      locator: { file: "." },
      remediation: "Reinstall dependencies, or set adapters.markdownlint.onUnavailable: skipped.",
    });
    return { ...base, findings, notes };
  }

  if (mdTargets.length === 0) {
    return { ...base, findings, notes, naReason: "no markdown targets" };
  }

  let mdConfig: Record<string, unknown> = {};
  const config = cfg.config;
  if (typeof config?.value === "string") {
    const cfgPath = path.resolve(path.dirname(config.definedIn), config.value);
    try {
      mdConfig = await readMarkdownlintConfig(markdownlint.readConfig, cfgPath);
    } catch (e) {
      const file = path.relative(root.absPath, cfgPath).split(path.sep).join("/") || ".";
      findings.push({
        ruleId: "markdownlint",
        ruleType: "markdownlint",
        severity: "error",
        kind: "parse-error",
        message: `cannot read markdownlint config ${file}: ${(e as Error).message}`,
        locator: { file },
        remediation: "Check the adapters.markdownlint.config path, syntax, and extends references.",
      });
      return { ...base, findings, notes };
    }
  } else if (config) {
    mdConfig = { ...config.value };
  }

  for (const [key, sev] of Object.entries(cfg.rules)) {
    if (sev !== "off") continue;
    // Upstream applies keys in order. Reinsert an existing key after any aliases or tags
    // that would otherwise turn the rule back on.
    delete mdConfig[key];
    mdConfig[key] = false;
  }

  // Lint each file on its own, because upstream drops every result of a call in which a rule
  // crashes. Results are collected in target order.
  const linted: LintedFile[] = [];
  for (let i = 0; i < mdTargets.length; i += CONCURRENCY) {
    const group = mdTargets.slice(i, i + CONCURRENCY);
    linted.push(...(await Promise.all(group.map((t) => lintFile(markdownlint.lint, t, mdConfig)))));
  }

  for (const { file, errors, failures, note } of linted) {
    for (const failure of failures) {
      findings.push(failure);
    }
    if (note) notes.push(note);
    for (const err of errors) {
      const canonical = err.ruleNames[0] ?? "unknown";
      const severity = severityFor(err.ruleNames, cfg);
      if (severity === undefined) continue; // override says off (post-filter safety net)
      const message =
        err.ruleDescription + (err.errorDetail ? `: ${err.errorDetail}` : "");
      findings.push({
        ruleId: `markdownlint/${canonical}`,
        ruleType: "markdownlint",
        severity,
        kind: "mismatch",
        message,
        locator: {
          file,
          line: err.lineNumber,
          ...(err.errorRange
            ? {
                column: err.errorRange[0],
                endColumn: err.errorRange[0] + err.errorRange[1],
              }
            : {}),
        },
        remediation:
          err.ruleInformation !== undefined
            ? `Fix per the upstream rule doc: ${err.ruleInformation}`
            : "Fix the markdown per the upstream rule's guidance.",
        sourceRuleId: canonical,
        sourceRuleAliases: err.ruleNames.slice(1),
        ...(err.fixInfo !== undefined && err.fixInfo !== null ? { fix: err.fixInfo } : {}),
      });
    }
  }

  return { ...base, findings, notes };
}

/** How many files are read and linted at once, as in markdownlint's own file loop. */
const CONCURRENCY = 8;

interface LintedFile {
  file: string;
  errors: MarkdownlintError[];
  /** What kept the file from being fully checked. */
  failures: Finding[];
  note?: Note;
}

async function lintFile(lint: Lint, target: Target, config: object): Promise<LintedFile> {
  const file = target.relPath;
  let text: string;
  try {
    text = await fs.promises.readFile(target.absPath, "utf8");
  } catch (e) {
    const unreadable: Finding = {
      ruleId: "markdownlint",
      ruleType: "markdownlint",
      severity: "error",
      kind: "parse-error",
      message: targetReadMessage(describeReadError(e as NodeJS.ErrnoException)),
      locator: { file },
      remediation:
        "Make the file readable (check its permissions, or where it points if it is a symlink), " +
        "or exclude it with ignore.",
    };
    return { file, errors: [], failures: [unreadable] };
  }

  const run = async (handleRuleFailures: boolean): Promise<MarkdownlintError[]> =>
    (await lint({ strings: { [file]: text }, config, handleRuleFailures }))[file] ?? [];
  try {
    return { file, errors: await run(false), failures: [] };
  } catch (e) {
    const { detail, message } = describeThrown(e);
    // Lint again for the other rules' findings. This time upstream records a crash as an ordinary
    // error, but not if a comment turns the rule off at line 1, so the first run has to detect it.
    const errors: MarkdownlintError[] = [];
    const failures: Finding[] = [];
    for (const err of await run(true).catch((): MarkdownlintError[] => [])) {
      if (err.errorDetail?.startsWith(CRASH_DETAIL)) {
        failures.push(crashFinding(file, err.errorDetail.slice(CRASH_DETAIL.length), err.ruleNames));
      } else {
        errors.push(err);
      }
    }
    if (failures.length === 0) failures.push(crashFinding(file, message));
    const note = {
      message: `internal error in markdownlint: ${detail}`,
      ruleId: "markdownlint",
      locator: { file },
    };
    return { file, errors, failures, note };
  }
}

/** How the pinned markdownlint starts the detail of a crash it records with handleRuleFailures. */
const CRASH_DETAIL = "This rule threw an exception: ";

/** Always an error, like a crash of xlinter's own rules: the file was not fully checked. */
function crashFinding(file: string, message: string, ruleNames: readonly string[] = []): Finding {
  const [canonical, ...aliases] = ruleNames;
  return {
    ruleId: canonical === undefined ? "markdownlint" : `markdownlint/${canonical}`,
    ruleType: "markdownlint",
    severity: "error",
    kind: "unobservable",
    message: `rule implementation crashed: ${message}`,
    locator: { file },
    remediation:
      "Check the rule's options in the markdownlint config. If they are valid, this is a bug in " +
      "markdownlint: report it upstream, and turn the rule off or exclude the file with ignore.",
    ...(canonical === undefined ? {} : { sourceRuleId: canonical, sourceRuleAliases: aliases }),
  };
}

function readMarkdownlintConfig(readConfig: ReadConfig, file: string): Promise<Configuration> {
  const seen = new Set<string>();
  // The parser receives only text. Upstream parses one file before requesting its parent.
  let currentFile = file;
  return readConfig(file, [(text) => parseMarkdownlintConfig(text, currentFile)], {
    access(configFile, callback) {
      // Node passes null on success; markdownlint's callback types omit it.
      fs.access(configFile, callback as (error: NodeJS.ErrnoException | null) => void);
    },
    accessSync: fs.accessSync,
    readFileSync: (configFile) => fs.readFileSync(configFile, "utf8"),
    readFile(configFile, _encoding, callback) {
      // Each config extends at most one parent, so a repeated path is a cycle.
      const resolved = path.resolve(configFile);
      if (seen.has(resolved)) {
        callback(new Error(`markdownlint config extends cycle at ${resolved}`), "");
        return;
      }
      seen.add(resolved);
      currentFile = resolved;
      fs.readFile(configFile, "utf8", callback as (error: NodeJS.ErrnoException | null, text: string) => void);
    },
  });
}

function parseMarkdownlintConfig(text: string, file: string): Configuration {
  let parsed: unknown;
  if (file.endsWith(".json")) {
    // Only JSON whitespace counts as an empty file.
    if (/^[ \t\r\n]*$/.test(text)) return {};
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Invalid JSON. Use a YAML file for # comments. ${(error as Error).message}`);
    }
  } else {
    parsed = parseYaml(text);
  }
  if (parsed === null) return {};
  if (typeof parsed !== "object" || Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw new Error("markdownlint config must be an object");
  }
  const config = parsed as Configuration;
  const reference = config.extends;
  if (reference != null && typeof reference !== "string") {
    throw new Error("extends must be a string");
  }
  if (reference?.includes("\0")) {
    throw new Error("extends must not contain NUL bytes");
  }
  return config;
}

/** Severity for an error: any override key matching any of the rule's names wins. */
function severityFor(
  ruleNames: readonly string[],
  cfg: ResolvedMarkdownlintAdapterConfig,
): Severity | undefined {
  for (const [key, sev] of Object.entries(cfg.rules)) {
    if (ruleNames.some((n) => n.toLowerCase() === key.toLowerCase())) {
      return sev === "off" ? undefined : sev;
    }
  }
  return cfg.severity;
}
