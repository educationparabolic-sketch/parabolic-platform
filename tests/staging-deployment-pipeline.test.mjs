import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  FUNCTIONS_RUNTIME_KEYS,
  FunctionsRuntimeEnvironmentError,
  renderFunctionsRuntimeEnvironment,
} from "../scripts/frontend-cicd/materialize-functions-runtime-env.mjs";
import { pendingWorkerIndexes, verifyQueueBeforeActivation, verifyWorkerConfiguration } from "../scripts/frontend-cicd/verify-staging-worker-readiness.mjs";

const workflowPath = fileURLToPath(
  new URL("../.github/workflows/frontend-ci-cd.yml", import.meta.url),
);

function createStagingEnvironment() {
  return {
    APP_CHECK_MODE: "pending_provisioning",
    VITE_APP_CHECK_MODE: "pending_provisioning",
    APP_CHECK_ALLOWED_APP_IDS: "1:123456789012:web:staging",
    PARABOLIC_DEPLOY_BRANCH: "staging",
    PARABOLIC_BUILD_ENVIRONMENT: "staging",
    FIREBASE_PROJECT_ID: "parabolic-dev",
    FIREBASE_SITE_PORTAL: "parabolic-dev",
    FIREBASE_SITE_EXAM: "parabolic-dev-40ec9",
    FIREBASE_SITE_VENDOR: "parabolic-dev-vendor",
    VITE_FIREBASE_API_KEY: `AIza${"a".repeat(24)}`,
    VITE_FIREBASE_AUTH_DOMAIN: "parabolic-dev.firebaseapp.com",
    VITE_FIREBASE_PROJECT_ID: "parabolic-dev",
    VITE_FIREBASE_APP_ID: "1:123456789012:web:staging",
    VITE_FIREBASE_AUTH_EMULATOR_URL: "",
    VITE_FIREBASE_STORAGE_BUCKET: "parabolic-dev.firebasestorage.app",
    VITE_FIREBASE_MESSAGING_SENDER_ID: "123456789012",
    VITE_FIREBASE_MEASUREMENT_ID: "",
    VITE_API_BASE_URL: "",
    VITE_CDN_BASE_URL: "https://storage.googleapis.com/parabolic-dev.firebasestorage.app",
    VITE_PORTAL_BASE_URL: "https://portal.staging.invalid",
    VITE_EXAM_BASE_URL: "https://exam.staging.invalid",
    VITE_VENDOR_BASE_URL: "https://vendor.staging.invalid",
    VITE_DATA_MODE: "live",
    VITE_EXAM_DEV_MOCK_ENTRY: "false",
    VITE_RELEASE_ID: "gha-123-1",
    VITE_RELEASE_COMMIT_SHA: "a".repeat(40),
    VITE_RELEASE_BUILT_AT: "2026-08-18T12:00:00Z",
    PROJECT_ID: "parabolic-dev",
    NODE_ENV: "staging",
    APP_BASE_URL: "https://portal.staging.invalid",
    EXAM_BASE_URL: "https://exam.staging.invalid",
    VENDOR_BASE_URL: "https://vendor.staging.invalid",
    CDN_BASE_URL: "https://storage.googleapis.com/parabolic-dev.firebasestorage.app",
    QUESTION_ASSETS_BUCKET: "parabolic-dev-question-assets",
    REPORTS_BUCKET: "parabolic-dev-reports",
    SUPPORT_ATTACHMENTS_BUCKET: "parabolic-dev-support-attachments",
    SUPPORT_NOTIFICATION_EMAIL: "support@example.test",
    EMAIL_FROM_ADDRESS: "sender@example.test",
    RELEASE_ID: "gha-123-1",
    RELEASE_COMMIT_SHA: "a".repeat(40),
    RELEASE_BUILT_AT: "2026-08-18T12:00:00Z",
  };
}

test("staging deployment is manual, project-confirmed, protected, and ordered", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const jobStart = workflow.indexOf("  staging-deploy:");
  assert.ok(jobStart > 0, "staging deploy job must exist");
  const job = workflow.slice(jobStart);

  assert.match(job, /needs: \[frontend-ci, backend-ci\]/u);
  assert.match(job, /github\.event_name == 'workflow_dispatch'/u);
  assert.match(job, /github\.ref_name == 'staging'/u);
  assert.match(job, /inputs\.deploy_staging == true/u);
  assert.match(job, /inputs\.staging_project_id == 'parabolic-dev'/u);
  assert.match(job, /environment:\n      name: staging/u);
  assert.match(job, /FIREBASE_CLI_VERSION: "15\.9\.0"/u);
  assert.doesNotMatch(job, /github\.ref_name == 'dev'|github\.ref_name == 'main'/u);

  const functionsDeploy = job.indexOf("name: Deploy staging Functions");
  const configuration = job.indexOf("name: Verify staging worker configuration");
  const indexes = job.indexOf("name: Deploy staging Firestore indexes");
  const ready = job.indexOf("name: Wait for staging worker indexes");
  const firestoreDeploy = job.indexOf("name: Deploy staging Firestore rules");
  const hostingDeploy = job.indexOf("name: Deploy staging Hosting bundles");
  const stagingSmoke = job.indexOf("name: Run post-deploy staging smoke");
  assert.ok(configuration > 0 && configuration < indexes && indexes < ready && ready < functionsDeploy);
  assert.ok(functionsDeploy < firestoreDeploy);
  assert.ok(firestoreDeploy < hostingDeploy);
  assert.ok(hostingDeploy < stagingSmoke);

  assert.ok(job.indexOf("verify-staging-worker-readiness.mjs --queue") > ready && job.indexOf("verify-staging-worker-readiness.mjs --queue") < functionsDeploy);
  assert.ok(job.includes("inputs.worker_revision == github.sha"));
  assert.ok(job.includes("workers) targets=functions:apiV1,functions:processEmailQueue,functions:supportAttachmentCleanupDaily ;;"));
  assert.ok(job.includes('full) targets=functions ;;'));
  assert.ok(job.includes('--only "${targets}" --non-interactive'));
  for (const name of ["Deploy staging Firestore indexes", "Deploy staging Firestore rules", "Deploy staging Hosting bundles", "Run post-deploy staging smoke"]) {
    assert.ok(job.includes(`name: ${name}\n        if: inputs.deployment_scope == 'full'`));
  }
  assert.match(job, /--project "\$\{FIREBASE_PROJECT_ID\}" --only firestore:indexes/u);
  assert.match(job, /--project "\$\{FIREBASE_PROJECT_ID\}" --only firestore:rules/u);
  assert.match(
    job,
    /--project "\$\{FIREBASE_PROJECT_ID\}" --only hosting:portal,hosting:exam,hosting:vendor/u,
  );
  assert.equal((job.match(/--non-interactive/gu) ?? []).length, 4);
  assert.equal((job.match(/--token "\$\{FIREBASE_TOKEN\}"/gu) ?? []).length, 5);
  assert.match(job, /materialize-functions-runtime-env\.mjs --write/u);
  assert.match(job, /materialize-functions-runtime-env\.mjs --remove/u);
  assert.match(job, /npm run smoke:staging/u);
  assert.match(job.slice(stagingSmoke), /FIREBASE_TOKEN: ""/u);
  assert.doesNotMatch(job.slice(stagingSmoke), /\$\{\{ secrets\.FIREBASE_TOKEN \}\}/u);
});

test("Functions runtime dotenv contains only validated non-secret staging values", () => {
  const environment = createStagingEnvironment();
  environment.FIREBASE_TOKEN = "must-not-be-written";
  environment.STRIPE_SECRET_KEY = "must-not-be-written";
  environment.EMAIL_PROVIDER_KEY = "must-not-be-written";

  const rendered = renderFunctionsRuntimeEnvironment(environment);
  const keys = rendered
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(0, line.indexOf("=")));

  assert.deepEqual(keys, [...FUNCTIONS_RUNTIME_KEYS]);
  assert.doesNotMatch(rendered, /FIREBASE_TOKEN|STRIPE_SECRET_KEY|EMAIL_PROVIDER_KEY|must-not-be-written/u);
  assert.match(rendered, /^PROJECT_ID=parabolic-dev$/mu);
  assert.match(rendered, /^NODE_ENV=staging$/mu);
  assert.match(rendered, /^RELEASE_ID=gha-123-1$/mu);
  assert.match(rendered, /^SUPPORT_ATTACHMENTS_BUCKET=parabolic-dev-support-attachments$/mu);
  assert.match(rendered, /^SUPPORT_NOTIFICATION_EMAIL=support@example\.test$/mu);
  assert.match(rendered, /^EMAIL_FROM_ADDRESS=sender@example\.test$/mu);
});

test("staging worker configuration rejects shared buckets and invalid sender settings", () => {
  const input = createStagingEnvironment();
  assert.throws(() => renderFunctionsRuntimeEnvironment({...input, SUPPORT_ATTACHMENTS_BUCKET: input.REPORTS_BUCKET}), /dedicated/u);
  assert.throws(() => renderFunctionsRuntimeEnvironment({...input, SUPPORT_NOTIFICATION_EMAIL: ""}), /required/u);
  assert.throws(() => renderFunctionsRuntimeEnvironment({...input, EMAIL_FROM_ADDRESS: "sender@example.test#comment"}), /single email/u);
  const bucket = {projectNumber: "123", iamConfiguration: {uniformBucketLevelAccess: {enabled: true}, publicAccessPrevention: "enforced"}};
  assert.doesNotThrow(() => verifyWorkerConfiguration("123", bucket, {state: "ENABLED"}));
  assert.throws(() => verifyWorkerConfiguration("456", bucket, {state: "ENABLED"}), /staging project/u);
  assert.throws(() => verifyWorkerConfiguration("123", {...bucket, iamConfiguration: {}}, {state: "ENABLED"}), /uniform access/u);
  assert.throws(() => verifyWorkerConfiguration("123", bucket, {state: "DISABLED"}), /must be enabled/u);
});

test("all exact default-database worker indexes must be READY", async () => {
  const definitions = JSON.parse(await readFile(new URL("../firestore.indexes.json", import.meta.url), "utf8")).indexes;
  const indexes = definitions.filter(index => ["emailQueue", "supportAttachments"].includes(index.collectionGroup)).map((index, id) => ({
    ...index,
    name: `projects/parabolic-dev/databases/(default)/collectionGroups/${index.collectionGroup}/indexes/${id}`,
    state: "READY",
    fields: [...index.fields, {fieldPath: "__name__", order: "ASCENDING"}],
  }));
  assert.equal(indexes.length, 3);
  assert.deepEqual(pendingWorkerIndexes(indexes), []);
  assert.equal(pendingWorkerIndexes(indexes.slice(1)).length, 1);
  assert.equal(pendingWorkerIndexes(indexes.map(index => ({...index, state: "CREATING"}))).length, 3);
  assert.equal(pendingWorkerIndexes(indexes.map(index => ({...index, name: index.name.replace("(default)", "isolated")}))).length, 3);
  assert.equal(pendingWorkerIndexes(indexes.map(index => ({...index, fields: [...index.fields].reverse()}))).length, 3);
});

test("Functions runtime dotenv rejects non-staging targets and line injection", () => {
  const production = createStagingEnvironment();
  production.PARABOLIC_DEPLOY_BRANCH = "main";
  production.PARABOLIC_BUILD_ENVIRONMENT = "production";
  production.NODE_ENV = "production";
  assert.throws(() => renderFunctionsRuntimeEnvironment(production));

  const injected = createStagingEnvironment();
  injected.RELEASE_ID = "gha-123-1\nLEAK=value";
  injected.VITE_RELEASE_ID = injected.RELEASE_ID;
  assert.throws(
    () => renderFunctionsRuntimeEnvironment(injected),
    (error) =>
      error instanceof FunctionsRuntimeEnvironmentError ||
      /invalid release ID|invalid control character/u.test(error.message),
  );
});

test("worker activation requires a zero due count for every scheduled source", async () => {
  const sources = [];
  await verifyQueueBeforeActivation("test", async (url, options) => {
    assert.ok(url.endsWith("/databases/(default)/documents:runAggregationQuery"));
    const {structuredQuery} = JSON.parse(options.body).structuredAggregationQuery;
    assert.deepEqual(structuredQuery.from, [{collectionId: "emailQueue"}]);
    assert.equal(structuredQuery.limit, 1);
    const [source, due] = structuredQuery.where.compositeFilter.filters.map(filter => filter.fieldFilter);
    assert.equal(source.field.fieldPath, "source");
    sources.push(source.value.stringValue);
    assert.equal(due.field.fieldPath, "nextAttemptAt");
    assert.equal(due.op, "LESS_THAN_OR_EQUAL");
    assert.ok(Number.isFinite(Date.parse(due.value.timestampValue)));
    return Response.json([{result: {aggregateFields: {jobs: {integerValue: "0"}}}}]);
  });
  assert.deepEqual(sources, ["admin_settings", "admin_support", "vendor_primary_administrator", "consumer_communications_v1"]);
  for (const rows of [[], [{result: {}}], [{result: {aggregateFields: {jobs: {integerValue: "1"}}}}]]) {
    await assert.rejects(verifyQueueBeforeActivation("test", async () => Response.json(rows)), /zero due/u);
  }
  await assert.rejects(verifyQueueBeforeActivation("test", async () => new Response(null, {status: 403})), /HTTP 403/u);
});
