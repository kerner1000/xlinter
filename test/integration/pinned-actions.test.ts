import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, parseDocument, stringify } from "yaml";
import { lintProject } from "../../src/index.js";

/** Check the repository's workflows and exercise its pinning policy against edited copies. */

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const ruleId = "xlinter/pinned-actions";
const workflowFiles = [".github/workflows/ci.yml", ".github/workflows/release.yml"];

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
}

interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "xlinter-pinned-actions-"));
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  for (const file of workflowFiles) {
    await copyFile(path.join(projectRoot, file), path.join(root, file));
  }
  const config = parseDocument(await readFile(path.join(projectRoot, ".xlinter.yaml"), "utf8"));
  // Keep the actual policy. This plain directory has no Git history or Markdown to lint.
  config.set("discovery", "walk");
  config.delete("adapters");
  await writeFile(path.join(root, ".xlinter.yaml"), config.toString());
});

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function readWorkflow(file: string): Promise<Workflow> {
  return parse(await readFile(path.join(root, file), "utf8")) as Workflow;
}

async function addWorkflow(file: string, jobs: Record<string, unknown>) {
  await writeFile(path.join(root, file), stringify({ on: "push", jobs }));
}

async function checkWorkflows() {
  const result = await lintProject({ cwd: root, rulesFilter: [ruleId] });
  // A renamed, disabled, or missing rule must not silently pass these tests.
  expect(result.instances).toHaveLength(1);
  expect(result.instances[0]).toMatchObject({ ruleId, ruleType: "nodes" });
  return result;
}

async function expectUnpinned(file: string, docPath: string) {
  const result = await checkWorkflows();
  expect(result.failed).toBe(true);
  expect(result.findings).toMatchObject([{ ruleId, kind: "mismatch", locator: { file, docPath } }]);
}

describe("repository checkout credentials", () => {
  it.each(workflowFiles)("disables credential persistence in %s", async (file) => {
    const workflow = await readWorkflow(file);
    const checkouts = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.toLowerCase().startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe(false);
  });
});

describe("repository pinned-actions policy", () => {
  const pinnedJob = { uses: `acme/shared/.github/workflows/build.yml@${"a".repeat(40)}` };
  const invalidPins = ["a".repeat(39), "a".repeat(41), "A".repeat(40), `${"a".repeat(40)}-tag`];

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
    const workflow = await readWorkflow(file);
    workflow.jobs[job]!.steps!.unshift({ uses });
    await writeFile(path.join(root, file), stringify(workflow));
    await expectUnpinned(file, `$.jobs.${job}.steps[0].uses`);
  });

  it.each([
    "actions/checkout@v7",
    ...invalidPins.map((pin) => `actions/checkout@${pin}`),
    "./.github/actions/build",
    `docker://example.com/image@sha256:${"a".repeat(64)}`,
  ])("rejects step reference %s in a new .yml workflow", async (uses) => {
    const file = ".github/workflows/extra.yml";
    const steps = [{ run: "echo ok" }, { uses }];
    await addWorkflow(file, { test: { "runs-on": "ubuntu-latest", steps } });
    await expectUnpinned(file, "$.jobs.test.steps[1].uses");
  });

  it.each([
    "acme/shared/.github/workflows/build.yml@main",
    "acme/shared/.github/workflows/build.yml@v1",
    ...invalidPins.map((pin) => `acme/shared/.github/workflows/build.yml@${pin}`),
    "./.github/workflows/build.yml",
  ])("rejects job reference %s in a new .yaml workflow", async (uses) => {
    const file = ".github/workflows/extra.yaml";
    await addWorkflow(file, { build: pinnedJob, call: { uses } });
    await expectUnpinned(file, "$.jobs.call.uses");
  });

  it("accepts a pinned reusable workflow and a run-only workflow", async () => {
    const test = { "runs-on": "ubuntu-latest", steps: [{ run: "echo ok" }] };
    await addWorkflow(".github/workflows/call.yaml", { build: pinnedJob });
    await addWorkflow(".github/workflows/run.yml", { test });
    const result = await checkWorkflows();
    expect(result.findings).toEqual([]);
    expect(result.failed).toBe(false);
  });
});
