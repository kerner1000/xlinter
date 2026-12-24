import path from "node:path";
import fs from "node:fs";
import { getSystemErrorMap } from "node:util";
import { parse as parseYaml } from "yaml";
import type { Configuration } from "markdownlint";
import type { ResolvedMarkdownlintAdapterConfig } from "../../config/types.js";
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
    lint: (options: unknown) => Promise<Record<string, MarkdownlintError[]>>;
    readConfig: ReadConfig;
  };
  try {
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

  // "off" overrides are pushed into the upstream config so disabled rules are
  // not even computed; upstream accepts rule ids and aliases as keys natively.
  for (const [key, sev] of Object.entries(cfg.rules)) {
    if (sev === "off") mdConfig[key] = false;
  }

  const byPath = new Map(mdTargets.map((t) => [t.absPath, t.relPath]));
  const unreadable = new Map<string, NodeJS.ErrnoException>();
  const results = await markdownlint.lint({
    files: mdTargets.map((t) => t.absPath),
    config: mdConfig,
    // Upstream stops at the first file it cannot read, so read errors are collected here instead
    // and the file is linted as empty. Its result is dropped below.
    fs: {
      readFile(file: string, _encoding: string, callback: (error: null, text: string) => void) {
        fs.readFile(file, "utf8", (error, text) => {
          if (error) unreadable.set(file, error);
          callback(null, error ? "" : text);
        });
      },
    },
  });

  for (const [file, error] of unreadable) {
    findings.push({
      ruleId: "markdownlint",
      ruleType: "markdownlint",
      severity: "error",
      kind: "parse-error",
      message: `cannot read target: ${describeReadError(error)}`,
      locator: { file: byPath.get(file) ?? file },
      remediation:
        "Make the file readable (check its permissions, or where it points if it is a symlink), " +
        "or exclude it with ignore.",
    });
  }

  for (const [file, errors] of Object.entries(results)) {
    if (unreadable.has(file)) continue;
    const relPath = byPath.get(file) ?? file;
    for (const err of errors ?? []) {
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
          file: relPath,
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

/** Node's own message repeats the absolute path, which the finding's locator already names. */
function describeReadError({ code, errno, message }: NodeJS.ErrnoException): string {
  const description = errno === undefined ? undefined : getSystemErrorMap().get(errno)?.[1];
  return description === undefined ? message : `${code}: ${description}`;
}

function readMarkdownlintConfig(readConfig: ReadConfig, file: string): Promise<Configuration> {
  const seen = new Set<string>();
  return readConfig(file, [parseMarkdownlintConfig], {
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
      fs.readFile(configFile, "utf8", callback as (error: NodeJS.ErrnoException | null, text: string) => void);
    },
  });
}

function parseMarkdownlintConfig(text: string): Configuration {
  const parsed: unknown = parseYaml(text);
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
