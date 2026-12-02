/* eslint-disable max-len */
import {createHash, randomUUID} from "node:crypto";
import type {Auth, UserRecord} from "firebase-admin/auth";
import {Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp, getFirestore} from "../utils/firebaseAdmin";
import {currentIdentityClaims, hasCurrentStaffMembership} from "./currentAccountIdentity";
import {InstituteAuthorityEnforcementError, InstituteAuthorityEnforcementService} from "./instituteAuthorityEnforcement";
import {EmailDeliveryMessage, EmailDeliveryProvider, EmailDeliveryProviderError, emailDeliveryProvider} from "./emailDeliveryProvider";
import {createLogger} from "./logging";

const SOURCE = "consumer_communications_v1";
const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const RETRY_MS = [60_000, 300_000, 900_000, 3_600_000];
type Producer = "student_resend" | "student_import" | "assignment" | "invoice";
interface Provenance {
  actorId: string;
  actorRole: string;
  auditId: string;
  commandId: string | null;
  fingerprint: string;
  producer: Producer;
  revision: number | null;
}
interface JobBody extends Record<string, unknown> {
  createdAt: Timestamp;
  instituteId: string;
  payload: Record<string, unknown>;
  recipientEmail: string;
  templateType: string;
}
interface Job extends JobBody {
  immutableFingerprint: string;
  provenance: Provenance;
  retryCount: number;
}
interface Dependencies {
  auth?: Pick<Auth, "getUser" | "generatePasswordResetLink">;
  firestore: FirebaseFirestore.Firestore;
  now?: () => Timestamp;
  provider?: EmailDeliveryProvider;
}
class ConsumerCommunicationAuthorityError extends Error {}
const deny = (): never => {
  throw new ConsumerCommunicationAuthorityError("Consumer communication authority changed.");
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => typeof v === "string" && v === v.trim() && v.length > 0 && v.length <= 2048 ? v : deny();
const id = (v: unknown): string => {
  const value = text(v);
  if (value.length > 256 || value === "." || value === ".." || value.includes("/") || value.includes("\\") ||
      [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return deny();
  return value;
};
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const stable = (v: unknown): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]` :
  isRecord(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);
const fingerprint = (job: JobBody, provenance: Provenance): string => hash(stable({
  createdAt: job.createdAt.toMillis(), instituteId: job.instituteId, payload: job.payload,
  provenance, recipientEmail: job.recipientEmail, templateType: job.templateType,
}));
const escapeHtml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");

/**
 * Opt in only newly committed jobs; historical jobs require an explicit migration.
 * @param {JobBody} job Server-created queue body.
 * @param {Provenance} provenance Immutable source-command authority.
 * @return {Record<string, unknown>} Versioned, fingerprinted queue document.
 */
export const buildConsumerCommunicationDocument = (job: JobBody, provenance: Provenance): Record<string, unknown> => ({
  ...job, source: SOURCE, schemaVersion: 1, provenance,
  immutableFingerprint: fingerprint(job, provenance),
  activeAttempt: null, dispatchPhase: null, deliveryState: "queued", lastErrorCode: null,
  nextAttemptAt: job.createdAt, providerMessageIdHash: null, retryCount: 0,
  sentAt: null, status: "pending", updatedAt: job.createdAt,
});

const parseJob = (value: Record<string, unknown>): Job => {
  if (value.schemaVersion !== 1 || !(value.createdAt instanceof Timestamp) ||
      !isRecord(value.payload) || !isRecord(value.provenance)) return deny();
  const p = value.provenance;
  if (!["student_resend", "student_import", "assignment", "invoice"].includes(String(p.producer)) ||
      !/^[a-f0-9]{64}$/u.test(String(p.fingerprint)) ||
      (p.revision !== null && (!Number.isSafeInteger(p.revision) || Number(p.revision) < 1))) return deny();
  const provenance: Provenance = {
    actorId: id(p.actorId), actorRole: text(p.actorRole), auditId: id(p.auditId),
    commandId: p.commandId === null ? null : id(p.commandId), fingerprint: text(p.fingerprint),
    producer: p.producer as Producer, revision: p.revision as number | null,
  };
  const job: Job = {
    ...value, createdAt: value.createdAt, instituteId: id(value.instituteId), payload: value.payload,
    recipientEmail: text(value.recipientEmail), templateType: text(value.templateType), provenance,
    immutableFingerprint: text(value.immutableFingerprint), retryCount: Number(value.retryCount),
  };
  if (job.recipientEmail !== job.recipientEmail.toLowerCase() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(job.recipientEmail) ||
      typeof value.retryCount !== "number" || !Number.isSafeInteger(job.retryCount) || job.retryCount < 0 || job.retryCount > MAX_ATTEMPTS ||
      job.payload.instituteId !== job.instituteId || fingerprint(job, provenance) !== job.immutableFingerprint) return deny();
  const expected = provenance.producer === "invoice" ?
    ["commercial_resend_invoice", "commercial_send_payment_reminder"] :
    provenance.producer === "assignment" ? ["assignment_notification"] : ["student_onboarding"];
  const roles = provenance.producer === "invoice" ? ["vendor"] : provenance.producer === "assignment" ? ["admin", "teacher"] : ["admin"];
  if (!expected.includes(job.templateType) || !roles.includes(provenance.actorRole)) return deny();
  return job;
};

/** Provider acceptance is recorded separately from recipient delivery. */
export class ConsumerCommunicationService {
  private readonly logger = createLogger("ConsumerCommunicationService");
  constructor(private readonly dependencies: Dependencies = {firestore: getFirestore()}) {}
  private now(): Timestamp {
    return (this.dependencies.now ?? Timestamp.now)();
  }
  private auth(): Pick<Auth, "getUser" | "generatePasswordResetLink"> {
    return this.dependencies.auth ?? getFirebaseAdminApp().auth();
  }

  public async processDueCommunications(limit = 50): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Communication limit must be between 1 and 50.");
    const due = await this.dependencies.firestore.collection("emailQueue")
      .where("source", "==", SOURCE).where("nextAttemptAt", "<=", this.now()).limit(limit).get();
    let count = 0;
    for (const row of due.docs) if (await this.processCommunication(row.id)) count += 1;
    return count;
  }

  public async processCommunication(jobId: string): Promise<boolean> {
    const reference = this.dependencies.firestore.collection("emailQueue").doc(id(jobId));
    const claimed = await this.dependencies.firestore.runTransaction(async (tx) => {
      const snapshot = await tx.get(reference); const value = snapshot.data();
      if (!value || value.source !== SOURCE || !(value.nextAttemptAt instanceof Timestamp) ||
          value.nextAttemptAt.toMillis() > this.now().toMillis() ||
          !["pending", "retrying", "processing"].includes(value.status)) return null;
      let job: Job;
      try {
        job = parseJob(value);
      } catch {
        tx.update(reference, {status: "failed", deliveryState: "not_sent", lastErrorCode: "invalid_communication_authority", nextAttemptAt: null, updatedAt: this.now()});
        return {finished: true as const};
      }
      if (value.status === "processing" && value.dispatchPhase !== "preparing") {
        // A prior provider request may have succeeded. Never automatically resend.
        tx.update(reference, {status: "failed", deliveryState: "uncertain", lastErrorCode: "communication_outcome_unknown", nextAttemptAt: null, activeAttempt: null, updatedAt: this.now()});
        return {finished: true as const};
      }
      if (job.retryCount >= MAX_ATTEMPTS) {
        tx.update(reference, {status: "failed", deliveryState: "not_sent", lastErrorCode: "communication_attempts_exhausted", nextAttemptAt: null, activeAttempt: null, updatedAt: this.now()});
        return {finished: true as const};
      }
      const attempt = randomUUID(); const now = this.now();
      tx.update(reference, {status: "processing", activeAttempt: attempt, dispatchPhase: "preparing",
        retryCount: job.retryCount + 1, lastAttemptAt: now, nextAttemptAt: Timestamp.fromMillis(now.toMillis() + LEASE_MS), updatedAt: now});
      return {finished: false as const, attempt, job};
    });
    if (!claimed) return false;
    if (claimed.finished) return true;
    const {job, attempt} = claimed;
    let dispatching = false;
    try {
      const accounts = await this.accounts(job);
      const content = await this.dependencies.firestore.runTransaction((tx) => this.authorize(tx, jobId, job, accounts));
      const actionLink = job.templateType === "student_onboarding" ? await this.auth().generatePasswordResetLink(job.recipientEmail) : null;
      const message = this.message(jobId, job, content, actionLink);
      const freshAccounts = await this.accounts(job);
      const owns = await this.dependencies.firestore.runTransaction(async (tx) => {
        const snapshot = await tx.get(reference);
        if (snapshot.get("activeAttempt") !== attempt || snapshot.get("status") !== "processing" || snapshot.get("dispatchPhase") !== "preparing") return false;
        const current = parseJob(snapshot.data() ?? {});
        if (current.immutableFingerprint !== job.immutableFingerprint) return deny();
        const fresh = await this.authorize(tx, jobId, current, freshAccounts);
        if (stable(fresh) !== stable(content)) return deny();
        tx.update(reference, {dispatchPhase: "dispatching", updatedAt: this.now()});
        return true;
      });
      if (!owns) return false;
      dispatching = true;
      const result = await (this.dependencies.provider ?? emailDeliveryProvider).send(message);
      await this.finish(reference, attempt, {status: "sent", deliveryState: "accepted", acceptedAt: this.now(),
        sentAt: this.now(), providerMessageIdHash: result.providerMessageId ? hash(result.providerMessageId) : null,
        lastErrorCode: null, nextAttemptAt: null});
      this.logger.info("Consumer communication provider accepted request.", {jobId, templateType: job.templateType});
    } catch (error) {
      const authorityFailure = error instanceof ConsumerCommunicationAuthorityError || error instanceof InstituteAuthorityEnforcementError;
      const rejected = error instanceof EmailDeliveryProviderError &&
        (error.code === "provider_not_configured" || /^provider_http_(400|401|403|404|405|413|415|422|425|429)$/u.test(error.code));
      const uncertain = dispatching && !rejected;
      const retryable = !uncertain && !authorityFailure &&
        (!(error instanceof EmailDeliveryProviderError) || error.retryable) && job.retryCount + 1 < MAX_ATTEMPTS;
      const code = uncertain ? "communication_outcome_unknown" : authorityFailure ? "communication_authority_changed" :
        error instanceof EmailDeliveryProviderError ? error.code : "communication_processing_error";
      await this.finish(reference, attempt, {status: retryable ? "retrying" : "failed",
        deliveryState: uncertain ? "uncertain" : "not_sent", lastErrorCode: code,
        nextAttemptAt: retryable ? Timestamp.fromMillis(this.now().toMillis() + RETRY_MS[Math.min(job.retryCount, RETRY_MS.length - 1)]) : null});
      this.logger.warn("Consumer communication processing stopped.", {jobId, errorCode: code});
    }
    return true;
  }

  private async finish(reference: FirebaseFirestore.DocumentReference, attempt: string, fields: Record<string, unknown>): Promise<void> {
    await this.dependencies.firestore.runTransaction(async (tx) => {
      const snapshot = await tx.get(reference);
      if (snapshot.get("activeAttempt") !== attempt || snapshot.get("status") !== "processing") return;
      tx.update(reference, {...fields, activeAttempt: null, dispatchPhase: null, updatedAt: this.now()});
    });
  }

  private async accounts(job: Job): Promise<{actor: UserRecord; student: UserRecord | null}> {
    const load = async (uid: string): Promise<UserRecord> => {
      try {
        const user = await this.auth().getUser(uid);
        if (user.uid !== uid || user.disabled) return deny();
        return user;
      } catch (error) {
        if ((error as {code?: string}).code === "auth/user-not-found") return deny();
        throw error;
      }
    };
    const actor = await load(job.provenance.actorId);
    let identity;
    try {
      identity = currentIdentityClaims(actor.customClaims ?? {}, actor.uid);
    } catch {
      return deny();
    }
    if (identity.role !== job.provenance.actorRole || (identity.role !== "vendor" && identity.instituteId !== job.instituteId)) return deny();
    const student = job.provenance.producer === "invoice" ? null : await load(id(job.payload.studentId));
    if (student) {
      let recipient;
      try {
        recipient = currentIdentityClaims(student.customClaims ?? {}, student.uid);
      } catch {
        return deny();
      }
      if (recipient.role !== "student" || recipient.instituteId !== job.instituteId ||
          recipient.studentId !== student.uid || student.email?.toLowerCase() !== job.recipientEmail) return deny();
    }
    return {actor, student};
  }

  private async authorize(tx: FirebaseFirestore.Transaction, jobId: string, job: Job,
    accounts: {actor: UserRecord; student: UserRecord | null}): Promise<Record<string, unknown>> {
    const db = this.dependencies.firestore; const root = db.doc(`institutes/${job.instituteId}`); const p = job.provenance;
    const [institute, audit] = await tx.getAll(root, root.collection("auditLogs").doc(p.auditId));
    if (!institute.exists || !audit.exists || audit.get("instituteId") !== job.instituteId ||
        (audit.get("actorId") ?? audit.get("actorUserId")) !== p.actorId || audit.get("actorRole") !== p.actorRole ||
        (audit.get("metadata.requestFingerprint") ?? audit.get("fingerprint")) !== p.fingerprint) return deny();
    if (p.producer === "invoice") {
      const invoiceId = id(job.payload.invoiceId); const commandId = id(p.commandId);
      const [invoice, command, rootAudit] = await tx.getAll(root.collection("billingRecords").doc(invoiceId),
        root.collection("commercialCommands").doc(commandId), db.collection("vendorAuditLogs").doc(p.auditId));
      if (!invoice.exists || invoice.get("revision") !== p.revision || (invoice.get("instituteId") !== undefined && invoice.get("instituteId") !== job.instituteId) ||
          !rootAudit.exists || rootAudit.get("fingerprint") !== p.fingerprint || rootAudit.get("actorUserId") !== p.actorId ||
          rootAudit.get("instituteId") !== job.instituteId || rootAudit.get("actorRole") !== "vendor" ||
          rootAudit.get("targetId") !== invoiceId || rootAudit.get("action") !== job.payload.action ||
          audit.get("targetId") !== invoiceId || audit.get("action") !== job.payload.action ||
          command.get("fingerprint") !== p.fingerprint || command.get("receipt.deliveryId") !== jobId ||
          command.get("receipt.auditEventId") !== p.auditId || command.get("receipt.commandId") !== commandId ||
          jobId !== `commercial_email_${commandId.slice(-40)}` ||
          job.templateType !== `commercial_${job.payload.action}`) return deny();
      const profile = institute.get("profile"); const billingEmail = institute.get("billingContactEmail") ?? (isRecord(profile) ? profile.contactEmail : null);
      if (typeof billingEmail !== "string" || billingEmail.toLowerCase() !== job.recipientEmail) return deny();
      const status = text(invoice.get("commercialStatus") ?? invoice.get("status"));
      if (job.payload.action === "send_payment_reminder" && !["open", "past_due"].includes(status)) return deny();
      const due = invoice.get("amountDueMinor"); const currency = invoice.get("currency");
      if (!Number.isSafeInteger(due) || due < 0 || typeof currency !== "string" || !/^[A-Z]{3}$/u.test(currency)) return deny();
      return {invoiceId, status, amountDueMinor: due, currency};
    }
    if (!hasCurrentStaffMembership(institute.get("settingsUsers"), p.actorId, p.actorRole)) return deny();
    const authority = new InstituteAuthorityEnforcementService({firestore: db, now: () => this.now().toDate()});
    const current = await authority.readCurrentAuthority(tx, job.instituteId);
    authority.assertTokenAuthority(current, accounts.actor.customClaims ?? {});
    authority.assertTokenAuthority(current, accounts.student?.customClaims ?? {});
    const studentId = id(job.payload.studentId); const student = await tx.get(root.collection("students").doc(studentId));
    const studentEmail = student.get("email");
    if (!student.exists || student.get("deleted") === true || typeof studentEmail !== "string" || studentEmail.toLowerCase() !== job.recipientEmail ||
        (student.get("studentId") !== undefined && student.get("studentId") !== studentId)) return deny();
    const fullName = text(student.get("fullName") ?? student.get("name") ?? studentId);
    if (p.producer === "assignment") {
      const yearId = id(job.payload.yearId); const runId = id(job.payload.runId);
      const [year, run] = await tx.getAll(root.collection("academicYears").doc(yearId),
        root.collection("academicYears").doc(yearId).collection("runs").doc(runId));
      const recipients = run.get("recipientStudentIds"); const start = run.get("startWindow"); const end = run.get("endWindow");
      if (audit.get("actionType") !== "RESEND_ASSIGNMENT_NOTIFICATION" || audit.get("entityId") !== runId ||
          audit.get("metadata.command") !== "notification-resend" || jobId !== `assignment_notification_${hash(`${p.auditId}:${studentId}`).slice(0, 40)}` ||
          !year.exists || !["active", "started", "scheduled"].includes(String(year.get("status")).toLowerCase()) || !run.exists ||
          !["scheduled", "active"].includes(String(run.get("status")).toLowerCase()) || run.get("revision") !== p.revision ||
          String(student.get("status")).toLowerCase() !== "active" || !Array.isArray(recipients) || !recipients.includes(studentId) ||
          !(start instanceof Timestamp) || !(end instanceof Timestamp) || end.toMillis() <= this.now().toMillis() ||
          start.toDate().toISOString() !== job.payload.startWindow || end.toDate().toISOString() !== job.payload.endWindow ||
          run.get("testName") !== job.payload.testName || run.get("timezone") !== job.payload.timezone) return deny();
      return {fullName, testName: text(run.get("testName")), startWindow: job.payload.startWindow, endWindow: job.payload.endWindow, timezone: text(run.get("timezone"))};
    }
    if (String(student.get("status")).toLowerCase() !== "invited") return deny();
    if (p.producer === "student_resend") {
      if (audit.get("actionType") !== "RESEND_STUDENT_ONBOARDING" || audit.get("entityId") !== studentId ||
          audit.get("afterState.jobId") !== jobId || audit.get("metadata.result.jobId") !== jobId ||
          jobId !== `student_onboarding_${p.auditId.replace(/^student_onboarding_resend_/u, "")}`) return deny();
    } else if (audit.get("actionType") !== "IMPORT_STUDENTS" ||
        jobId !== `student_import_${hash(`${job.instituteId}:${text(audit.get("metadata.idempotencyKeyHash"))}:${studentId}`).slice(0, 40)}`) return deny();
    return {fullName};
  }

  private message(jobId: string, job: Job, content: Record<string, unknown>, actionLink: string | null): EmailDeliveryMessage {
    let subject: string; let body: string;
    if (job.templateType === "student_onboarding") {
      if (!actionLink) return deny();
      subject = "Set up your Parabolic student account";
      body = `${text(content.fullName)},\n\nYou have been invited to Parabolic Platform. Set your password: ${actionLink}\n\nIf you did not expect this message, you can ignore it.`;
    } else if (job.templateType === "assignment_notification") {
      subject = "Assignment notification";
      body = `${text(content.fullName)},\n\n${text(content.testName)} is available from ${text(content.startWindow)} until ${text(content.endWindow)} (${text(content.timezone)}). Sign in to your Student portal to view the assignment.`;
    } else {
      subject = job.payload.action === "send_payment_reminder" ? "Payment reminder" : "Invoice notification";
      body = `Invoice ${text(content.invoiceId)}\nStatus: ${text(content.status)}\nAmount due: ${content.amountDueMinor} ${text(content.currency)} minor units.\nThis is a billing notification, not a payment confirmation.`;
    }
    return {subject, text: body, html: `<p>${escapeHtml(body).replace(/\n/g, "<br>")}</p>`, recipientEmail: job.recipientEmail, idempotencyKey: hash(`${jobId}:${job.immutableFingerprint}`)};
  }
}

export const consumerCommunicationService = new ConsumerCommunicationService();
