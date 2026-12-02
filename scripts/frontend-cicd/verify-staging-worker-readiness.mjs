import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { renderFunctionsRuntimeEnvironment } from "./materialize-functions-runtime-env.mjs";
import { NON_PRODUCTION_FIREBASE_MAPPING } from "./validate-deploy-target.mjs";

const project = NON_PRODUCTION_FIREBASE_MAPPING.projectId;
const database = `projects/${project}/databases/(default)`;
const requiredIndexes = [
  ["emailQueue", "COLLECTION", "source", "nextAttemptAt"],
  ["supportAttachments", "COLLECTION_GROUP", "state", "cleanupAfter"],
  ["supportAttachments", "COLLECTION_GROUP", "state", "deleteAfter"],
];

export function pendingWorkerIndexes(indexes) {
  return requiredIndexes.filter(([group, scope, first, second]) => !indexes.some(index =>
    index.state === "READY" && index.name?.startsWith(`${database}/collectionGroups/${group}/indexes/`) &&
    index.queryScope === scope && index.fields?.[0]?.fieldPath === first && index.fields[1]?.fieldPath === second &&
    index.fields[0].order === "ASCENDING" && index.fields[1].order === "ASCENDING" &&
    (index.fields.length === 2 || (index.fields.length === 3 && index.fields[2].fieldPath === "__name__" &&
      index.fields[2].order === "ASCENDING")),
  )).map(([group, , first, second]) => `${group}(${first}, ${second})`);
}

export function verifyWorkerConfiguration(projectNumber, bucket, emailVersion) {
  if (!/^\d+$/u.test(String(projectNumber ?? "")) || String(bucket.projectNumber) !== String(projectNumber) ||
    bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled !== true ||
    bucket.iamConfiguration?.publicAccessPrevention !== "enforced") {
    throw new Error("The Support bucket must belong to the staging project and enforce uniform access and public access prevention.");
  }
  if (emailVersion.state !== "ENABLED") throw new Error("The latest EMAIL_PROVIDER_KEY secret version must be enabled.");
}

async function waitForIndexes(getJson) {
  const path = `https://firestore.googleapis.com/v1/${database}/collectionGroups/-/indexes`;
  const deadline = Date.now() + 20 * 60_000;
  do {
    const indexes = [];
    const pages = new Set();
    let pageToken;
    do {
      const url = new URL(path);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const page = await getJson(url, "Firestore index listing");
      if (page.indexes !== undefined && !Array.isArray(page.indexes)) throw new Error("Invalid Firestore index listing.");
      indexes.push(...(page.indexes ?? []));
      pageToken = page.nextPageToken;
      if (pageToken && (pages.has(pageToken) || pages.size >= 8 || Date.now() >= deadline)) {
        throw new Error("Firestore index listing is incomplete.");
      }
      pages.add(pageToken);
    } while (pageToken);
    const pending = pendingWorkerIndexes(indexes);
    if (!pending.length) return;
    if (Date.now() + 15_000 >= deadline) throw new Error(`Worker indexes are not READY: ${pending.join(", ")}.`);
    await delay(15_000);
  } while (Date.now() < deadline);
  throw new Error("Worker index verification timed out.");
}

export async function verifyQueueBeforeActivation(token, request = fetch) {
  const now = new Date().toISOString();
  for (const source of ["admin_settings", "admin_support", "vendor_primary_administrator", "consumer_communications_v1"]) {
    const filters = [
      {field: {fieldPath: "source"}, op: "EQUAL", value: {stringValue: source}},
      {field: {fieldPath: "nextAttemptAt"}, op: "LESS_THAN_OR_EQUAL", value: {timestampValue: now}},
    ].map(fieldFilter => ({fieldFilter}));
    const response = await request(`https://firestore.googleapis.com/v1/${database}/documents:runAggregationQuery`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
      body: JSON.stringify({structuredAggregationQuery: {
        structuredQuery: {from: [{collectionId: "emailQueue"}], where: {compositeFilter: {op: "AND", filters}}, limit: 1},
        aggregations: [{alias: "jobs", count: {}}],
      }}),
    });
    if (!response.ok) throw new Error(`Queue check failed with HTTP ${response.status}.`);
    const results = (await response.json()).filter(row => row.result);
    if (results.length !== 1 || results[0].result.aggregateFields?.jobs?.integerValue !== "0") {
      throw new Error(`Cannot confirm zero due ${source} jobs. Review the queue before worker activation.`);
    }
  }
}

async function verify(mode) {
  renderFunctionsRuntimeEnvironment();
  if (!process.env.FIREBASE_TOKEN) throw new Error("FIREBASE_TOKEN is required for staging metadata verification.");
  // Reuse the pinned Firebase CLI's existing workflow credential and OAuth exchange.
  const executable = await realpath(execFileSync("which", ["firebase"], { encoding: "utf8" }).trim());
  const { getAccessToken } = createRequire(executable)("../auth");
  const token = await getAccessToken(process.env.FIREBASE_TOKEN, ["https://www.googleapis.com/auth/cloud-platform"])
    .then(result => result.access_token, () => undefined);
  if (!token) throw new Error("Could not obtain the staging metadata credential.");
  const getJson = async (url, label) => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}.`);
    return response.json();
  };
  if (mode === "--queue") {
    await verifyQueueBeforeActivation(token);
    console.log("Verified zero due jobs for the four worker sources.");
  } else if (mode === "--indexes") {
    await waitForIndexes(getJson);
    console.log("Verified all three application worker indexes are READY.");
  } else {
    const bucket = encodeURIComponent(process.env.SUPPORT_ATTACHMENTS_BUCKET.trim());
    const [metadata, storage, secret] = await Promise.all([
      getJson(`https://cloudresourcemanager.googleapis.com/v1/projects/${project}`, "Staging project metadata"),
      getJson(`https://storage.googleapis.com/storage/v1/b/${bucket}?fields=projectNumber,iamConfiguration`, "Support bucket metadata"),
      getJson(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets/EMAIL_PROVIDER_KEY/versions/latest`, "Email secret version metadata"),
    ]);
    verifyWorkerConfiguration(metadata.projectNumber, storage, secret);
    console.log("Verified the staging Support bucket and email secret metadata.");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--configuration", "--indexes", "--queue"].includes(mode)) {
    console.error("Usage: node scripts/frontend-cicd/verify-staging-worker-readiness.mjs --configuration|--indexes|--queue");
    process.exitCode = 2;
  } else {
    try {
      await verify(mode);
    } catch (error) {
      console.error(`Staging worker readiness check failed. ${error.message}`);
      process.exitCode = 1;
    }
  }
}
