/* eslint-disable max-len, require-jsdoc */
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import {Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp} from "../../utils/firebaseAdmin";
import {VendorAdministratorService} from "../../services/vendorAdministrators";
import {VendorAdministratorCommunicationService, buildVendorAdministratorCommunicationDocument} from "../../services/vendorAdministratorCommunication";
import type {VendorAdministratorCommandIntent} from "../../../../shared/contracts/vendorInstitutes";
import type {EmailDeliveryProvider} from "../../services/emailDeliveryProvider";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(",")}]` :
  record(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}` : JSON.stringify(value) ?? "undefined";

const deleteOwnedUser = async (uid: string) => {
  try {
    await getFirebaseAdminApp().auth().deleteUser(uid);
  } catch (error) {
    if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
  }
};

export const seedVendorCommunicationAuthority = async (db: FirebaseFirestore.Firestore, data: Record<string, unknown>) => {
  const auth = getFirebaseAdminApp().auth(); const suffix = String(data.idempotencyKeyHash).slice(0, 40);
  const actorId = `vendor_authority_${suffix}`; const root = db.doc(`institutes/${data.instituteId}`);
  const command = root.collection("vendorCommands").doc(`vendor_admin_command_${suffix}`);
  const audit = root.collection("auditLogs").doc(`vendor_admin_audit_${suffix}`);
  const rootAudit = db.doc(`vendorAuditLogs/${audit.id}`); const time = data.createdAt as Timestamp;
  await auth.createUser({uid: actorId}); await auth.setCustomUserClaims(actorId, {role: "vendor"});
  await auth.setCustomUserClaims(String(data.targetUserId), {role: "admin", instituteId: data.instituteId});
  await root.update({settingsRevision: 1, [`settingsUsers.${data.targetUserId}.displayName`]: data.displayName});
  const receipt = {auditEventId: audit.id, commandId: command.id, completedAt: time.toDate().toISOString(),
    instituteId: data.instituteId, primaryAdministrator: null, reconciliationState: "complete", replayed: false, settingsRevision: 1};
  const event = {action: "reset_primary_access", actorRole: "vendor", actorUserId: actorId, auditEventId: audit.id,
    createdAt: time, eventId: audit.id, instituteId: data.instituteId, occurredAt: time, settingsRevision: 1, targetId: data.targetUserId};
  await audit.create(event); await rootAudit.create(event);
  await command.create({action: "reset_primary_access", actorUserId: actorId, auditEventId: audit.id, commandId: command.id,
    communicationId: data.communicationId, completedAt: time, effect: {targetUserIds: [data.targetUserId]},
    fingerprint: hash(stable({action: "reset_primary_access", actorId, administrator: undefined, expectedRevision: 0,
      instituteId: data.instituteId, targetUserId: data.targetUserId})), idempotencyKeyHash: data.idempotencyKeyHash,
    receipt, receiptHash: hash(stable(receipt)), reconciliation: {state: "complete"}});
  return {actorId, command, audit, rootAudit, cleanup: async () => {
    await command.delete(); await audit.delete(); await rootAudit.delete();
    try {
      await auth.deleteUser(actorId);
    } catch (error) {
      if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
    }
  }};
};

export const registerVendorAuthorityTests = (db: FirebaseFirestore.Firestore) => {
  const fixture = async () => {
    const uid = `vendor_recipient_${randomUUID().replace(/-/g, "")}`; const email = `${uid}@example.test`;
    const auth = getFirebaseAdminApp().auth(); const root = db.doc(`institutes/${uid}`);
    const time = Timestamp.now(); await auth.createUser({uid, email});
    await root.create({registeredName: "Vendor Authority Institute", primaryAdminUserId: uid,
      settingsUsers: {[uid]: {displayName: "Vendor Recipient", email, role: "admin", status: "active"}}});
    const document = buildVendorAdministratorCommunicationDocument({commandIdHash: hash(uid), completedAt: time,
      displayName: "Vendor Recipient", instituteId: uid, kind: "primary_administrator_password_reset", recipientEmail: email, targetUserId: uid});
    const authority = await seedVendorCommunicationAuthority(db, document.data);
    const reference = db.doc(`emailQueue/${document.communicationId}`); await reference.create(document.data);
    return {uid, email, auth, root, time, reference, ...authority,
      worker: (provider: EmailDeliveryProvider, afterLink?: () => Promise<void>, getUser = (id: string) => auth.getUser(id)) =>
        new VendorAdministratorCommunicationService({firestore: db, now: () => time, provider, auth: {
          getUser, generatePasswordResetLink: async (target) => {
            const link = await auth.generatePasswordResetLink(target); await afterLink?.(); return link;
          }, generateEmailVerificationLink: (target) => auth.generateEmailVerificationLink(target),
        }}),
      cleanup: async () => {
        await reference.delete(); await authority.cleanup(); await root.delete();
        try {
          await auth.deleteUser(uid);
        } catch (error) {
          if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
        }
      }};
  };

  test("Vendor communication binds exact command and both immutable audits before links and dispatch", async () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const changes: ((f: Fixture) => Promise<unknown>)[] = [
      (f) => f.command.delete(), (f) => f.audit.delete(), (f) => f.rootAudit.delete(),
      (f) => f.command.update({fingerprint: hash("foreign")}),
      (f) => f.command.update({communicationId: "foreign"}),
      (f) => f.command.update({action: "restore_primary_access"}),
      (f) => f.command.update({"effect.targetUserIds": ["foreign"]}),
      (f) => f.command.update({receiptHash: hash("foreign")}),
      (f) => f.command.update({completedAt: Timestamp.fromMillis(1)}),
      (f) => f.audit.update({actorRole: "admin"}),
      (f) => f.rootAudit.update({targetId: "foreign"}),
      (f) => f.reference.update({recipientEmail: "foreign@example.test"}),
      (f) => f.reference.update({displayName: "Foreign"}),
      (f) => f.reference.update({templateType: "foreign"}),
      (f) => f.reference.update({createdAt: Timestamp.fromMillis(1)}),
    ];
    for (const afterLink of [false, true]) {
      for (const mutate of changes) {
        const f = await fixture(); let links = 0; let sends = 0;
        try {
          if (!afterLink) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, async () => {
            links += 1; if (afterLink) await mutate(f);
          });
          assert.equal(await worker.processCommunication(f.reference.id), true);
          const row = await f.reference.get(); assert.equal(row.get("status"), "failed");
          assert.equal(row.get("deliveryState"), "not_sent"); assert.equal(row.get("lastErrorCode"), "communication_authority_changed");
          assert.equal(sends, 0); assert.equal(links, afterLink ? 1 : 0);
          assert.doesNotMatch(JSON.stringify(row.data()), /oobCode=|PRIVATE_/);
        } finally {
          await f.cleanup();
        }
      }
    }
  });

  test("Vendor communication checks current Vendor, recipient and primary authority in both phases", async () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const changes: ((f: Fixture) => Promise<unknown>)[] = [
      (f) => f.auth.deleteUser(f.actorId), (f) => f.auth.updateUser(f.actorId, {disabled: true}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "admin", instituteId: f.uid}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "vendor", isVendor: false}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "vendor", isSuspended: true}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "vendor", userRole: "admin"}),
      (f) => f.auth.updateUser(f.uid, {disabled: true}),
      (f) => f.auth.setCustomUserClaims(f.uid, {role: "admin", instituteId: "foreign"}),
      (f) => f.auth.setCustomUserClaims(f.uid, {role: "student", instituteId: f.uid}),
      (f) => f.root.update({primaryAdminUserId: "foreign"}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.claimsWithheld`]: true}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.role`]: "teacher"}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.displayName`]: "Foreign"}),
      (f) => f.root.update({registeredName: "Foreign Institute"}),
      async (f) => {
        const prior = await f.auth.getUser(f.uid); await f.auth.deleteUser(f.uid);
        await f.auth.createUser({uid: f.uid, email: "changed@example.test", disabled: prior.disabled});
        await f.auth.setCustomUserClaims(f.uid, prior.customClaims ?? {});
      },
    ];
    for (const afterLink of [false, true]) {
      for (const mutate of changes) {
      // A name changed before rendering is current;only post-link name drift is stale.
        if (!afterLink && mutate === changes[13]) continue;
        const f = await fixture(); let sends = 0; let links = 0;
        try {
          if (!afterLink) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, async () => {
            links += 1; if (afterLink) await mutate(f);
          });
          assert.equal(await worker.processCommunication(f.reference.id), true);
          const row = await f.reference.get(); assert.equal(row.get("status"), "failed");
          assert.equal(row.get("lastErrorCode"), "communication_authority_changed");
          assert.equal(row.get("deliveryState"), "not_sent"); assert.equal(sends, 0); assert.equal(links, afterLink ? 1 : 0);
        } finally {
          await f.cleanup();
        }
      }
    }
  });

  test("Vendor communication lookup or reconciliation failures retry safely without dispatch", async () => {
    for (const mode of ["lookup", "missingRecipient", "claims", "reconciliation"]) {
      const f = await fixture(); let sends = 0;
      try {
        if (mode === "missingRecipient") await f.auth.deleteUser(f.uid);
        if (mode === "claims") await f.auth.setCustomUserClaims(f.uid, {});
        if (mode === "reconciliation") {
          const receipt = {...(await f.command.get()).get("receipt"), reconciliationState: "pending"};
          await f.command.update({receipt, "receiptHash": hash(stable(receipt)), "reconciliation.state": "pending"});
        }
        const worker = f.worker({send: async () => {
          sends += 1; return {};
        }}, undefined, async (id) => {
          if (mode === "lookup") throw new Error("PRIVATE_LOOKUP_FAILURE"); return f.auth.getUser(id);
        });
        assert.equal(await worker.processCommunication(f.reference.id), true);
        const row = await f.reference.get(); assert.equal(row.get("status"), "retrying");
        assert.equal(row.get("deliveryState"), "not_sent"); assert.equal(sends, 0);
        assert.doesNotMatch(JSON.stringify(row.data()), /PRIVATE_|oobCode=/);
      } finally {
        await f.cleanup();
      }
    }
  });

  test("Vendor actual commands preserve claimless invitations and suspended reset recovery", async () => {
    for (const mode of ["invite", "replacement", "resend", "activeReset", "suspendedReset", "metadataInvite", "denyPending", "denyClaims", "denyDisabled", "denyRevoked", "denyVendor"]) {
      const auth = getFirebaseAdminApp().auth(); const nonce = randomUUID().replace(/-/g, "");
      const instituteId = `vendor_positive_${nonce}`; const actorId = `vendor_actor_${nonce}`;
      const email = `${nonce}@example.test`; const uid = `staff_${hash(`${instituteId}:${email}`).slice(0, 40)}`;
      const priorId = `prior_${nonce}`; const root = db.doc(`institutes/${instituteId}`); const time = Timestamp.now();
      await auth.createUser({uid: actorId}); await auth.setCustomUserClaims(actorId, {role: "vendor"});
      await root.create({registeredName: "Vendor Positive Institute", settingsRevision: 0, settingsUsers: {}, primaryAdminUserId: null,
        pendingPrimaryAdministrator: null, status: "suspended", vendorLifecycleState: "onboarding", authorizationVersion: 1});
      const producer = new VendorAdministratorService({firestore: db, now: () => time}); let sends = 0;
      try {
        if (mode === "replacement") {
          await root.update({primaryAdminUserId: priorId, [`settingsUsers.${priorId}`]: {
            displayName: "Prior", email: "prior@example.test", role: "admin", status: "active", invitationStatus: "accepted", updatedAt: time,
          }});
        }
        if (mode === "activeReset" || mode === "suspendedReset") {
          const suspended = mode === "suspendedReset";
          await root.update({primaryAdminUserId: uid, [`settingsUsers.${uid}`]: {
            displayName: "Vendor Positive", email, role: "admin", status: suspended ? "suspended" : "active", invitationStatus: "accepted",
          }});
          await auth.createUser({uid, email, disabled: suspended});
          await root.collection("license").doc("current").set({currentLayer: "L1", licenseState: "active", licenseVersion: "license-v1",
            featureFlags: {adaptivePhase: false, controlledMode: false, governanceAccess: false, hardMode: false, riskOverview: false}});
        }
        const metadata = {expectedRevision: 0, idempotencyKey: randomUUID()};
        const command: VendorAdministratorCommandIntent = mode === "activeReset" || mode === "suspendedReset" ?
          {action: "reset_primary_access", targetUserId: uid, ...metadata} :
          {action: mode === "replacement" ? "propose_primary_replacement" : "invite_primary",
            administrator: {displayName: "Vendor Positive", email}, ...metadata};
        const request = {actorId, actorRole: "vendor" as const, instituteId, command};
        let receipt = await producer.executeCommand(request);
        if (mode === "resend") {
          receipt = await producer.executeCommand({actorId, actorRole: "vendor", instituteId,
            command: {action: "resend_primary_invitation", targetUserId: uid, expectedRevision: 1, idempotencyKey: randomUUID()}});
        }
        assert.equal(receipt.reconciliationState, "complete");
        if (mode === "metadataInvite") await auth.setCustomUserClaims(uid, {locale: "en"});
        const commandRef = root.collection("vendorCommands").doc(receipt.commandId);
        const beforeCommand = (await commandRef.get()).data();
        const beforeAudit = (await root.collection("auditLogs").doc(receipt.auditEventId).get()).data();
        const denied = mode.startsWith("deny");
        const worker = new VendorAdministratorCommunicationService({firestore: db, now: () => time, auth: {
          getUser: (id) => auth.getUser(id), generatePasswordResetLink: (target) => auth.generatePasswordResetLink(target),
          generateEmailVerificationLink: async (target) => {
            const link = await auth.generateEmailVerificationLink(target);
            if (mode === "denyPending") await root.update({pendingPrimaryAdministrator: null});
            if (mode === "denyClaims") await auth.setCustomUserClaims(uid, {role: "admin", instituteId: "foreign"});
            if (mode === "denyDisabled") await auth.updateUser(uid, {disabled: true});
            if (mode === "denyRevoked") await root.update({[`settingsUsers.${uid}.invitationStatus`]: "revoked"});
            if (mode === "denyVendor") await auth.updateUser(actorId, {disabled: true});
            return link;
          },
        },
        provider: {send: async () => {
          sends += 1; return {providerMessageId: "PRIVATE_AUTHORITY_ID"};
        }}});
        assert(receipt.communication);
        const communicationId = receipt.communication.communicationId;
        assert.equal(await worker.processCommunication(communicationId), true); assert.equal(sends, denied ? 0 : 1);
        assert.equal(await worker.processCommunication(communicationId), false); assert.equal(sends, denied ? 0 : 1);
        assert.deepEqual((await commandRef.get()).data(), beforeCommand);
        assert.deepEqual((await root.collection("auditLogs").doc(receipt.auditEventId).get()).data(), beforeAudit);
        const user = await auth.getUser(uid); assert.equal(user.disabled, mode === "suspendedReset" || mode === "denyDisabled");
        if (mode !== "activeReset" && mode !== "denyClaims") assert.deepEqual(user.customClaims ?? {}, mode === "metadataInvite" ? {locale: "en"} : {});
        const row = (await db.doc(`emailQueue/${communicationId}`).get()).data();
        assert.equal(row?.deliveryState, denied ? "not_sent" : "accepted");
        if (denied) assert.equal(row?.lastErrorCode, "communication_authority_changed"); assert.doesNotMatch(JSON.stringify(row), /PRIVATE_|oobCode=/);
      } finally {
        for (const collection of [root.collection("vendorCommands"), root.collection("auditLogs"),
          db.collection("vendorAuditLogs").where("instituteId", "==", instituteId), db.collection("emailQueue").where("instituteId", "==", instituteId)]) {
          for (const document of (await collection.get()).docs) await document.ref.delete();
        }
        await root.collection("license").doc("current").delete(); await root.delete();
        for (const id of [uid, actorId]) await deleteOwnedUser(id);
      }
    }
  });
};
