import {
  seedSettingsCommunicationAuthority, registerSettingsAuthorityTests,
} from "./helpers/settingsCommunicationAuthority";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import * as gcpMetadata from "gcp-metadata";
import {Timestamp} from "firebase-admin/firestore";
import {
  AdminSettingsCommunicationService,
  buildAdminSettingsCommunicationDocument,
} from "../services/adminSettingsCommunication";
import {
  EmailDeliveryProvider,
  EmailDeliveryProviderError,
  EmailDeliveryMessage,
  SendGridEmailProvider,
} from "../services/emailDeliveryProvider";
import {getFirebaseAdminApp, getFirestore} from "../utils/firebaseAdmin";

process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
process.env.GCLOUD_PROJECT ??= "parabolic-platform-build-125-tests";
process.env.GOOGLE_CLOUD_PROJECT ??= process.env.GCLOUD_PROJECT;
process.env.NO_GCE_CHECK ??= "true";
process.env.METADATA_SERVER_DETECTION ??= "none";
gcpMetadata.setGCPResidency(false);

const firestore = getFirestore();
registerSettingsAuthorityTests(firestore);
const auth = getFirebaseAdminApp().auth();
const FIXED_TIME = Timestamp.fromDate(new Date("2026-09-24T08:00:00.000Z"));

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const deleteAuthUserIfPresent = async (uid: string): Promise<void> => {
  try {
    await auth.deleteUser(uid);
  } catch (error) {
    if (!(error instanceof Error && "code" in error &&
      (error as {code?: unknown}).code === "auth/user-not-found")) throw error;
  }
};

test.after(async () => {
  await getFirebaseAdminApp().delete();
});

test("communication worker generates a Firebase action link in memory and deduplicates delivery", async () => {
  const instituteId = "inst_settings_communication";
  const targetUserId = "staff_settings_communication";
  const recipientEmail = "communication@example.test";
  const commandIdHash = sha256(`${instituteId}:communication-command`);
  const document = buildAdminSettingsCommunicationDocument({
    commandIdHash,
    completedAt: FIXED_TIME,
    displayName: "Communication Teacher",
    instituteId,
    kind: "staff_invitation",
    recipientEmail,
    targetUserId,
  });
  const communicationReference = firestore.collection("emailQueue").doc(document.communicationId);
  await communicationReference.delete();
  await firestore.doc(`institutes/${instituteId}`).set({
    profile: {instituteName: "Communication Institute"},
    settingsUsers: {
      [targetUserId]: {
        displayName: "Communication Teacher",
        email: recipientEmail,
        role: "teacher",
        status: "invitation_pending",
      },
    },
  });
  await deleteAuthUserIfPresent(targetUserId);
  await auth.createUser({email: recipientEmail, uid: targetUserId});
  const authority = await seedSettingsCommunicationAuthority(firestore, document);
  await communicationReference.create(document.data);
  const messages: EmailDeliveryMessage[] = [];
  let transportCalls = 0;
  const transport = new SendGridEmailProvider({
    fetch: async (url) => {
      assert.equal(String(url), "https://api.sendgrid.com/v3/mail/send");
      transportCalls += 1;
      return new Response(null, {status: 202, headers: {"x-message-id": "provider-message-sensitive"}});
    },
    resolveConfiguration: async () => ({
      apiKey: "local-controlled-key", fromEmail: "sender@example.test", fromName: "Local proof",
    }),
  });
  const provider: EmailDeliveryProvider = {
    send: async (message) => {
      messages.push(message);
      return transport.send(message);
    },
  };
  const service = new AdminSettingsCommunicationService({
    auth,
    firestore,
    now: () => FIXED_TIME,
    provider,
  });

  assert.equal(await service.processCommunication(document.communicationId), true);
  assert.equal(await service.processCommunication(document.communicationId), false);
  assert.equal(messages.length, 1);
  assert.equal(transportCalls, 1);
  assert.equal(messages[0]?.recipientEmail, recipientEmail);
  assert.match(messages[0]?.text ?? "", /https?:\/\//);
  assert.match(messages[0]?.text ?? "", /oobCode=/);

  const persisted = (await communicationReference.get()).data() ?? {};
  assert.equal(persisted.status, "sent");
  assert.equal(persisted.retryCount, 0);
  assert.equal(persisted.providerMessageIdHash, sha256("provider-message-sensitive"));
  assert.equal(persisted.nextAttemptAt, null);
  const persistedJson = JSON.stringify(persisted);
  assert.doesNotMatch(persistedJson, /oobCode=|https?:\/\//);
  assert.doesNotMatch(persistedJson, /provider-message-sensitive/);
  assert.deepEqual(await service.loadReceipt(document.communicationId), {
    communicationId: document.communicationId,
    kind: "staff_invitation",
    status: "queued",
  });
  assert.equal(persisted.deliveryState, "accepted");
  assert.equal(persisted.acceptedAt.toMillis(), FIXED_TIME.toMillis());
  assert.equal(persisted.deliveredAt, undefined);
  // Historical sent jobs and uncorrelated private labels are not delivery proof.
  await communicationReference.set({...document.data, status: "sent", nextAttemptAt: null});
  assert.equal((await service.loadReceipt(document.communicationId)).status, "queued");
  await communicationReference.update({deliveryState: "delivered", deliveredAt: FIXED_TIME});
  assert.equal((await service.loadReceipt(document.communicationId)).status, "queued");
  assert.equal(await service.processCommunication(document.communicationId), false);
  assert.equal(messages.length, 1);

  await communicationReference.delete();
  await authority.cleanup();
  await firestore.doc(`institutes/${instituteId}`).delete();
  await deleteAuthUserIfPresent(targetUserId);
});

test("communication worker retries transient provider failures with bounded backoff", async () => {
  const instituteId = "inst_settings_communication_retry";
  const targetUserId = "staff_settings_communication_retry";
  const recipientEmail = "retry@example.test";
  const document = buildAdminSettingsCommunicationDocument({
    commandIdHash: sha256(`${instituteId}:retry-command`),
    completedAt: FIXED_TIME,
    displayName: "Retry Teacher",
    instituteId,
    kind: "staff_password_reset",
    recipientEmail,
    targetUserId,
  });
  const communicationReference = firestore.collection("emailQueue").doc(document.communicationId);
  await communicationReference.delete();
  await firestore.doc(`institutes/${instituteId}`).set({
    profile: {instituteName: "Retry Institute"},
    settingsUsers: {
      [targetUserId]: {displayName: "Retry Teacher", email: recipientEmail},
    },
  });
  await deleteAuthUserIfPresent(targetUserId);
  await auth.createUser({email: recipientEmail, uid: targetUserId});
  const authority = await seedSettingsCommunicationAuthority(firestore, document);
  await communicationReference.create(document.data);
  let now = FIXED_TIME;
  let attempts = 0;
  const provider: EmailDeliveryProvider = {
    send: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new EmailDeliveryProviderError("provider_http_429", true, "Provider rejected request.");
      }
      return {};
    },
  };
  const service = new AdminSettingsCommunicationService({
    auth,
    firestore,
    now: () => now,
    provider,
  });

  assert.equal(await service.processCommunication(document.communicationId), true);
  let persisted = (await communicationReference.get()).data() ?? {};
  assert.equal(persisted.status, "retrying");
  assert.equal(persisted.retryCount, 1);
  assert.equal(persisted.lastErrorCode, "provider_http_429");
  assert.equal(persisted.nextAttemptAt.toMillis(), FIXED_TIME.toMillis() + 60_000);
  assert.equal(await service.processCommunication(document.communicationId), false);
  now = Timestamp.fromMillis(FIXED_TIME.toMillis() + 60_000);
  assert.equal(await service.processCommunication(document.communicationId), true);
  persisted = (await communicationReference.get()).data() ?? {};
  assert.equal(persisted.status, "sent");
  assert.equal(attempts, 2);

  await communicationReference.delete();
  await authority.cleanup();
  await firestore.doc(`institutes/${instituteId}`).delete();
  await deleteAuthUserIfPresent(targetUserId);
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes; reject = no;
  });
  return {promise, resolve, reject};
};

const recoveryFixture = async () => {
  const nonce = randomUUID().replace(/-/g, "");
  const instituteId = `recovery_${nonce}`; const uid = `staff_${nonce}`;
  const email = `${nonce}@example.test`;
  const document = buildAdminSettingsCommunicationDocument({
    commandIdHash: sha256(nonce), completedAt: FIXED_TIME, displayName: "Recovery Teacher",
    instituteId, kind: "staff_password_reset", recipientEmail: email, targetUserId: uid,
  });
  const institute = firestore.doc(`institutes/${instituteId}`);
  const reference = firestore.doc(`emailQueue/${document.communicationId}`);
  await institute.create({settingsUsers: {[uid]: {email, role: "teacher", status: "active"}}});
  await auth.createUser({uid, email});
  const authority = await seedSettingsCommunicationAuthority(firestore, document);
  await reference.create(document.data);
  return {
    reference, document,
    make: (
      provider: EmailDeliveryProvider,
      now: () => Timestamp = () => FIXED_TIME,
      links: Pick<typeof auth, "getUser" | "generatePasswordResetLink"> = auth,
    ) => new AdminSettingsCommunicationService({firestore, auth: links, provider, now}),
    cleanup: async () => {
      await reference.delete(); await authority.cleanup(); await institute.delete(); await deleteAuthUserIfPresent(uid);
    },
  };
};

test("Admin communication uncertain provider completion stops automatic resend", async () => {
  for (const error of [
    new EmailDeliveryProviderError("provider_network_error", true, "PRIVATE_RECOVERY_BODY"),
    new EmailDeliveryProviderError("provider_http_500", true, "PRIVATE_RECOVERY_BODY"),
    new Error("PRIVATE_RECOVERY_BODY"),
  ]) {
    const f = await recoveryFixture(); let calls = 0;
    try {
      const worker = f.make({send: async () => {
        calls += 1; throw error;
      }});
      assert.equal(await worker.processCommunication(f.document.communicationId), true);
      const row = (await f.reference.get()).data() ?? {};
      assert.equal(row.status, "failed"); assert.equal(row.deliveryState, "uncertain");
      assert.equal(row.lastErrorCode, "communication_outcome_unknown");
      assert.equal(row.nextAttemptAt, null); assert.equal(row.attemptCount, 1);
      assert.equal(row.activeAttempt, null); assert.equal(row.dispatchPhase, null);
      assert.equal((await worker.loadReceipt(f.document.communicationId)).status, "failed");
      assert.equal(await worker.processCommunication(f.document.communicationId), false);
      assert.equal(calls, 1); assert.doesNotMatch(JSON.stringify(row), /PRIVATE_RECOVERY_BODY|oobCode=/);
    } finally {
      await f.cleanup();
    }
  }
});

test("Admin communication expired dispatch fences a late accepted result", async () => {
  const f = await recoveryFixture(); const entered = deferred<void>(); const release = deferred<void>();
  let now = FIXED_TIME; let sends = 0;
  try {
    const worker = f.make({send: async () => {
      sends += 1; entered.resolve(); await release.promise;
      return {providerMessageId: "PRIVATE_LATE_ACCEPTANCE"};
    }}, () => now);
    const first = worker.processCommunication(f.document.communicationId); await entered.promise;
    const dispatch = await f.reference.get();
    assert.match(dispatch.get("activeAttempt"), /^[0-9a-f-]{36}$/u);
    assert.equal(dispatch.get("dispatchPhase"), "dispatching");
    assert.equal(await worker.processCommunication(f.document.communicationId), false);
    now = Timestamp.fromMillis(now.toMillis() + 300_001);
    assert.equal(await worker.processCommunication(f.document.communicationId), true);
    release.resolve(); await first;
    const stopped = await f.reference.get();
    assert.equal(stopped.get("status"), "failed"); assert.equal(stopped.get("deliveryState"), "uncertain");
    assert.equal(stopped.get("providerMessageIdHash"), null); assert.equal(stopped.get("attemptCount"), 1);
    assert.equal(await worker.processCommunication(f.document.communicationId), false); assert.equal(sends, 1);
  } finally {
    release.resolve(); await f.cleanup();
  }
});

test("Admin communication preparation takeover fences old success and failure", async () => {
  for (const rejectOld of [false, true]) {
    const f = await recoveryFixture(); const entered = deferred<void>(); const release = deferred<string>();
    let now = FIXED_TIME; let links = 0; let sends = 0;
    try {
      const worker = f.make({send: async () => {
        sends += 1; return {};
      }}, () => now, {
        getUser: (uid) => auth.getUser(uid),
        generatePasswordResetLink: async () => {
          links += 1; if (links === 1) {
            entered.resolve(); return release.promise;
          }
          return "https://local.invalid/recovery";
        },
      });
      const old = worker.processCommunication(f.document.communicationId); await entered.promise;
      const oldOwner = (await f.reference.get()).get("activeAttempt");
      assert.equal((await f.reference.get()).get("dispatchPhase"), "preparing");
      now = Timestamp.fromMillis(now.toMillis() + 300_001);
      assert.equal(await worker.processCommunication(f.document.communicationId), true);
      if (rejectOld) release.reject(new Error("stale preparation"));
      else release.resolve("https://local.invalid/old");
      await old;
      const row = await f.reference.get();
      assert.equal(row.get("status"), "sent"); assert.equal(row.get("attemptCount"), 2);
      assert.equal(row.get("deliveryState"), "accepted"); assert.equal(row.get("lastErrorCode"), null);
      assert.equal(row.get("activeAttempt"), null); assert.equal(row.get("dispatchPhase"), null);
      assert.equal(typeof oldOwner, "string"); assert.equal(sends, 1);
      assert.equal(await worker.processCommunication(f.document.communicationId), false);
    } finally {
      release.resolve("https://local.invalid/cleanup"); await f.cleanup();
    }
  }
});

test("Admin communication rejects unproven legacy dispatch and invalid or exhausted counters", async () => {
  const cases = [
    {patch: {status: "processing", activeAttempt: 1}, code: "communication_outcome_unknown"},
    {patch: {status: "processing", activeAttempt: randomUUID(), dispatchPhase: "dispatching"},
      code: "communication_outcome_unknown"},
    {patch: {status: "retrying", lastErrorCode: "provider_network_error"}, code: "communication_outcome_unknown"},
    {patch: {attemptCount: 5, maxRetries: 999}, code: "communication_attempts_exhausted"},
    {patch: {attemptCount: -1}, code: "invalid_communication_authority"},
    {patch: {attemptCount: 0, retryCount: 1}, code: "invalid_communication_authority"},
    {patch: {attemptCount: "1"}, code: "invalid_communication_authority"},
    {patch: {maxRetries: 0}, code: "invalid_communication_authority"},
  ];
  for (const {patch, code} of cases) {
    const f = await recoveryFixture(); let io = 0;
    try {
      await f.reference.update(patch);
      const worker = f.make({send: async () => {
        io += 1; return {};
      }}, () => FIXED_TIME, {
        getUser: async () => {
          io += 1; throw new Error("unexpected Auth access");
        },
        generatePasswordResetLink: async () => {
          io += 1; return "unexpected";
        },
      });
      assert.equal(await worker.processCommunication(f.document.communicationId), true);
      const row = await f.reference.get();
      assert.equal(row.get("status"), "failed"); assert.equal(row.get("lastErrorCode"), code);
      assert.equal(row.get("nextAttemptAt"), null); assert.equal(io, 0);
      assert.equal(await worker.processCommunication(f.document.communicationId), false);
    } finally {
      await f.cleanup();
    }
  }
});

test("Admin communication counts every crashed preparation and stops at five claims", async () => {
  const f = await recoveryFixture(); let now = FIXED_TIME; let sends = 0;
  const releases: ReturnType<typeof deferred<string>>[] = [];
  const owners = new Set<string>(); const pending: Promise<boolean>[] = [];
  let entered = deferred<void>();
  try {
    const worker = f.make({send: async () => {
      sends += 1; return {};
    }}, () => now, {
      getUser: (uid) => auth.getUser(uid),
      generatePasswordResetLink: async () => {
        const gate = deferred<string>(); releases.push(gate); entered.resolve(); return gate.promise;
      },
    });
    for (let count = 1; count <= 5; count += 1) {
      entered = deferred<void>(); pending.push(worker.processCommunication(f.document.communicationId));
      await entered.promise;
      const row = await f.reference.get(); owners.add(row.get("activeAttempt"));
      assert.equal(row.get("attemptCount"), count); now = Timestamp.fromMillis(now.toMillis() + 300_001);
    }
    assert.equal(await worker.processCommunication(f.document.communicationId), true);
    for (const gate of releases) gate.resolve("https://local.invalid/stale");
    await Promise.all(pending);
    const row = await f.reference.get();
    assert.equal(row.get("lastErrorCode"), "communication_attempts_exhausted");
    assert.equal(row.get("attemptCount"), 5); assert.equal(owners.size, 5); assert.equal(sends, 0);
    assert.equal(row.get("status"), "failed"); assert.equal(row.get("nextAttemptAt"), null);
  } finally {
    for (const gate of releases) gate.resolve("https://local.invalid/cleanup");
    await Promise.allSettled(pending); await f.cleanup();
  }
});

test("Admin communication preparation failures retry safely before any provider request", async () => {
  const f = await recoveryFixture(); let now = FIXED_TIME; let links = 0; let sends = 0;
  try {
    const worker = f.make({send: async () => {
      sends += 1; return {};
    }}, () => now, {
      getUser: (uid) => auth.getUser(uid),
      generatePasswordResetLink: async () => {
        links += 1; if (links === 1) throw new Error("private preparation failure");
        return "https://local.invalid/recovered";
      },
    });
    await worker.processCommunication(f.document.communicationId);
    const failed = await f.reference.get();
    assert.equal(failed.get("status"), "retrying"); assert.equal(failed.get("deliveryState"), "not_sent");
    assert.equal(failed.get("attemptCount"), 1); assert.equal(sends, 0);
    assert.equal(await worker.processCommunication(f.document.communicationId), false);
    now = Timestamp.fromMillis(now.toMillis() + 60_000);
    assert.equal(await worker.processCommunication(f.document.communicationId), true);
    assert.equal((await f.reference.get()).get("attemptCount"), 2); assert.equal(sends, 1);
    assert.equal((await f.reference.get()).get("status"), "sent");
  } finally {
    await f.cleanup();
  }
});

test("Admin communication expired preparation cannot dispatch before a new claim", async () => {
  const f = await recoveryFixture(); const entered = deferred<void>(); const release = deferred<string>();
  let now = FIXED_TIME; let links = 0; let sends = 0;
  try {
    const worker = f.make({send: async () => {
      sends += 1; return {};
    }}, () => now, {
      getUser: (uid) => auth.getUser(uid),
      generatePasswordResetLink: async () => {
        links += 1; if (links === 1) {
          entered.resolve(); return release.promise;
        }
        return "https://local.invalid/fresh-lease";
      },
    });
    const old = worker.processCommunication(f.document.communicationId); await entered.promise;
    now = Timestamp.fromMillis(now.toMillis() + 300_001);
    release.resolve("https://local.invalid/expired-lease");
    assert.equal(await old, false); assert.equal(sends, 0);
    assert.equal((await f.reference.get()).get("dispatchPhase"), "preparing");
    assert.equal(await worker.processCommunication(f.document.communicationId), true);
    assert.equal(sends, 1); assert.equal((await f.reference.get()).get("attemptCount"), 2);
  } finally {
    release.resolve("https://local.invalid/cleanup"); await f.cleanup();
  }
});
