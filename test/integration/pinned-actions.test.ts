import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseDocument, stringify } from "yaml";
import { lintProject } from "../../src/index.js";

/** The repository's `pinned-actions` policy against edited copies of the real workflows. */

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const ruleId = "xlinter/pinned-actions";
const workflowFiles = [".github/workflows/ci.yml", ".github/workflows/release.yml"];

interface Workflow {
  jobs: Record<string, { steps: { uses?: string }[] }>;
}

let root: string;
const workflowTexts = new Map<string, string>();

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "xlinter-pinned-actions-"));
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  for (const file of workflowFiles) {
    workflowTexts.set(file, await readFile(path.join(projectRoot, file), "utf8"));
  }
  const config = parseDocument(await readFile(path.join(projectRoot, ".xlinter.yaml"), "utf8"));
  // Keep the actual policy. This plain directory has no Git history or Markdown to lint.
  config.set("discovery", "walk");
  config.delete("adapters");
  await writeFile(path.join(root, ".xlinter.yaml"), config.toString());
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function checkWorkflows(changed?: string, change?: (workflow: Workflow) => void) {
  for (const [file, text] of workflowTexts) {
    const workflow = parse(text) as Workflow;
    if (file === changed) change?.(workflow);
    await writeFile(path.join(root, file), stringify(workflow));
  }
  const result = await lintProject({ cwd: root, rulesFilter: [ruleId] });
  // A renamed, disabled, or missing rule must not silently pass these tests.
  expect(result.instances).toHaveLength(1);
  expect(result.instances[0]).toMatchObject({ ruleId, ruleType: "nodes" });
  return result;
}

describe("repository pinned-actions policy", () => {
  it("accepts the current workflows", async () => {
    const result = await checkWorkflows();
    expect(result.findings).toEqual([]);
    expect(result.failed).toBe(false);
    expect(result.instances[0]?.outcome).toBe("pass");
  });

  it.each([
    [".github/workflows/ci.yml", "test", "actions/checkout@v7"],
    [".github/workflows/release.yml", "build", "actions/checkout@v7"],
    [".github/workflows/release.yml", "publish", "actions/setup-node@v7"],
  ])("rejects a movable tag in %s, job %s", async (file, job, uses) => {
    const result = await checkWorkflows(file, (workflow) => {
      workflow.jobs[job]!.steps.unshift({ uses });
    });
    expect(result.failed).toBe(true);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ ruleId, locator: expect.objectContaining({ file }) }),
    );
  });
});
