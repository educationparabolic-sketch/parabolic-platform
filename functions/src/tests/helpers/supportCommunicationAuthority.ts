/* eslint-disable max-len, require-jsdoc */
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import {Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp} from "../../utils/firebaseAdmin";
import {AdminSupportService} from "../../services/adminSupport";
import {SupportNotificationService} from "../../services/supportNotifications";
import type {EmailDeliveryProvider} from "../../services/emailDeliveryProvider";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const flags = {adaptivePhase: false, controlledMode: false, governanceAccess: false, hardMode: false, riskOverview: false};

export const removeSupportUser = async (uid: string) => {
  try {
    await getFirebaseAdminApp().auth().deleteUser(uid);
  } catch (error) {
    if ((error as {code?: string}).code !== "auth/user-not-found") throw error;
  }
};
export const seedSupportAccount = async (db: FirebaseFirestore.Firestore, instituteId: string, uid: string, email: string) => {
  const auth = getFirebaseAdminApp().auth(); await removeSupportUser(uid); await auth.createUser({uid, email});
  const claims = {role: "admin", instituteId, isSuspended: false, authorizationVersion: 1,
    licenseLayer: "L1", licenseVersion: "support-v1", licenseState: "active", featureFlags: flags};
  await auth.setCustomUserClaims(uid, claims);
  const root = db.doc(`institutes/${instituteId}`);
  await root.set({status: "active", instituteId, authorizationVersion: 1, licenseVersion: "support-v1"}, {merge: true});
  await root.collection("license").doc("current").set({currentLayer: "L1", licenseVersion: "support-v1", licenseState: "active",
    featureFlags: flags, activeStudentLimit: 1, concurrentSessionLimit: 1, expiryDate: null, gracePeriodEndsAt: null});
  return claims;
};

export const seedSupportCommunicationAuthority = async (db: FirebaseFirestore.Firestore, data: Record<string, unknown>, commandHash: string) => {
  const auth = getFirebaseAdminApp().auth(); const uid = String(data.recipientTargetId).slice("institute:".length);
  const instituteId = String(data.instituteId); const root = db.doc(`institutes/${instituteId}`);
  await seedSupportAccount(db, instituteId, uid, String(data.recipientEmail));
  const suffix = commandHash.slice(0, 40); const actorId = `support_actor_${suffix}`;
  await auth.createUser({uid: actorId}); await auth.setCustomUserClaims(actorId, {role: "vendor"});
  const command = root.collection("supportCommands").doc(`support_${suffix}`);
  const audit = root.collection("auditLogs").doc(`support_audit_${suffix}`);
  const rootAudit = db.doc(`vendorAuditLogs/support_vendor_audit_${suffix}`);
  const ticket = root.collection("supportTickets").doc(String(data.ticketId));
  const message = ticket.collection("messages").doc(`support_message_${suffix}`); const time = data.createdAt as Timestamp;
  const result = {assignedTeam: data.assignedTeam, displayId: data.ticketDisplayId, status: data.ticketStatus,
    ticketId: data.ticketId, instituteId, revision: 1, updatedAt: time.toDate().toISOString()};
  await ticket.create({...result, schemaVersion: 1, createdByUserId: uid, assignedOperatorUserId: null});
  await message.create({schemaVersion: 1, messageId: message.id, ticketId: ticket.id,
    authorUserId: actorId, authorType: "support", createdAt: time});
  const fingerprint = hash("owned support intent");
  const event = {action: "SUPPORT_REPLY_ADDED", actorRole: "vendor", actorUserId: actorId, eventId: audit.id,
    instituteId, messageId: message.id, occurredAt: time, revision: 1, ticketId: ticket.id, fingerprint,
    idempotencyKeyHash: commandHash, schemaVersion: 1};
  await audit.create(event); await rootAudit.create({...event, eventId: rootAudit.id, targetType: "support_ticket"});
  await command.create({schemaVersion: 1, status: "complete", action: "ADD_SUPPORT_REPLY", auditEventId: audit.id,
    fingerprint, idempotencyKeyHash: commandHash, messageId: message.id,
    notification: {kind: data.notificationKind, notificationId: data.notificationId, status: "queued"},
    ticketId: ticket.id, ticketResult: result, completedAt: time});
  return {actorId, uid, root, command, audit, rootAudit, ticket, message, cleanup: async () => {
    await command.delete(); await audit.delete(); await rootAudit.delete(); await message.delete(); await ticket.delete();
    await root.collection("license").doc("current").delete(); await removeSupportUser(uid); await removeSupportUser(actorId);
  }};
};

export const registerSupportAuthorityTests = (db: FirebaseFirestore.Firestore) => {
  const fixture = async () => {
    const uid = `support_${randomUUID().replace(/-/g, "")}`; const time = Timestamp.now(); const auth = getFirebaseAdminApp().auth();
    const root = db.doc(`institutes/${uid}`); const email = `${uid}@example.test`;
    await root.create({settingsUsers: {[uid]: {role: "admin", status: "active", email}}});
    const service = new SupportNotificationService({firestore: db, now: () => time});
    const document = service.buildDocument({assignedTeam: "platform_support", commandHash: hash(uid), createdAt: time,
      instituteId: uid, kind: "support_replied", recipientEmail: email, recipientTargetId: `institute:${uid}`,
      ticketDisplayId: "SUP-AUTHORITY", ticketId: `ticket_${uid}`, ticketStatus: "open"});
    const authority = await seedSupportCommunicationAuthority(db, document.data, hash(uid));
    await document.reference.create(document.data);
    return {auth, time, document, ...authority, worker: (provider: EmailDeliveryProvider, beforeFresh?: () => Promise<unknown>) => {
      let actorReads = 0;
      return new SupportNotificationService({firestore: db, now: () => time, provider, auth: {getUser: async (id) => {
        if (id === authority.actorId && ++actorReads === 2) await beforeFresh?.();
        return auth.getUser(id);
      }}});
    }, cleanup: async () => {
      await document.reference.delete(); await authority.cleanup(); await root.delete();
    }};
  };

  test("Support notifications bind unique command, audit, ticket and message before dispatch", async () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const changes: ((f: Fixture) => Promise<unknown>)[] = [
      (f) => f.command.delete(), (f) => f.audit.delete(), (f) => f.rootAudit.delete(), (f) => f.message.delete(),
      (f) => f.command.update({fingerprint: hash("foreign")}),
      (f) => f.command.update({action: "CREATE_TICKET"}),
      (f) => f.command.update({"notification.kind": "ticket_created"}),
      (f) => f.command.update({"ticketResult.status": "closed"}),
      (f) => f.audit.update({revision: 99}), (f) => f.rootAudit.update({actorUserId: "foreign"}),
      (f) => f.message.update({authorUserId: "foreign"}),
      (f) => f.ticket.update({instituteId: "foreign"}),
      (f) => f.ticket.update({createdByUserId: "foreign"}),
      (f) => f.document.reference.update({ticketDisplayId: "SUP-FOREIGN"}),
      (f) => f.document.reference.update({recipientEmail: "foreign@example.test"}),
      async (f) => f.root.collection("supportCommands").doc("duplicate").create((await f.command.get()).data() ?? {}),
    ];
    for (const late of [false, true]) {
      for (const mutate of changes) {
        const f = await fixture(); let sends = 0;
        try {
          if (!late) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, late ? () => mutate(f) : undefined);
          assert.equal(await worker.processNotification(f.document.reference.id), true);
          const row = await f.document.reference.get(); assert.equal(row.get("status"), "failed");
          assert.equal(row.get("lastErrorCode"), "communication_authority_changed"); assert.equal(row.get("deliveryState"), "not_sent");
          assert.equal(sends, 0); assert.doesNotMatch(JSON.stringify(row.data()), /PRIVATE_|oobCode=/);
        } finally {
          await f.root.collection("supportCommands").doc("duplicate").delete(); await f.cleanup();
        }
      }
    }
  });

  test("Support notification current actor, recipient, membership and entitlement changes deny dispatch", async () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const changes: ((f: Fixture) => Promise<unknown>)[] = [
      (f) => f.auth.deleteUser(f.actorId), (f) => f.auth.updateUser(f.actorId, {disabled: true}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "vendor", isVendor: false}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {role: "vendor", isSuspended: true}),
      (f) => f.auth.updateUser(f.uid, {disabled: true}),
      (f) => f.auth.setCustomUserClaims(f.uid, {role: "admin", instituteId: "foreign"}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.status`]: "suspended"}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.role`]: "teacher"}),
      (f) => f.root.update({[`settingsUsers.${f.uid}.claimsWithheld`]: true}),
      (f) => f.root.update({status: "suspended"}), (f) => f.root.update({authorizationVersion: 2}),
      (f) => f.root.collection("license").doc("current").update({licenseState: "expired"}),
      async (f) => {
        const user = await f.auth.getUser(f.uid); await f.auth.deleteUser(f.uid);
        await f.auth.createUser({uid: f.uid, email: "changed@example.test"}); await f.auth.setCustomUserClaims(f.uid, user.customClaims ?? {});
      },
    ];
    for (const late of [false, true]) {
      for (const mutate of changes) {
        const f = await fixture(); let sends = 0;
        try {
          if (!late) await mutate(f);
          const worker = f.worker({send: async () => {
            sends += 1; return {};
          }}, late ? () => mutate(f) : undefined);
          assert.equal(await worker.processNotification(f.document.reference.id), true);
          const row = await f.document.reference.get(); assert.equal(row.get("status"), "failed");
          assert.equal(row.get("lastErrorCode"), "communication_authority_changed"); assert.equal(sends, 0);
        } finally {
          await f.cleanup();
        }
      }
    }
  });

  test("Support notification transient lookups retry without leaking errors or sending", async () => {
    for (const missing of [false, true]) {
      const f = await fixture(); let sends = 0;
      try {
        if (missing) await f.auth.deleteUser(f.uid);
        const worker = new SupportNotificationService({firestore: db, now: () => f.time, provider: {send: async () => {
          sends += 1; return {};
        }}, auth: {getUser: async (id) => {
          if (!missing) throw new Error("PRIVATE_LOOKUP_FAILURE"); return f.auth.getUser(id);
        }}});
        assert.equal(await worker.processNotification(f.document.reference.id), true);
        const row = await f.document.reference.get(); assert.equal(row.get("status"), "retrying"); assert.equal(sends, 0);
        assert.equal(row.get("deliveryState"), "not_sent"); assert.doesNotMatch(JSON.stringify(row.data()), /PRIVATE_|oobCode=/);
      } finally {
        await f.cleanup();
      }
    }
  });

  test("Support actual producers preserve all notification kinds, current routes and historical event receipts", async () => {
    const uid = `support_positive_${randomUUID().replace(/-/g, "")}`; const actorId = `vendor_${randomUUID()}`;
    const operatorId = `operator_${randomUUID()}`; const auth = getFirebaseAdminApp().auth(); const root = db.doc(`institutes/${uid}`);
    const email = `${uid}@example.test`; const time = Timestamp.now(); const inbox = "support-operations@parabolic.test";
    await root.create({settingsUsers: {[uid]: {displayName: "Support Administrator", email, role: "admin", status: "active"}}});
    const instituteClaims = await seedSupportAccount(db, uid, uid, email);
    for (const id of [actorId, operatorId]) {
      await auth.createUser({uid: id, email: `${id}@example.test`}); await auth.setCustomUserClaims(id, {role: "vendor"});
    }
    let sends = 0; let inboxValue = inbox;
    const notifications = new SupportNotificationService({firestore: db, now: () => time, resolveSupportInbox: () => inboxValue,
      provider: {send: async () => {
        sends += 1; return {providerMessageId: "PRIVATE_SUPPORT_ID"};
      }}});
    const service = new AdminSupportService({firestore: db, now: () => time, notifications});
    try {
      const created = await service.createTicket({actorId: uid, actorRole: "admin", instituteId: uid, attachments: [],
        category: "other", description: "Support authority verification", idempotencyKey: randomUUID(), priority: "normal",
        sourceRoute: "/admin/help", subject: "Authority verification"});
      const ticketId = created.ticket.ticketId; const vendor = {actorId, actorRole: "vendor" as const, actorDisplayName: "Current Vendor", ticketId};
      const jobs = [created];
      jobs.push(await service.executeCommand({actorId: uid, actorRole: "admin", instituteId: uid, ticketId, action: "ADD_INSTITUTE_REPLY",
        attachments: [], body: "Institute reply", expectedRevision: 1, idempotencyKey: randomUUID()}));
      jobs.push(await service.executeVendorCommand({...vendor, action: "ADD_SUPPORT_REPLY", attachments: [], body: "Support reply",
        expectedRevision: 2, idempotencyKey: randomUUID()}));
      jobs.push(await service.executeVendorCommand({...vendor, action: "ASSIGN_SUPPORT_OPERATOR", assignedOperatorUserId: operatorId,
        expectedRevision: 3, idempotencyKey: randomUUID()}));
      // The producer validates Vendor operator email;it routes institute replies
      // through the configured inbox while retaining the assigned Vendor target.
      jobs.push(await service.executeCommand({actorId: uid, actorRole: "admin", instituteId: uid, ticketId, action: "ADD_INSTITUTE_REPLY",
        attachments: [], body: "Assigned institute reply", expectedRevision: 4, idempotencyKey: randomUUID()}));
      jobs.push(await service.executeVendorCommand({...vendor, action: "CHANGE_SUPPORT_WORKFLOW", workflowAction: "resolve",
        expectedRevision: 5, idempotencyKey: randomUUID()}));
      const stableCommands = (await root.collection("supportCommands").get()).docs.map((d) => d.data());
      for (const receipt of jobs) {
        // The earlier unassigned institute reply is no longer a current route.
        if (receipt === jobs[1]) continue;
        const id = receipt.notification.notificationId; assert(id);
        assert.equal(await notifications.processNotification(id), true);
        const row = await db.doc(`emailQueue/${id}`).get(); assert.equal(row.get("deliveryState"), "accepted");
        assert.doesNotMatch(JSON.stringify(row.data()), /PRIVATE_|oobCode=/);
        assert.equal(await notifications.processNotification(id), false);
      }
      assert.equal(sends, 5); assert.deepEqual((await root.collection("supportCommands").get()).docs.map((d) => d.data()), stableCommands);
      const stale = jobs[1].notification.notificationId; assert(stale); await notifications.processNotification(stale);
      assert.equal((await db.doc(`emailQueue/${stale}`).get()).get("lastErrorCode"), "communication_authority_changed");
      for (const mode of ["disabledActor", "membership", "staleClaims", "role", "disabledOperator", "roleOperator", "inbox"]) {
        const createdNegative = await service.createTicket({actorId: uid, actorRole: "admin", instituteId: uid, attachments: [],
          category: "other", description: "Routing denial verification", idempotencyKey: randomUUID(), priority: "normal",
          sourceRoute: "/admin/help", subject: `Routing denial ${mode}`});
        let notification = createdNegative.notification;
        if (mode === "disabledOperator" || mode === "roleOperator") {
          await service.executeVendorCommand({actorId, actorRole: "vendor", actorDisplayName: "Current Vendor",
            ticketId: createdNegative.ticket.ticketId, action: "ASSIGN_SUPPORT_OPERATOR", assignedOperatorUserId: operatorId,
            expectedRevision: 1, idempotencyKey: randomUUID()});
          notification = (await service.executeCommand({actorId: uid, actorRole: "admin", instituteId: uid,
            ticketId: createdNegative.ticket.ticketId, action: "ADD_INSTITUTE_REPLY", attachments: [], body: "Operator denial",
            expectedRevision: 2, idempotencyKey: randomUUID()})).notification;
        }
        if (mode === "disabledActor") await auth.updateUser(uid, {disabled: true});
        if (mode === "membership") await root.update({[`settingsUsers.${uid}.status`]: "suspended"});
        if (mode === "staleClaims") await auth.setCustomUserClaims(uid, {...instituteClaims, authorizationVersion: 2});
        if (mode === "role") await auth.setCustomUserClaims(uid, {...instituteClaims, role: "teacher"});
        if (mode === "disabledOperator") await auth.updateUser(operatorId, {disabled: true});
        if (mode === "roleOperator") await auth.setCustomUserClaims(operatorId, {role: "admin", instituteId: uid});
        if (mode === "inbox") inboxValue = "changed-inbox@parabolic.test";
        assert(notification.notificationId); await notifications.processNotification(notification.notificationId);
        const denied = await db.doc(`emailQueue/${notification.notificationId}`).get();
        assert.equal(denied.get("deliveryState"), "not_sent"); assert.equal(denied.get("lastErrorCode"), "communication_authority_changed");
        assert.equal(notification.status, "queued"); assert.equal(sends, 5);
        await auth.updateUser(uid, {disabled: false}); await root.update({[`settingsUsers.${uid}.status`]: "active"});
        await auth.setCustomUserClaims(uid, instituteClaims); await auth.updateUser(operatorId, {disabled: false});
        await auth.setCustomUserClaims(operatorId, {role: "vendor"}); inboxValue = inbox;
      }
    } finally {
      for (const ticket of (await root.collection("supportTickets").get()).docs) {
        for (const message of (await ticket.ref.collection("messages").get()).docs) await message.ref.delete();
        await ticket.ref.delete();
      }
      for (const query of [root.collection("supportCommands"), root.collection("auditLogs"), root.collection("supportTicketStats"),
        db.collection("vendorAuditLogs").where("instituteId", "==", uid), db.collection("emailQueue").where("instituteId", "==", uid)]) {
        for (const doc of (await query.get()).docs) await doc.ref.delete();
      }
      await root.collection("license").doc("current").delete(); await root.delete();
      for (const id of [uid, actorId, operatorId]) await removeSupportUser(id);
    }
  });
};
