import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const workflowsDirectory = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const stagingWorkflowName = "frontend-ci-cd.yml";

const yaml = createRequire(new URL("../functions/package.json", import.meta.url))("js-yaml");
const stagingGate = [
  "github.event_name == 'workflow_dispatch'",
  "github.ref_name == 'staging'",
  "inputs.deploy_staging == true",
  "inputs.staging_project_id == 'parabolic-dev'",
  "(inputs.deployment_scope == 'full' || (inputs.deployment_scope == 'workers' && inputs.worker_revision == github.sha))",
].join(" && ");

test("Firebase deployment remains staging-only across every workflow", async () => {
  const workflowNames = (await readdir(workflowsDirectory))
    .filter((name) => /\.ya?ml$/u.test(name))
    .sort();
  assert.ok(workflowNames.length > 0, "at least one workflow must exist");

  const deployments = [];
  for (const workflowName of workflowNames) {
    const source = await readFile(`${workflowsDirectory}/${workflowName}`, "utf8");
    for (const [jobName, job] of Object.entries(yaml.load(source).jobs)) {
      const steps = (job.steps ?? []).filter(step => /\bfirebase deploy\b/u.test(step.run ?? ""));
      if (!steps.length) continue;
      assert.equal(workflowName, stagingWorkflowName);
      assert.equal(jobName, "staging-deploy");
      assert.equal(job.environment.name, "staging");
      assert.equal(job.if.trim().replace(/\s+/gu, " "), stagingGate);
      assert.equal(job.env.FIREBASE_PROJECT_ID, "${{ vars.FIREBASE_PROJECT_ID }}");
      assert.ok(job.steps.some(step => step.run?.includes('test "${FIREBASE_PROJECT_ID}" = "parabolic-dev"')));
      for (const step of steps) {
        for (const line of step.run.split("\n").filter(line => /\bfirebase deploy\b/u.test(line))) {
          assert.deepEqual(line.match(/--project(?:=|\s+)\S+/gu), ['--project "${FIREBASE_PROJECT_ID}"']);
          const targets = line.match(/--only\s+(\S+)/u)?.[1];
          deployments.push([targets, step.if ?? null]);
          if (targets === '"${targets}"') {
            assert.equal(step.env.DEPLOYMENT_SCOPE, "${{ inputs.deployment_scope }}");
            assert.match(step.run, /case "\$\{DEPLOYMENT_SCOPE\}" in\s+workers\) targets=functions:apiV1,functions:processEmailQueue,functions:supportAttachmentCleanupDaily ;;\s+full\) targets=functions ;;\s+\*\) exit 1 ;;\s+esac/u);
          }
        }
      }
      const deploymentPolicy = JSON.stringify({
        ...job,
        steps: job.steps.map(step => ({
          ...step,
          run: step.run?.replace(
            /^NODE_ENV=production ((?:VITE_BASE_PATH=\/(?:admin|student)\/ )?npm --prefix apps\/(?:admin|student|exam|vendor) run build)$/gmu,
            "$1",
          ),
        })),
      });
      assert.doesNotMatch(deploymentPolicy, /\bproduction\b|github\.ref_name == 'main'/u);
    }

    assert.doesNotMatch(source, /deploy_production|production_project_id|production-deploy/iu);
    assert.doesNotMatch(source, /environment:\n\s+name: production/u);
    assert.doesNotMatch(source, /--project (?:"[^"]*prod[^"]*"|[^\s]*prod[^\s]*)/iu);
  }

  assert.deepEqual(deployments, [
    ["firestore:indexes", "inputs.deployment_scope == 'full'"],
    ['"${targets}"', null],
    ["firestore:rules", "inputs.deployment_scope == 'full'"],
    ["hosting:portal,hosting:exam,hosting:vendor", "inputs.deployment_scope == 'full'"],
  ]);
});

test("manual dispatch and tracked Firebase aliases expose no production promotion input", async () => {
  const workflow = await readFile(`${workflowsDirectory}/${stagingWorkflowName}`, "utf8");
  const inputs = yaml.load(workflow).on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), ["deploy_staging", "deployment_scope", "staging_project_id", "worker_revision"]);
  assert.deepEqual(inputs.deployment_scope.options, ["workers", "full"]);
  assert.equal(inputs.deployment_scope.default, "workers");
  assert.equal(inputs.deploy_staging.default, false);

  const firebaseRc = JSON.parse(await readFile(`${repositoryRoot}/.firebaserc`, "utf8"));
  assert.equal(firebaseRc.projects.default, "parabolic-dev");
  assert.deepEqual(Object.keys(firebaseRc.targets).sort(), [
    "demo-parabolic-test",
    "parabolic-dev",
  ]);
  assert.doesNotMatch(JSON.stringify(firebaseRc), /parabolic-prod|production/iu);
});
