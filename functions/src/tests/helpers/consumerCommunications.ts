/* eslint-disable max-len */
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import {Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp} from "../../utils/firebaseAdmin";
import {ConsumerCommunicationService, buildConsumerCommunicationDocument} from "../../services/consumerCommunications";
import {EmailDeliveryMessage, EmailDeliveryProviderError} from "../../services/emailDeliveryProvider";
import {AdminStudentOnboardingResendService} from "../../services/adminStudentOnboardingResend";
import {AdminAssignmentOperationsService} from "../../services/adminAssignmentOperations";
import {StudentBulkIngestionService} from "../../services/studentBulkIngestion";
import {administrativeActionLoggingService} from "../../services/administrativeActionLogging";
import {VendorInvoicesService} from "../../services/vendorInvoices";
import {UnavailableVendorCommercialProvider} from "../../services/vendorCommercialCommon";

const sha = (v: string): string => createHash("sha256").update(v).digest("hex");

export function registerConsumerCommunicationTests(db: FirebaseFirestore.Firestore): void {
  const fixture = async (run: (f: Awaited<ReturnType<typeof seed>>) => Promise<void>) => {
    // These scenarios require real Auth and Firestore demo emulators. The send
    // boundary is controlled; no actual external email delivery is claimed.
    assert(process.env.FIREBASE_AUTH_EMULATOR_HOST);
    assert(process.env.FIRESTORE_EMULATOR_HOST);
    for (const key of ["PROJECT_ID", "GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"]) {
      assert.equal(process.env[key], "demo-parabolic-test");
    }
    const f = await seed();
    try {
      await run(f);
    } finally {
      const jobs = await db.collection("emailQueue").where("instituteId", "==", f.instituteId).get();
      const audits = await db.collection("vendorAuditLogs").where("instituteId", "==", f.instituteId).get();
      await Promise.all([...jobs.docs, ...audits.docs].map((d) => d.ref.delete()));
      await db.recursiveDelete(f.root);
      await f.auth.deleteUsers([f.actorId, f.studentId, f.vendorId]);
      assert.equal((await f.root.get()).exists, false);
      assert.equal((await db.collection("emailQueue").where("instituteId", "==", f.instituteId).get()).empty, true);
      assert.equal((await f.auth.getUsers([{uid: f.actorId}, {uid: f.studentId}, {uid: f.vendorId}])).users.length, 0);
    }
  };
  const seed = async () => {
    const nonce = randomUUID().replace(/-/g, ""); const instituteId = `m16_comm_${nonce}`;
    const actorId = `m16_a_${nonce}`; const studentId = `m16_s_${nonce}`; const vendorId = `m16_v_${nonce}`;
    const auth = getFirebaseAdminApp().auth(); const root = db.doc(`institutes/${instituteId}`);
    let clock = Timestamp.fromDate(new Date("2026-11-03T06:00:00.000Z"));
    const flags = {adaptivePhase: true, controlledMode: true, governanceAccess: false, hardMode: true, riskOverview: false};
    const claims = {instituteId, authorizationVersion: 1, licenseLayer: "L2", licenseState: "active", licenseVersion: "v1", featureFlags: flags};
    const email = `recipient.${nonce}@example.test`;
    await auth.createUser({uid: actorId, email: `actor.${nonce}@example.test`});
    await auth.createUser({uid: studentId, email});
    await auth.createUser({uid: vendorId, email: `vendor.${nonce}@example.test`});
    await auth.setCustomUserClaims(actorId, {...claims, role: "admin"});
    await auth.setCustomUserClaims(studentId, {...claims, role: "student", studentId});
    await auth.setCustomUserClaims(vendorId, {role: "vendor", isVendor: true});
    await root.set({instituteId, status: "active", licenseVersion: "v1", authorizationVersion: 1,
      billingContactEmail: email, createdAt: clock, registeredName: "Communication fixture",
      settingsUsers: {[actorId]: {role: "admin", status: "active", email: `actor.${nonce}@example.test`}}});
    await root.collection("license").doc("current").set({licenseVersion: "v1", currentLayer: "L2", licenseState: "active",
      expiryDate: "2029-01-01T00:00:00.000Z", gracePeriodEndsAt: null, featureFlags: flags, activeStudentLimit: 100, concurrentSessionLimit: 10});
    const student = root.collection("students").doc(studentId);
    await student.set({studentId, email, fullName: "Student <private>", status: "invited", deleted: false, version: 1});
    const messages: EmailDeliveryMessage[] = [];
    const sender = {send: async (message: EmailDeliveryMessage) => {
      messages.push(message); return {providerMessageId: "PROVIDER_PRIVATE_REFERENCE"};
    }};
    const worker = (provider = sender, authClient = auth) => new ConsumerCommunicationService({firestore: db, now: () => clock, provider, auth: authClient});
    const resend = async () => {
      const service = new AdminStudentOnboardingResendService({firestore: db, getCurrentTimestamp: () => clock.toDate()});
      const request = service.normalizeRequest({actorId, actorRole: "admin", instituteId, studentId, idempotencyKey: randomUUID()});
      const receipt = await service.resendOnboardingEmail(request);
      return {service, request, receipt, ref: db.collection("emailQueue").doc(receipt.jobId)};
    };
    return {instituteId, actorId, studentId, vendorId, auth, root, student, claims, email, messages, sender, worker, resend,
      now: () => clock, advance: (milliseconds: number) => {
        clock = Timestamp.fromMillis(clock.toMillis() + milliseconds);
      }};
  };

  test("consumer outbox: real onboarding producer/replay and concurrent workers preserve one accepted send", async () => fixture(async (f) => {
    const {service, request, receipt, ref} = await f.resend();
    const before = (await ref.get()).data(); const audit = f.root.collection("auditLogs").doc(receipt.auditId); const auditBefore = (await audit.get()).data();
    assert.equal(before?.source, "consumer_communications_v1");
    assert.equal(before?.provenance.producer, "student_resend");
    assert.equal((await service.resendOnboardingEmail(request)).disposition, "replayed");
    assert.deepEqual((await ref.get()).data(), before);
    const outcomes = await Promise.all([f.worker().processCommunication(ref.id), f.worker().processCommunication(ref.id)]);
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.equal(f.messages.length, 1);
    const final = (await ref.get()).data();
    assert.equal(final?.deliveryState, "accepted");
    assert.equal(final?.status, "sent");
    assert.equal(final?.retryCount, 1);
    assert.equal(final?.providerMessageIdHash, sha("PROVIDER_PRIVATE_REFERENCE"));
    assert.equal(final?.nextAttemptAt, null);
    assert.equal(JSON.stringify(final).includes("oobCode"), false);
    assert.equal(JSON.stringify(final).includes("PROVIDER_PRIVATE_REFERENCE"), false);
    assert.equal(f.messages[0].recipientEmail, f.email);
    assert.equal(f.messages[0].html.includes("Student &lt;private&gt;"), true);
    assert.equal(f.messages[0].text.includes("oobCode="), true);
    assert.equal(await f.worker().processCommunication(ref.id), false);
    assert.deepEqual((await audit.get()).data(), auditBefore);
    assert.equal((await service.resendOnboardingEmail(request)).status, "pending");
  }));

  test("consumer outbox: real bulk-import job is admitted with its own immutable audit", async () => fixture(async (f) => {
    const service = new StudentBulkIngestionService({firestore: db, auth: f.auth, getCurrentTimestamp: () => f.now().toDate(),
      logStudentImport: administrativeActionLoggingService.logStudentImport.bind(administrativeActionLoggingService)});
    const input = service.normalizeRequest({actorId: f.actorId, actorRole: "admin", actorLicenseLayer: "L2", instituteId: f.instituteId,
      commit: true, deactivateMissing: false, idempotencyKey: randomUUID(),
      csvContent: `StudentID,FullName,Email,Batch\n${f.studentId},Imported Student,${f.email},Batch-A`});
    const result = await service.ingestStudents(input);
    assert.equal(result.committed, true);
    const rows = await db.collection("emailQueue").where("instituteId", "==", f.instituteId).get();
    assert.equal(rows.size, 1);
    assert.equal(rows.docs[0].get("provenance.producer"), "student_import");
    assert.equal(rows.docs[0].get("provenance.auditId"), result.auditId);
    assert.equal(await f.worker().processCommunication(rows.docs[0].id), true);
    assert.equal((await rows.docs[0].ref.get()).get("deliveryState"), "accepted");
    assert.equal(f.messages.length, 1);
  }));

  test("consumer outbox: actual teacher assignment producer sends current frozen schedule only", async () => fixture(async (f) => {
    await f.auth.setCustomUserClaims(f.actorId, {...f.claims, role: "teacher"});
    await f.root.update({[`settingsUsers.${f.actorId}.role`]: "teacher"});
    await f.student.update({status: "active"});
    const year = f.root.collection("academicYears").doc("year"); const run = year.collection("runs").doc("run");
    await year.set({status: "Active"});
    await run.set({status: "scheduled", revision: 1, recipientStudentIds: [f.studentId], testName: "Math <schedule>", timezone: "UTC",
      startWindow: f.now(), endWindow: Timestamp.fromMillis(f.now().toMillis() + 3_600_000)});
    const producer = new AdminAssignmentOperationsService({firestore: db, now: f.now, resolveCurrentYearId: async () => "year"});
    const request = producer.normalizeNotificationResendRequest({actorId: f.actorId, actorRole: "teacher", instituteId: f.instituteId,
      runId: "run", body: {expectedRevision: 1, idempotencyKey: randomUUID()}});
    const result = await producer.resendRunNotifications(request);
    assert.equal(result.queuedNotificationCount, 1);
    const rows = await db.collection("emailQueue").where("instituteId", "==", f.instituteId).get();
    assert.equal(rows.size, 1);
    assert.equal(rows.docs[0].get("provenance.revision"), 2);
    assert.equal(await f.worker().processDueCommunications(), 1);
    assert.equal(f.messages.length, 1);
    assert.equal(f.messages[0].html.includes("Math &lt;schedule&gt;"), true);
    assert.equal((await run.get()).get("revision"), 2);
    assert.equal((await rows.docs[0].ref.get()).get("deliveryState"), "accepted");
    assert.equal((await producer.resendRunNotifications(request)).disposition, "replayed");
    assert.equal(await f.worker().processDueCommunications(), 0);
    await producer.resendRunNotifications({...request, expectedRevision: 2, idempotencyKey: randomUUID()});
    // A source window changed after the actual command; never send its stale payload.
    await run.update({endWindow: Timestamp.fromMillis(f.now().toMillis() - 1)});
    assert.equal(await f.worker().processDueCommunications(), 1);
    assert.equal(f.messages.length, 1);
  }));

  test("consumer outbox: both actual invoice communication commands preserve zero/money and dual audits", async () => fixture(async (f) => {
    const invoice = f.root.collection("billingRecords").doc("invoice");
    await invoice.set({instituteId: f.instituteId, invoiceId: "invoice", commercialStatus: "open", status: "failed", amountDueMinor: 0, amountPaidMinor: 0,
      currency: "INR", provider: "manual", revision: 1, createdAt: f.now(), updatedAt: f.now(), issuedAt: null, dueAt: null});
    const producer = new VendorInvoicesService({firestore: db, now: () => f.now().toDate(), provider: new UnavailableVendorCommercialProvider()});
    for (const action of ["resend_invoice", "send_payment_reminder"] as const) {
      const request = {actorId: f.vendorId, actorRole: "vendor" as const, instituteId: f.instituteId, invoiceId: "invoice",
        command: {action, expectedRevision: 1, idempotencyKey: randomUUID(), reason: "Controlled notification"}};
      const receipt = await producer.communicateInvoice(request); const row = db.doc(`emailQueue/${receipt.deliveryId}`);
      const audit = f.root.collection("auditLogs").doc(receipt.auditEventId); const before = (await audit.get()).data();
      assert.equal(await f.worker().processCommunication(row.id), true);
      assert.equal((await row.get()).get("deliveryState"), "accepted");
      assert.equal(f.messages[f.messages.length - 1]?.text.includes("0 INR minor units"), true);
      assert.equal(f.messages[f.messages.length - 1]?.text.includes("not a payment confirmation"), true);
      assert.deepEqual((await audit.get()).data(), before);
      assert.equal((await producer.communicateInvoice(request)).replayed, true);
      assert.equal((await db.doc(`vendorAuditLogs/${receipt.auditEventId}`).get()).exists, true);
    }
    assert.equal(f.messages.length, 2);
    assert.equal((await invoice.get()).get("revision"), 1);
    assert.equal((await invoice.get()).get("amountPaidMinor"), 0);
    const pending = await producer.communicateInvoice({actorId: f.vendorId, actorRole: "vendor", instituteId: f.instituteId, invoiceId: "invoice",
      command: {action: "send_payment_reminder", expectedRevision: 1, idempotencyKey: randomUUID(), reason: "Current payment authority"}});
    await invoice.update({commercialStatus: "paid"});
    await f.worker().processCommunication(pending.deliveryId);
    assert.equal((await db.doc(`emailQueue/${pending.deliveryId}`).get()).get("deliveryState"), "not_sent");
    assert.equal(f.messages.length, 2);
  }));

  test("consumer outbox: current actor/recipient/tenant/source/audit and envelope revocation deny dispatch", async () => {
    const variants: Array<(f: Awaited<ReturnType<typeof seed>>, ref: FirebaseFirestore.DocumentReference, auditId: string) => Promise<unknown>> = [
      (f) => f.auth.updateUser(f.actorId, {disabled: true}),
      (f) => f.auth.updateUser(f.studentId, {disabled: true}),
      (f) => f.auth.setCustomUserClaims(f.actorId, {...f.claims, role: "teacher"}),
      (f) => f.auth.setCustomUserClaims(f.studentId, {...f.claims, instituteId: "foreign", role: "student", studentId: f.studentId}),
      (f) => f.root.update({settingsUsers: {}}),
      (f) => f.root.update({status: "suspended"}),
      (f) => f.root.collection("license").doc("current").update({licenseState: "expired"}),
      (f) => f.student.update({status: "inactive"}),
      (f) => f.student.update({email: "different@example.test"}),
      (f, _ref, auditId) => f.root.collection("auditLogs").doc(auditId).delete(),
      (_f, ref) => ref.update({recipientEmail: "foreign@example.test"}),
      (_f, ref) => ref.update({"provenance.auditId": "../foreign"}),
    ];
    for (const change of variants) {
      await fixture(async (f) => {
        const {ref, receipt} = await f.resend();
        await change(f, ref, receipt.auditId);
        assert.equal(await f.worker().processCommunication(ref.id), true);
        const row = await ref.get();
        assert.equal(row.get("status"), "failed");
        assert.equal(row.get("deliveryState"), "not_sent");
        assert.equal(f.messages.length, 0);
        f.advance(30 * 60_000);
        assert.equal(await f.worker().processCommunication(ref.id), false);
      });
    }
  });

  test("consumer outbox: reauthorizes after real Auth action-link creation before sending", async () => fixture(async (f) => {
    const {ref} = await f.resend();
    const worker = new ConsumerCommunicationService({firestore: db, now: f.now, provider: f.sender,
      auth: {getUser: (uid) => f.auth.getUser(uid), generatePasswordResetLink: async (email) => {
        const link = await f.auth.generatePasswordResetLink(email);
        await f.auth.updateUser(f.studentId, {disabled: true});
        return link;
      }}});
    assert.equal(await worker.processCommunication(ref.id), true);
    assert.equal((await ref.get()).get("lastErrorCode"), "communication_authority_changed");
    assert.equal(f.messages.length, 0);
  }));

  test("consumer outbox: explicit rejected retry is bounded while network ambiguity never auto-resends", async () => fixture(async (f) => {
    const {ref} = await f.resend();
    let calls = 0;
    const service = new ConsumerCommunicationService({firestore: db, now: f.now, auth: f.auth, provider: {send: async () => {
      calls += 1;
      if (calls === 1) throw new EmailDeliveryProviderError("provider_http_429", true, "PRIVATE_PROVIDER_BODY");
      return {providerMessageId: "PRIVATE_MESSAGE_ID"};
    }}});
    await service.processCommunication(ref.id);
    assert.equal((await ref.get()).get("status"), "retrying");
    assert.equal(await service.processCommunication(ref.id), false);
    f.advance(60_000);
    await service.processCommunication(ref.id);
    assert.equal((await ref.get()).get("deliveryState"), "accepted");
    assert.equal((await ref.get()).get("retryCount"), 2);
    assert.equal(calls, 2);
    const uncertain = await f.resend();
    const failed = new ConsumerCommunicationService({firestore: db, now: f.now, auth: f.auth, provider: {send: async () => {
      calls += 1;
      throw new EmailDeliveryProviderError("provider_network_error", true, "PRIVATE_PROVIDER_BODY");
    }}});
    await failed.processCommunication(uncertain.ref.id);
    assert.equal((await uncertain.ref.get()).get("deliveryState"), "uncertain");
    f.advance(6 * 3_600_000);
    assert.equal(await failed.processCommunication(uncertain.ref.id), false);
    assert.equal(calls, 3);
    assert.equal(JSON.stringify((await uncertain.ref.get()).data()).includes("PRIVATE_PROVIDER_BODY"), false);
  }));

  test("consumer outbox: lease UUID fences takeover and expired dispatch is uncertain", async () => fixture(async (f) => {
    const {ref} = await f.resend();
    let resume!: () => void; let reached!: () => void;
    const entered = new Promise<void>((done) => {
      reached = done;
    }); const gate = new Promise<void>((done) => {
      resume = done;
    });
    let calls = 0;
    const worker = new ConsumerCommunicationService({firestore: db, now: f.now, auth: f.auth, provider: {send: async () => {
      calls += 1; reached(); await gate; return {providerMessageId: "DELAYED_PRIVATE_REFERENCE"};
    }}});
    const active = worker.processCommunication(ref.id);
    try {
      await Promise.race([entered, active.then(() => assert.fail("Worker did not reach the controlled provider"))]);
      f.advance(6 * 60_000);
      assert.equal(await f.worker().processCommunication(ref.id), true);
      assert.equal((await ref.get()).get("deliveryState"), "uncertain");
    } finally {
      resume(); await active;
    }
    assert.equal((await ref.get()).get("deliveryState"), "uncertain");
    assert.equal(calls, 1);
    assert.equal(f.messages.length, 0);
    const preparing = await f.resend();
    await preparing.ref.update({status: "processing", dispatchPhase: "preparing", activeAttempt: "old-owner",
      retryCount: 1, nextAttemptAt: f.now()});
    await f.worker().processCommunication(preparing.ref.id);
    assert.equal((await preparing.ref.get()).get("retryCount"), 2);
    assert.equal((await preparing.ref.get()).get("deliveryState"), "accepted");
  }));

  test("consumer outbox: no historical admission; malformed envelopes and max attempts fail closed", async () => fixture(async (f) => {
    const legacy = db.collection("emailQueue").doc(`legacy_${f.studentId}`);
    await legacy.set({instituteId: f.instituteId, status: "pending", recipientEmail: f.email, templateType: "student_onboarding"});
    assert.equal(await f.worker().processCommunication(legacy.id), false);
    const {ref} = await f.resend();
    await ref.update({retryCount: 5});
    assert.equal(await f.worker().processCommunication(ref.id), true);
    assert.equal((await ref.get()).get("lastErrorCode"), "communication_attempts_exhausted");
    const malformed = await f.resend();
    await malformed.ref.update({schemaVersion: 2});
    assert.equal(await f.worker().processCommunication(malformed.ref.id), true);
    assert.equal((await malformed.ref.get()).get("lastErrorCode"), "invalid_communication_authority");
    assert.equal(f.messages.length, 0);
    const replayedEnvelope = await f.resend();
    const copy = db.doc(`emailQueue/copied_${f.studentId}`);
    await copy.set((await replayedEnvelope.ref.get()).data() ?? {});
    assert.equal(await f.worker().processCommunication(copy.id), true);
    assert.equal((await copy.get()).get("deliveryState"), "not_sent");
    const fresh = buildConsumerCommunicationDocument({createdAt: f.now(), instituteId: f.instituteId, recipientEmail: f.email,
      templateType: "student_onboarding", payload: {instituteId: f.instituteId, studentId: f.studentId}},
    {actorId: f.actorId, actorRole: "admin", auditId: "missing", fingerprint: "a".repeat(64), commandId: null, producer: "student_import", revision: null});
    const orphan = db.doc(`emailQueue/orphan_${f.studentId}`); await orphan.set(fresh);
    assert.equal(await f.worker().processCommunication(orphan.id), true);
    assert.equal((await orphan.get()).get("deliveryState"), "not_sent");
    await assert.rejects(f.worker().processDueCommunications(0), /between 1 and 50/u);
  }));
}
