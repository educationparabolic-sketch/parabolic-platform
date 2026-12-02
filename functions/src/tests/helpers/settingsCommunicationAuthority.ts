import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import {FieldValue, Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp} from "../../utils/firebaseAdmin";
import {AdminSettingsService} from "../../services/adminSettings";
import {
  AdminSettingsCommunicationService, buildAdminSettingsCommunicationDocument,
} from "../../services/adminSettingsCommunication";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ordered = (value: unknown): string => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${ordered(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const seedSettingsCommunicationAuthority = async (
  db: FirebaseFirestore.Firestore,
  document: ReturnType<typeof buildAdminSettingsCommunicationDocument>,
) => {
  const data = document.data; const instituteId = String(data.instituteId);
  const uid = String(data.targetUserId); const actorId = `actor_${hash(instituteId).slice(0, 32)}`;
  const root = db.doc(`institutes/${instituteId}`); const auth = getFirebaseAdminApp().auth();
  const before = (await root.get()).data() ?? {}; const members = before.settingsUsers ?? {};
  const staff = {role: "teacher",
    status: data.communicationKind === "staff_invitation" ? "invitation_pending" : "active",
    ...members[uid], displayName: data.displayName, email: data.recipientEmail, updatedAt: data.createdAt};
  const flags = {adaptivePhase: false, controlledMode: false, governanceAccess: false,
    hardMode: false, riskOverview: false};
  const actorClaims = {role: "admin", instituteId, authorizationVersion: 1, isSuspended: false,
    licenseLayer: "L1", licenseVersion: "authority-v1", licenseState: "active", featureFlags: flags};
  const targetClaims = {role: staff.role, instituteId, isSuspended: staff.status === "suspended"};
  await auth.createUser({uid: actorId, email: `${actorId}@example.test`});
  await auth.setCustomUserClaims(actorId, actorClaims);
  await auth.updateUser(uid, {disabled: staff.status === "suspended"});
  await auth.setCustomUserClaims(uid, targetClaims);
  await root.set({status: "active", instituteId, licenseVersion: "authority-v1", authorizationVersion: 1,
    primaryAdminUserId: actorId, settingsRevision: 1,
    profile: {academicYearFormat: "YYYY-YY", contactEmail: "contact@example.test", contactPhone: "+1-555-0100",
      defaultExamType: "JEE_MAIN", instituteName: "Authority Institute", logoReference: "logos/test.png",
      timeZone: "UTC", ...before.profile},
    securitySettings: {allowMultipleAdminSessions: false, forceLogoutOnPasswordChange: true,
      sessionTimeoutDuration: 30},
    settingsUsers: {...members, [uid]: staff, [actorId]: {
      displayName: "Current Administrator", email: `${actorId}@example.test`, role: "admin", status: "active",
      updatedAt: data.createdAt,
    }},
  }, {merge: true});
  const license = root.collection("license").doc("current");
  await license.set({currentLayer: "L1", licenseVersion: "authority-v1", licenseState: "active", featureFlags: flags,
    activeStudentLimit: 1, concurrentSessionLimit: 1, expiryDate: null, gracePeriodEndsAt: null});
  const suffix = String(data.idempotencyKeyHash).slice(0, 40);
  const command = root.collection("settingsCommands").doc(`settings_${suffix}`);
  const audit = root.collection("settingsAudit").doc(`settings_audit_${suffix}`);
  const invitation = data.communicationKind === "staff_invitation";
  const actionType = invitation ? "UPSERT_USER_ACCESS" : "RESET_USER_PASSWORD";
  const intent = invitation ? {kind: "invitation", invitation: {
    displayName: data.displayName, email: data.recipientEmail, role: staff.role,
  }} : {kind: "password_reset", targetUserId: uid};
  const completedAt = data.createdAt as Timestamp;
  await command.create({actionType, commandIdHash: data.idempotencyKeyHash,
    fingerprint: hash(ordered({actionType, intent})),
    completedAt, communication: {communicationId: document.communicationId, kind: data.communicationKind},
    receipt: {auditEventId: audit.id, completedAt: completedAt.toDate().toISOString(), revision: 1, targetUserId: uid},
  });
  await audit.create({actionType, actorRole: "admin", actorUserId: actorId, area: "staff_access",
    createdAt: completedAt,
    occurredAt: completedAt, eventId: audit.id, revision: 1, targetId: uid, summary: "Owned authority fixture."});
  return {
    actorId, actorClaims, targetClaims, command, audit, license, root,
    cleanup: async () => {
      await command.delete(); await audit.delete(); await license.delete();
      try {
        await auth.deleteUser(actorId);
      } catch (error) {
        if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
      }
    },
  };
};

export const registerSettingsAuthorityTests = (db: FirebaseFirestore.Firestore) => {
  const fixture = async (invitation = false) => {
    const nonce = randomUUID().replace(/-/g, ""); const uid = `staff_${nonce}`;
    const instituteId = `authority_${nonce}`; const email = `${nonce}@example.test`;
    const auth = getFirebaseAdminApp().auth(); let now = Timestamp.fromMillis(Date.parse("2026-11-04T00:00:00Z"));
    const root = db.doc(`institutes/${instituteId}`);
    await root.create({settingsUsers: {[uid]: {role: "teacher",
      status: invitation ? "invitation_pending" : "active"}}});
    await auth.createUser({uid, email});
    const document = buildAdminSettingsCommunicationDocument({commandIdHash: hash(nonce), completedAt: now,
      displayName: "Authority Teacher", instituteId, kind: invitation ? "staff_invitation" : "staff_password_reset",
      recipientEmail: email, targetUserId: uid});
    const authority = await seedSettingsCommunicationAuthority(db, document);
    const reference = db.doc(`emailQueue/${document.communicationId}`); await reference.create(document.data);
    const owned: FirebaseFirestore.DocumentReference[] = []; const ownedUsers: string[] = [];
    return {
      ...authority, uid, instituteId, auth, reference, document, owned, ownedUsers,
      now: () => now, advance: () => {
        now = Timestamp.fromMillis(now.toMillis() + 60_000);
      },
      worker: (provider: {send: (message: {text: string}) => Promise<{providerMessageId?: string}>},
        link: (email: string) => Promise<string> = (target) => auth.generatePasswordResetLink(target),
        getUser: typeof auth.getUser = (target) => auth.getUser(target)) => new AdminSettingsCommunicationService({
        firestore: db, now: () => now, provider, auth: {getUser, generatePasswordResetLink: link},
      }),
      cleanup: async () => {
        for (const ref of owned) await ref.delete();
        for (const user of ownedUsers) {
          try {
            await auth.deleteUser(user);
          } catch (error) {
            if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
          }
        }
        await reference.delete(); await authority.cleanup(); await root.delete(); await auth.deleteUser(uid);
      },
    };
  };

  test("Admin communication actual source commands bind invitations, active and suspended resets", async () => {
    for (const mode of ["invitation", "active", "suspended"]) {
      const f = await fixture(); let sends = 0;
      try {
        if (mode === "suspended") {
          await f.root.update({[`settingsUsers.${f.uid}.status`]: "suspended"});
          await f.auth.updateUser(f.uid, {disabled: true});
          await f.auth.setCustomUserClaims(f.uid, {...f.targetClaims, isSuspended: true});
        }
        const producer = new AdminSettingsService({firestore: db, now: f.now}); const commandId = randomUUID();
        const request = {actorId: f.actorId, actorRole: "admin", instituteId: f.instituteId,
          commandId, expectedRevision: 1, ...(mode === "invitation" ? {
            actionType: "UPSERT_USER_ACCESS" as const,
            invitation: {displayName: "New Teacher", email: `new_${f.uid}@example.test`, role: "teacher" as const},
          } : {actionType: "RESET_USER_PASSWORD" as const, targetUserId: f.uid})};
        const suffix = hash(`${f.instituteId}:${commandId}`).slice(0, 40);
        const command = f.root.collection("settingsCommands").doc(`settings_${suffix}`);
        const audit = f.root.collection("settingsAudit").doc(`settings_audit_${suffix}`);
        const expectedJobId = `settings_communication_${suffix}`;
        f.owned.push(db.doc(`emailQueue/${expectedJobId}`), command, audit);
        if (mode === "invitation") {
          f.ownedUsers.push(`staff_${hash(`${f.instituteId}:new_${f.uid}@example.test`).slice(0, 40)}`);
        }
        const result = await producer.executeRequest(request); assert(result.communication && result.receipt);
        const jobId = result.communication.communicationId; assert.equal(jobId, expectedJobId);
        if (mode === "invitation") assert.equal(result.receipt.targetUserId, f.ownedUsers[0]);
        const before = (await command.get()).data(); const beforeAudit = (await audit.get()).data();
        const worker = f.worker({send: async () => {
          sends += 1; return {providerMessageId: "PRIVATE_AUTHORITY_ID"};
        }});
        assert.equal(await worker.processCommunication(jobId), true);
        assert.equal((await db.doc(`emailQueue/${jobId}`).get()).get("deliveryState"), "accepted");
        assert.equal(await worker.processCommunication(jobId), false); assert.equal(sends, 1);
        const replay = await producer.executeRequest(request); assert.equal(replay.receipt?.replayed, true);
        assert.equal(replay.communication?.status, "queued");
        assert.deepEqual((await command.get()).data(), before);
        assert.deepEqual((await audit.get()).data(), beforeAudit);
        if (mode === "suspended") {
          assert.equal((await f.auth.getUser(f.uid)).disabled, true);
          assert.equal((await f.auth.getUser(f.uid)).customClaims?.isSuspended, true);
        }
      } finally {
        await f.cleanup();
      }
    }
  });

  test("Admin communication source mutations stop before links and after link generation", async () => {
    const mutations = [
      async (f: Awaited<ReturnType<typeof fixture>>) => f.command.delete(),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.audit.delete(),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.command.update({fingerprint: "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.command.update({"communication.communicationId": "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.command.update({"receipt.targetUserId": "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.command.update({commandIdHash: "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.audit.update({actorRole: "teacher"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.audit.update({targetId: "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.audit.update({revision: 2}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.reference.update({templateType: "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.reference.update({displayName: "foreign"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.reference.update({recipientEmail: "outsider@example.test"}),
      async (f: Awaited<ReturnType<typeof fixture>>) => f.reference.update({createdAt: Timestamp.fromMillis(1)}),
      async (f: Awaited<ReturnType<typeof fixture>>) => {
        await f.root.update({[`settingsUsers.${f.uid}.role`]: "admin"});
        await f.auth.setCustomUserClaims(f.uid, {...f.targetClaims, role: "admin"});
      },
    ];
    for (const afterLink of [false, true]) {
      for (const mutate of mutations) {
        const f = await fixture(true); let links = 0; let sends = 0;
        try {
          if (!afterLink) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, async (email) => {
            links += 1; const value = await f.auth.generatePasswordResetLink(email);
            if (afterLink) await mutate(f); return value;
          });
          assert.equal(await worker.processCommunication(f.document.communicationId), true);
          const row = await f.reference.get();
          assert.equal(row.get("status"), "failed"); assert.equal(row.get("deliveryState"), "not_sent");
          assert.equal(row.get("lastErrorCode"), "communication_authority_changed");
          assert.equal(row.get("nextAttemptAt"), null); assert.equal(sends, 0); assert.equal(links, afterLink ? 1 : 0);
        } finally {
          await f.cleanup();
        }
      }
    }
  });

  test("Admin communication current account and entitlement changes prevent stale dispatch", async () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const mutations = [
      async (f: Fixture) => f.auth.deleteUser(f.actorId),
      async (f: Fixture) => f.root.update({[`settingsUsers.${f.actorId}.claimsWithheld`]: true}),
      async (f: Fixture) => f.auth.updateUser(f.actorId, {disabled: true}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.actorId, {...f.actorClaims, role: "teacher"}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.actorId, {...f.actorClaims, instituteId: "foreign"}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.actorId, {...f.actorClaims, isSuspended: true}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.actorId, {...f.actorClaims, licenseVersion: "foreign"}),
      async (f: Fixture) => f.root.update({[`settingsUsers.${f.actorId}.status`]: "suspended"}),
      async (f: Fixture) => f.root.update({status: "suspended"}),
      async (f: Fixture) => f.root.update({authorizationVersion: 2}),
      async (f: Fixture) => f.license.update({licenseState: "expired"}),
      async (f: Fixture) => {
        // Auth emulator updateUser(email) logs a recovery action code. Keep the
        // same UID/claims and change only the email relevant to this assertion.
        const prior = await f.auth.getUser(f.uid);
        await f.auth.deleteUser(f.uid);
        await f.auth.createUser({uid: f.uid, email: "changed@example.test", disabled: prior.disabled});
        await f.auth.setCustomUserClaims(f.uid, prior.customClaims ?? {});
      },
      async (f: Fixture) => f.auth.updateUser(f.uid, {disabled: true}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.uid, {...f.targetClaims, role: "student"}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.uid, {...f.targetClaims, instituteId: "foreign"}),
      async (f: Fixture) => f.auth.setCustomUserClaims(f.uid, {...f.targetClaims, isSuspended: true}),
      async (f: Fixture) => f.root.update({[`settingsUsers.${f.uid}`]: FieldValue.delete()}),
      async (f: Fixture) => f.root.update({[`settingsUsers.${f.uid}.claimsWithheld`]: true}),
    ];
    for (const afterLink of [false, true]) {
      for (const mutate of mutations) {
        const f = await fixture(); let links = 0; let sends = 0;
        try {
          if (!afterLink) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, async (email) => {
            links += 1; const value = await f.auth.generatePasswordResetLink(email);
            if (afterLink) await mutate(f); return value;
          });
          await worker.processCommunication(f.document.communicationId);
          const row = await f.reference.get();
          assert.equal(row.get("status"), "failed"); assert.equal(row.get("deliveryState"), "not_sent");
          assert.equal(row.get("lastErrorCode"), "communication_authority_changed");
          assert.equal(row.get("nextAttemptAt"), null); assert.equal(sends, 0); assert.equal(links, afterLink ? 1 : 0);
        } finally {
          await f.cleanup();
        }
      }
    }
  });

  test("Admin communication unlinked jobs stop and safe reconciliation failures retry", async () => {
    for (const mode of ["unlinked", "claims", "lookup", "missingTarget"]) {
      const f = await fixture(); let links = 0; let sends = 0; let lookupFailed = false;
      try {
        if (mode === "unlinked") {
          await f.command.delete(); await f.audit.delete();
        }
        if (mode === "claims") await f.auth.setCustomUserClaims(f.uid, {});
        if (mode === "missingTarget") await f.auth.deleteUser(f.uid);
        const worker = f.worker({send: async () => {
          sends += 1; return {};
        }}, async (email) => {
          links += 1; return f.auth.generatePasswordResetLink(email);
        }, async (uid) => {
          if (mode === "lookup" && !lookupFailed) {
            lookupFailed = true; throw new Error("PRIVATE_LOOKUP_FAILURE");
          }
          return f.auth.getUser(uid);
        });
        await worker.processCommunication(f.document.communicationId);
        const row = await f.reference.get(); assert.equal(row.get("deliveryState"), "not_sent");
        assert.equal(row.get("status"), mode === "unlinked" ? "failed" : "retrying");
        assert.equal(links, 0); assert.equal(sends, 0);
        if (mode !== "unlinked") {
          if (mode === "missingTarget") {
            await f.auth.createUser({
              uid: f.uid, email: String(f.document.data.recipientEmail),
            });
          }
          await f.auth.setCustomUserClaims(f.uid, f.targetClaims); f.advance();
          assert.equal(await worker.processCommunication(f.document.communicationId), true);
          assert.equal(sends, 1); assert.equal(links, 1);
        } else {
          assert.equal(await worker.processCommunication(f.document.communicationId), false);
          await f.reference.update({status: "sent", nextAttemptAt: null});
          assert.equal((await worker.loadReceipt(f.document.communicationId)).status, "queued");
          assert.equal(await worker.processCommunication(f.document.communicationId), false);
        }
        assert.doesNotMatch(JSON.stringify((await f.reference.get()).data()), /PRIVATE_|oobCode=/);
      } finally {
        await f.cleanup();
      }
    }
  });
};
