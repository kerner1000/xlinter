#!/usr/bin/env node
/**
 * CLI entry. process.exit lives ONLY in this file — the engine is a pure
 * library so other hosts (tests, a future MCP server) never touch exit codes.
 *
 * Exit contract:
 *   0  no error findings (warn/note/na/skipped allowed)
 *   1  at least one error finding (or warn with --fail-on warn)
 *   2  config or usage error
 *   3  internal crash (a bug in xlinter)
 */
import { parseArgs } from "node:util";
import { XlinterConfigError } from "../config/types.js";
import { describeThrownDetail } from "../rule/describe-thrown.js";
import { escapeControls } from "./formats/human.js";
import { formatConfigErrorsJson } from "./formats/json.js";
import { runLint } from "./commands/lint.js";
import { runExplain } from "./commands/explain.js";
import { runRules } from "./commands/rules.js";
import { runValidateConfig } from "./commands/validate-config.js";

const MAX_POSITIONALS = new Map([
  ["explain", 1],
  ["rules", 0],
  ["validate-config", 1],
]);

const CLI_OPTIONS = {
  config: { type: "string" },
  format: { type: "string", default: "human" },
  "fail-on": { type: "string", default: "error" },
  rules: { type: "string", multiple: true },
  "list-targets": { type: "boolean", default: false },
  "check-docs": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
} as const;

/**
 * parseArgs reports bad arguments as ERR_PARSE_ARGS_* errors: a usage error, not a crash. Any
 * other error here is a bug in CLI_OPTIONS. Node words some of its messages over several lines,
 * so they are folded into the one line a config error gets.
 */
function parseCliArgs(args: string[]) {
  try {
    return parseArgs({ args, allowPositionals: true, options: CLI_OPTIONS, tokens: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS_")) {
      throw XlinterConfigError.single((err as Error).message.replace(/\s*\n\s*/g, " "));
    }
    throw err;
  }
}

/**
 * Whether the command line asked for JSON, for the error handler. It has no parsed values to read,
 * because a rejected command line is one of the errors it reports. strict: false reads the same
 * tokens without rejecting any, so a command line that parses gets the format it would have run
 * with. An option missing its value takes the next argument, as Node reads it, so
 * `--config --format json` does not ask for JSON.
 */
function wantsJson(): boolean {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: CLI_OPTIONS,
  });
  return values.format === "json";
}

async function main(): Promise<number> {
  const { values, positionals, tokens } = parseCliArgs(process.argv.slice(2));

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.format !== "human" && values.format !== "json") {
    throw XlinterConfigError.single(`unknown --format "${values.format}" (human|json)`);
  }
  if (values["fail-on"] !== "error" && values["fail-on"] !== "warn") {
    throw XlinterConfigError.single(`unknown --fail-on "${values["fail-on"]}" (error|warn)`);
  }

  // Option values belong to their option token. A leading terminator or path commits
  // the rest of the positionals to lint, even if a file is named like a command.
  const first = tokens.find((token) => token.kind !== "option");
  const sub = first?.kind === "positional" && MAX_POSITIONALS.has(first.value) ? first.value : "lint";
  if (sub !== "lint") positionals.shift();

  // Check explicit options only. For example, --fail-on has a default on every parse.
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const lintOnly = token.name === "fail-on" || token.name === "rules" || token.name === "list-targets";
    if ((lintOnly && sub !== "lint") || (token.name === "check-docs" && sub !== "rules")) {
      throw XlinterConfigError.single(`--${token.name} is not valid for ${sub}`);
    }
  }

  const max = MAX_POSITIONALS.get(sub);
  if (max !== undefined && positionals.length > max) {
    throw XlinterConfigError.single(`unexpected argument ${JSON.stringify(positionals[max])} for ${sub}`);
  }

  const common = {
    format: values.format as "human" | "json",
    configFile: values.config,
  };

  switch (sub) {
    case "explain":
      return runExplain(positionals, common);
    case "rules":
      return runRules({ ...common, checkDocs: values["check-docs"] });
    case "validate-config":
      return runValidateConfig(positionals, common);
    default:
      return runLint(positionals, {
        ...common,
        failOn: values["fail-on"] as "error" | "warn",
        rulesFilter: values.rules?.flatMap((v) => v.split(",").map((s) => s.trim())),
        listTargets: values["list-targets"],
      });
  }
}

const USAGE = `xlinter — agent-first repository-policy linter

Usage:
  xlinter [paths...]            lint (default command)
    --config <file>             explicit config (default: nearest .xlinter.yaml)
    --format human|json         output format (json is the agent surface)
    --fail-on error|warn        what fails the run (default error)
    --rules <id,id>             run only these rule instances (repeatable)
    --list-targets              print all discovered targets and exit without running rules
                                Paths must exist but do not filter the list. --rules is ignored.
  xlinter explain <id>          print rule docs, instance settings, adapter docs, or a rule link
                                (plugin types and instances from --config or nearest config)
  xlinter rules [--check-docs]  list built-in and configured plugin rule types
                                (--check-docs verifies built-in doc pages)
  xlinter validate-config [f]   check config, rule types, options; exit 0/2

  --config and --format may precede or follow a subcommand.
  Use -- before paths to lint a file named explain, rules, or validate-config.
`;

/**
 * A reader that closes early, such as `head`, does not change the result: the rest of the output
 * is dropped and the exit code stays. Without a listener Node reports EPIPE as a crash with exit
 * code 1. Any other output error still ends that way.
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
  });
}

/**
 * Exit once stdout and stderr have handed over everything written so far. Writes to a pipe are
 * asynchronous on POSIX systems, and process.exit drops the ones still pending. Setting
 * process.exitCode instead would wait for them too, but also for any handle a plugin left open.
 */
async function exitAfterOutput(code: number): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      // Writes finish in order. After a failed one the callback still runs, and the listener
      // above has decided what the error means.
      (stream) => new Promise<void>((resolve) => stream.write("", () => resolve())),
    ),
  );
  process.exit(code);
}

function isConfigError(err: unknown): err is XlinterConfigError {
  try {
    return err instanceof XlinterConfigError;
  } catch {
    return false;
  }
}

main().then(
  (code) => exitAfterOutput(code),
  (err) => {
    if (isConfigError(err)) {
      if (wantsJson()) {
        process.stdout.write(formatConfigErrorsJson(err.details) + "\n");
      } else {
        for (const d of err.details) {
          const where = [d.file, d.path].filter(Boolean).join(" ");
          const diagnostic = `config error: ${d.message}${where ? ` (${where})` : ""}`;
          process.stderr.write(escapeControls(diagnostic) + "\n");
        }
      }
      return exitAfterOutput(2);
    }
    process.stderr.write(`internal error: ${describeThrownDetail(err)}\n`);
    return exitAfterOutput(3);
  },
);
