import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { lintProject } from "../../src/index.js";

/** docs/rules/node-table.md: `closedWorld` requires non-empty `rows`. */

const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function lintTable(rows: object | undefined) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-closed-world-")));
  dirs.push(cwd);
  await writeFile(path.join(cwd, "alerts.yaml"), "rules: [{ uid: errors }]\n");
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
    version: 1, discovery: "walk",
    rules: {
      alerts: {
        type: "node-table", targets: { include: ["alerts.yaml"] },
        parse: "yaml", select: "$.rules[*]", key: "$.uid", closedWorld: true, rows,
      },
    },
  }));
  return lintProject({ cwd });
}

it.each([["omitted", undefined], ["empty", {}]])(
  "rejects closedWorld as a config error when rows is %s",
  async (_name, rows) => {
    await expect(lintTable(rows)).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{ message: expect.stringContaining("closedWorld") }],
    });
  },
);

it("accepts closedWorld with a row for every key", async () => {
  expect((await lintTable({ errors: { uid: { eq: "errors" } } })).findings).toEqual([]);
});
