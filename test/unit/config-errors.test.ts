import { describe, expect, it } from "vitest";
import { validateRawConfig } from "../../src/config/schema.js";
import { XlinterConfigError } from "../../src/config/types.js";

type Detail = [path: string, message: string];

function detailsOf(config: Record<string, unknown>): Detail[] {
  try {
    validateRawConfig({ version: 1, ...config }, "c.yaml");
  } catch (error) {
    expect(error).toBeInstanceOf(XlinterConfigError);
    return (error as XlinterConfigError).details.map((d) => {
      expect(d.file).toBe("c.yaml");
      return [d.path ?? "", d.message];
    });
  }
  return [];
}

const entry = (extra: Record<string, unknown>) => ({
  rules: { x: { type: "file-pairing", left: "a", right: "b", ...extra } },
});
const markdownlint = (adapter: Record<string, unknown>) => ({ adapters: { markdownlint: adapter } });

const SEVERITY = 'Invalid option: expected one of "error"|"warn"|"note"';
const ON_EMPTY = 'Invalid option: expected one of "na"|"warn"|"error"';
const RULE_TYPE = "rule type must be kebab-case or <specifier>:<kebab-case>";
const ENTRY = 'Invalid input: expected object or "off"';
const ADAPTER_RULE = 'Invalid option: expected one of "error"|"warn"|"note"|"off"';
const ADAPTER_CONFIG = "Invalid input: expected string or record";

describe("config errors inside a rule entry", () => {
  it.each<[string, Record<string, unknown>, Detail[]]>([
    ["an unknown severity", { severity: "warning" }, [["rules.x.severity", SEVERITY]]],
    ["an unknown onEmpty", { onEmpty: "fail" }, [["rules.x.onEmpty", ON_EMPTY]]],
    [
      "targets.include as a string",
      { targets: { include: "*.md" } },
      [["rules.x.targets.include", "Invalid input: expected array, received string"]],
    ],
    [
      "a non-string targets.include item",
      { targets: { include: [1] } },
      [["rules.x.targets.include.0", "Invalid input: expected string, received number"]],
    ],
    [
      "targets as a list",
      { targets: ["*.md"] },
      [["rules.x.targets", "Invalid input: expected object, received array"]],
    ],
    ["a non-string type", { type: 5 }, [["rules.x.type", "Invalid input: expected string, received number"]]],
    [
      "two bad keys",
      { severity: "warning", onEmpty: "fail" },
      [["rules.x.severity", SEVERITY], ["rules.x.onEmpty", ON_EMPTY]],
    ],
    [
      "a malformed type next to another bad key",
      { type: "File_Pairing", severity: "warning" },
      [["rules.x.type", RULE_TYPE], ["rules.x.severity", SEVERITY]],
    ],
    [
      "an unknown targets key next to another bad key",
      { targets: { includes: ["*.md"] }, severity: "warning" },
      [["rules.x.severity", SEVERITY], ["rules.x.targets", 'Unrecognized key: "includes"']],
    ],
  ])("names the key for %s", (_name, extra, expected) => {
    expect(detailsOf(entry(extra))).toEqual(expected);
  });

  it.each([true, "on", null, 5, ["a"]])("says what a rule entry may be when it is %j", (value) => {
    expect(detailsOf({ rules: { x: value } })).toEqual([["rules.x", ENTRY]]);
  });

  it("keeps the messages that were already specific", () => {
    expect(detailsOf(entry({ type: "File_Pairing" }))).toEqual([["rules.x.type", RULE_TYPE]]);
    expect(detailsOf(entry({ targets: { includes: ["*.md"] } }))).toEqual([
      ["rules.x.targets", 'Unrecognized key: "includes"'],
    ]);
    expect(detailsOf({ rules: 5 })).toEqual([["rules", "Invalid input: expected record, received number"]]);
  });
});

describe("config errors inside the markdownlint adapter", () => {
  it.each(["warning", false, { line_length: 100 }])("lists the allowed values for a rule set to %j", (value) => {
    expect(detailsOf(markdownlint({ rules: { MD013: value } }))).toEqual([
      ["adapters.markdownlint.rules.MD013", ADAPTER_RULE],
    ]);
  });

  it.each([5, null, ["a"]])("says what config may be when it is %j", (value) => {
    expect(detailsOf(markdownlint({ config: value }))).toEqual([["adapters.markdownlint.config", ADAPTER_CONFIG]]);
  });
});

it("reports every failing union of one config", () => {
  expect(
    detailsOf({
      rules: { x: true, y: { severity: "warning" } },
      ...markdownlint({ rules: { MD013: "warning" } }),
    }),
  ).toEqual([
    ["rules.x", ENTRY],
    ["rules.y.severity", SEVERITY],
    ["adapters.markdownlint.rules.MD013", ADAPTER_RULE],
  ]);
});
