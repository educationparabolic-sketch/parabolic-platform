/* eslint-disable max-len */
/* eslint-disable require-jsdoc */
import {createHash, randomUUID} from "node:crypto";
import {Timestamp} from "firebase-admin/firestore";
import type {
  VendorAdministratorCommunicationReceipt,
} from "../../../shared/contracts/vendorInstitutes";
import {currentIdentityClaims} from "./currentAccountIdentity";
import {getFirebaseAdminApp, getFirestore} from "../utils/firebaseAdmin";
import {
  EmailDeliveryProvider,
  EmailDeliveryProviderError,
  emailDeliveryProvider,
} from "./emailDeliveryProvider";

const EMAIL_QUEUE_COLLECTION = "emailQueue";
const SOURCE = "vendor_primary_administrator";
const MAX_RETRIES = 5;
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
const PROCESSING_LEASE_MS = 5 * 60_000;

type CommunicationKind = VendorAdministratorCommunicationReceipt["kind"];
type CommunicationStatus = "pending" | "processing" | "retrying" | "sent" | "failed" | "cancelled";

interface CurrentAccount {
  uid: string;
  email?: string;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
}

interface CommunicationJob {
  createdAt?: Timestamp;
  communicationKind: CommunicationKind;
  displayName: string;
  idempotencyKeyHash: string;
  instituteId: string;
  maxRetries: number;
  nextAttemptAt?: Timestamp;
  recipientEmail: string;
  retryCount: number;
  source: typeof SOURCE;
  status: CommunicationStatus;
  targetUserId: string;
}

interface CommunicationDependencies {
  auth?: {
    generateEmailVerificationLink(email: string): Promise<string>;
    generatePasswordResetLink(email: string): Promise<string>;
    getUser(uid: string): Promise<CurrentAccount>;
  };
  firestore: FirebaseFirestore.Firestore;
  now?: () => Timestamp;
  provider?: EmailDeliveryProvider;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const requiredString = (value: unknown, field: string): string => {
  const normalized = optionalString(value);
  if (!normalized) throw new Error(`Communication field "${field}" is invalid.`);
  return normalized;
};

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const escapeHtml = (value: string): string => value
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#039;");

const toJob = (value: unknown): CommunicationJob | null => {
  if (!isRecord(value) || value.source !== SOURCE) return null;
  const kind = optionalString(value.communicationKind);
  const status = optionalString(value.status);
  if ((kind !== "primary_administrator_invitation" && kind !== "primary_administrator_password_reset") ||
    !status || !["pending", "processing", "retrying", "sent", "failed", "cancelled"].includes(status) ||
    (value.nextAttemptAt !== null && value.nextAttemptAt !== undefined && !(value.nextAttemptAt instanceof Timestamp))) return null;
  const retryCount = typeof value.retryCount === "number" && Number.isInteger(value.retryCount) && value.retryCount >= 0 ? value.retryCount : 0;
  const maxRetries = typeof value.maxRetries === "number" && Number.isInteger(value.maxRetries) && value.maxRetries > 0 ? value.maxRetries : MAX_RETRIES;
  return {
    createdAt: value.createdAt instanceof Timestamp ? value.createdAt : undefined,
    communicationKind: kind,
    displayName: requiredString(value.displayName, "displayName"),
    idempotencyKeyHash: requiredString(value.idempotencyKeyHash, "idempotencyKeyHash"),
    instituteId: requiredString(value.instituteId, "instituteId"),
    maxRetries,
    nextAttemptAt: value.nextAttemptAt instanceof Timestamp ? value.nextAttemptAt : undefined,
    recipientEmail: requiredString(value.recipientEmail, "recipientEmail").toLowerCase(),
    retryCount,
    source: SOURCE,
    status: status as CommunicationStatus,
    targetUserId: requiredString(value.targetUserId, "targetUserId"),
  };
};

const receiptStatus = (
  status: CommunicationStatus,
): VendorAdministratorCommunicationReceipt["status"] => {
  // Sending to the provider does not confirm recipient delivery.
  if (status === "sent") return "queued";
  if (status === "failed" || status === "cancelled") return "failed";
  return "queued";
};

export class VendorAdministratorCommunicationAuthorityError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "VendorAdministratorCommunicationAuthorityError";
  }
}

const denyAuthority = (): never => {
  throw new VendorAdministratorCommunicationAuthorityError("communication_authority_changed", "Administrator authority no longer exists.");
};
const safeIdentifier = (value: string): boolean => value.length > 0 && value.length <= 128 && value === value.trim() &&
  value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") &&
  ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(",")}]` :
  isRecord(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}` :
    JSON.stringify(value) ?? "undefined";

const definiteProviderRejection = (code: unknown): boolean =>
  typeof code === "string" && (code === "provider_not_configured" ||
    /^provider_http_(400|401|403|404|405|413|415|422|425|429)$/u.test(code));

const errorDisposition = (error: unknown): {code: string; retryable: boolean} => {
  if (error instanceof EmailDeliveryProviderError) {
    return {code: error.code, retryable: error.retryable};
  }
  if (error instanceof VendorAdministratorCommunicationAuthorityError) {
    return {code: error.code, retryable: false};
  }
  return {code: "vendor_administrator_communication_error", retryable: true};
};

export const buildVendorAdministratorCommunicationDocument = (input: {
  commandIdHash: string;
  completedAt: Timestamp;
  displayName: string;
  instituteId: string;
  kind: CommunicationKind;
  recipientEmail: string;
  targetUserId: string;
}): {communicationId: string; data: Record<string, unknown>} => {
  const communicationId = `vendor_admin_communication_${input.commandIdHash.slice(0, 40)}`;
  return {
    communicationId,
    data: {
      communicationId,
      communicationKind: input.kind,
      createdAt: input.completedAt,
      displayName: input.displayName,
      idempotencyKeyHash: input.commandIdHash,
      instituteId: input.instituteId,
      lastAttemptAt: null,
      lastErrorCode: null,
      maxRetries: MAX_RETRIES,
      nextAttemptAt: input.completedAt,
      providerMessageIdHash: null,
      recipientEmail: input.recipientEmail,
      retryCount: 0,
      sentAt: null,
      source: SOURCE,
      status: "pending",
      targetUserId: input.targetUserId,
      templateType: input.kind,
      updatedAt: input.completedAt,
    },
  };
};

/** Processes redacted primary-administrator communication jobs. */
export class VendorAdministratorCommunicationService {
  constructor(private readonly dependencies: CommunicationDependencies = {
    firestore: getFirestore(),
  }) {}

  public async loadReceipt(
    communicationId: string,
  ): Promise<VendorAdministratorCommunicationReceipt> {
    const snapshot = await this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION).doc(communicationId).get();
    if (!snapshot.exists) throw new Error("Vendor administrator communication authority is missing.");
    const job = toJob(snapshot.data());
    if (!job) throw new Error("Vendor administrator communication authority is invalid.");
    return {
      communicationId,
      kind: job.communicationKind,
      status: receiptStatus(job.status),
    };
  }

  public async processDueCommunications(limit = 50): Promise<number> {
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 50;
    const now = this.now();
    const snapshot = await this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION)
      .where("source", "==", SOURCE)
      .where("nextAttemptAt", "<=", now)
      .limit(boundedLimit)
      .get();
    let processed = 0;
    for (const document of snapshot.docs) {
      if (await this.processCommunication(document.id)) processed += 1;
    }
    return processed;
  }

  public async processCommunication(communicationId: string): Promise<boolean> {
    const reference = this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION).doc(communicationId);
    const claimed = await this.dependencies.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      const job = snapshot.exists ? toJob(snapshot.data()) : null;
      if (!job || !job.nextAttemptAt ||
        !["pending", "retrying", "processing"].includes(job.status)) return null;
      const now = this.now();
      if (job.nextAttemptAt.toMillis() > now.toMillis()) return null;
      const stopped = (uncertain: boolean, code: string) => {
        transaction.update(reference, {
          activeAttempt: null, dispatchPhase: null, status: "failed",
          deliveryState: uncertain ? "uncertain" : "not_sent",
          lastErrorCode: code, nextAttemptAt: null, updatedAt: now,
        });
        return {finished: true as const};
      };
      if ((job.status === "processing" && snapshot.get("dispatchPhase") !== "preparing") ||
          (job.status === "retrying" && snapshot.get("deliveryState") !== "not_sent" &&
            !definiteProviderRejection(snapshot.get("lastErrorCode")))) {
        return stopped(true, "communication_outcome_unknown");
      }
      const priorAttempts = snapshot.get("attemptCount") ?? job.retryCount;
      if (!Number.isSafeInteger(snapshot.get("retryCount")) || snapshot.get("retryCount") < 0 ||
          !Number.isSafeInteger(priorAttempts) || priorAttempts < job.retryCount ||
          !Number.isSafeInteger(snapshot.get("maxRetries")) || snapshot.get("maxRetries") < 1 ||
          (job.status === "processing" && (snapshot.get("attemptCount") === undefined ||
            typeof snapshot.get("activeAttempt") !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(snapshot.get("activeAttempt"))))) {
        return stopped(false, "invalid_communication_authority");
      }
      if (priorAttempts >= Math.min(job.maxRetries, MAX_RETRIES)) {
        return stopped(false, "communication_attempts_exhausted");
      }
      const attemptNumber = priorAttempts + 1;
      const attempt = randomUUID();
      transaction.update(reference, {
        activeAttempt: attempt, attemptCount: attemptNumber, dispatchPhase: "preparing",
        lastAttemptAt: now,
        nextAttemptAt: Timestamp.fromMillis(now.toMillis() + PROCESSING_LEASE_MS),
        status: "processing",
        updatedAt: now,
      });
      return {finished: false as const, attempt, attemptNumber, job};
    });
    if (!claimed) return false;
    if (claimed.finished) return true;
    let dispatching = false;

    try {
      const accounts = await this.currentAccounts(claimed.job);
      const instituteName = await this.dependencies.firestore.runTransaction((transaction) =>
        this.authorize(transaction, reference, claimed.job, accounts));
      const message = await this.buildMessage(claimed.job, instituteName);
      const freshAccounts = await this.currentAccounts(claimed.job);
      const owns = await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        const lease = snapshot.get("nextAttemptAt");
        if (!snapshot.exists || snapshot.get("activeAttempt") !== claimed.attempt ||
            snapshot.get("status") !== "processing" || snapshot.get("dispatchPhase") !== "preparing" ||
            !(lease instanceof Timestamp) || lease.toMillis() <= this.now().toMillis()) return false;
        const currentName = await this.authorize(transaction, reference, claimed.job, freshAccounts);
        if (currentName !== instituteName) return denyAuthority();
        transaction.update(reference, {dispatchPhase: "dispatching", updatedAt: this.now()});
        return true;
      });
      if (!owns) return false;
      dispatching = true;
      const delivery = await (this.dependencies.provider ?? emailDeliveryProvider).send(message);
      const now = this.now();
      await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists || snapshot.get("status") !== "processing" ||
          snapshot.get("activeAttempt") !== claimed.attempt) return;
        transaction.update(reference, {
          activeAttempt: null,
          dispatchPhase: null,
          lastErrorCode: null,
          nextAttemptAt: null,
          providerMessageIdHash: delivery.providerMessageId ? sha256(delivery.providerMessageId) : null,
          acceptedAt: now,
          deliveryState: "accepted",
          sentAt: now,
          status: "sent",
          updatedAt: now,
        });
      });
      return true;
    } catch (error) {
      const uncertain = dispatching && !(error instanceof EmailDeliveryProviderError && definiteProviderRejection(error.code));
      const disposition = uncertain ? {code: "communication_outcome_unknown", retryable: false} : errorDisposition(error);
      await this.recordFailure(reference, claimed, disposition, uncertain);
      return true;
    }
  }

  private async currentAccounts(job: CommunicationJob): Promise<{actor: CurrentAccount; recipient: CurrentAccount}> {
    if (!safeIdentifier(job.instituteId) || !safeIdentifier(job.targetUserId) ||
        !/^[0-9a-f]{64}$/u.test(job.idempotencyKeyHash)) return denyAuthority();
    const command = await this.dependencies.firestore.doc(
      `institutes/${job.instituteId}/vendorCommands/vendor_admin_command_${job.idempotencyKeyHash.slice(0, 40)}`,
    ).get();
    const actorId: unknown = command.get("actorUserId");
    if (typeof actorId !== "string" || !safeIdentifier(actorId)) return denyAuthority();
    const auth = this.dependencies.auth ?? getFirebaseAdminApp().auth();
    let actor: CurrentAccount;
    try {
      actor = await auth.getUser(actorId);
    } catch (error) {
      if ((error as {code?: string}).code === "auth/user-not-found") return denyAuthority();
      throw error;
    }
    if (actor.uid !== actorId || actor.disabled !== false) return denyAuthority();
    return {actor, recipient: await auth.getUser(job.targetUserId)};
  }

  private async authorize(
    transaction: FirebaseFirestore.Transaction,
    reference: FirebaseFirestore.DocumentReference,
    job: CommunicationJob,
    accounts: {actor: CurrentAccount; recipient: CurrentAccount},
  ): Promise<string> {
    const suffix = job.idempotencyKeyHash.slice(0, 40);
    const commandId = `vendor_admin_command_${suffix}`;
    const auditId = `vendor_admin_audit_${suffix}`;
    const root = this.dependencies.firestore.doc(`institutes/${job.instituteId}`);
    const [queued, instituteSnapshot, commandSnapshot, auditSnapshot, rootAuditSnapshot] = await Promise.all([
      transaction.get(reference), transaction.get(root), transaction.get(root.collection("vendorCommands").doc(commandId)),
      transaction.get(root.collection("auditLogs").doc(auditId)),
      transaction.get(this.dependencies.firestore.doc(`vendorAuditLogs/${auditId}`)),
    ]);
    const queue = queued.data(); const institute = instituteSnapshot.data();
    const command = commandSnapshot.data(); const audit = auditSnapshot.data(); const rootAudit = rootAuditSnapshot.data();
    const sameTime = (value: unknown): boolean => value instanceof Timestamp && !!job.createdAt && value.isEqual(job.createdAt);
    if (!queue || !institute || !command || !audit || !rootAudit || !job.createdAt ||
        reference.id !== `vendor_admin_communication_${suffix}` || queue.communicationId !== reference.id ||
        queue.source !== job.source || queue.templateType !== job.communicationKind ||
        queue.communicationKind !== job.communicationKind || queue.idempotencyKeyHash !== job.idempotencyKeyHash ||
        queue.instituteId !== job.instituteId || queue.targetUserId !== job.targetUserId ||
        queue.recipientEmail !== job.recipientEmail || queue.displayName !== job.displayName || !sameTime(queue.createdAt)) return denyAuthority();
    const invitation = job.communicationKind === "primary_administrator_invitation";
    const action = command.action;
    if (!(invitation ? ["invite_primary", "propose_primary_replacement", "resend_primary_invitation"] :
      ["reset_primary_access"]).includes(action) || command.commandId !== commandId || command.auditEventId !== auditId ||
        command.communicationId !== reference.id || command.idempotencyKeyHash !== job.idempotencyKeyHash ||
        !sameTime(command.completedAt) || !isRecord(command.effect) ||
        !Array.isArray(command.effect.targetUserIds) || command.effect.targetUserIds.length !== 1 ||
        command.effect.targetUserIds[0] !== job.targetUserId) return denyAuthority();
    const receipt = command.receipt;
    if (!isRecord(receipt) || receipt.commandId !== commandId || receipt.auditEventId !== auditId ||
        receipt.instituteId !== job.instituteId || receipt.completedAt !== job.createdAt.toDate().toISOString() ||
        receipt.replayed !== false || !Number.isSafeInteger(receipt.settingsRevision) || Number(receipt.settingsRevision) < 1 ||
        !Number.isSafeInteger(institute.settingsRevision) || institute.settingsRevision < Number(receipt.settingsRevision) ||
        command.receiptHash !== sha256(stable(receipt)) || !isRecord(command.reconciliation) ||
        command.reconciliation.state !== receipt.reconciliationState) return denyAuthority();
    if (receipt.reconciliationState !== "complete") throw new Error("Administrator authority no longer exists.");
    if (audit.action !== action || audit.actorRole !== "vendor" || audit.actorUserId !== accounts.actor.uid ||
        command.actorUserId !== accounts.actor.uid || audit.instituteId !== job.instituteId || audit.eventId !== auditId ||
        audit.auditEventId !== auditId || audit.targetId !== job.targetUserId ||
        audit.settingsRevision !== receipt.settingsRevision || !sameTime(audit.createdAt) || !sameTime(audit.occurredAt) ||
        stable(audit) !== stable(rootAudit)) return denyAuthority();
    const initial = action === "invite_primary" || action === "propose_primary_replacement";
    if (command.fingerprint !== sha256(stable({
      action, actorId: accounts.actor.uid,
      administrator: initial ? {displayName: job.displayName, email: job.recipientEmail} : undefined,
      expectedRevision: Number(receipt.settingsRevision) - 1, instituteId: job.instituteId,
      targetUserId: initial ? undefined : job.targetUserId,
    }))) return denyAuthority();
    try {
      if (currentIdentityClaims(accounts.actor.customClaims ?? {}, accounts.actor.uid).role !== "vendor") return denyAuthority();
    } catch {
      return denyAuthority();
    }
    const staff = isRecord(institute.settingsUsers) ? institute.settingsUsers[job.targetUserId] : null;
    if (!isRecord(staff) || staff.role !== "admin" || staff.email !== job.recipientEmail ||
        staff.displayName !== job.displayName || staff.invitationStatus === "revoked") return denyAuthority();
    const pending = isRecord(institute.pendingPrimaryAdministrator) ? institute.pendingPrimaryAdministrator : null;
    if (invitation) {
      if (!pending || pending.userId !== job.targetUserId || staff.status !== "invitation_pending" ||
          !["initial", "replacement"].includes(String(pending.kind)) || !(pending.proposedAt instanceof Timestamp) ||
          pending.proposedAt.toMillis() > job.createdAt.toMillis() ||
          (initial && !pending.proposedAt.isEqual(job.createdAt)) ||
          (pending.kind === "initial" ? institute.primaryAdminUserId !== null || pending.currentPrimaryUserId !== null :
            typeof institute.primaryAdminUserId !== "string" || pending.currentPrimaryUserId !== institute.primaryAdminUserId) ||
          (action === "invite_primary" && pending.kind !== "initial") ||
          (action === "propose_primary_replacement" && pending.kind !== "replacement")) return denyAuthority();
    } else if (institute.primaryAdminUserId !== job.targetUserId ||
        !["active", "suspended"].includes(String(staff.status))) return denyAuthority();
    const recipient = accounts.recipient; const claims = recipient.customClaims ?? {};
    if (recipient.uid !== job.targetUserId || recipient.email?.toLowerCase() !== job.recipientEmail ||
        recipient.disabled !== (staff.status === "suspended")) return denyAuthority();
    // Pending invitations and suspended resets deliberately have claims cleared
    // by Vendor reconciliation. Neither path grants access or changes claims.
    const cleared = ["role", "userRole", "instituteId", "tenantId", "studentId", "isVendor", "isSuspended", "suspended"]
      .every((key) => claims[key] === undefined);
    if (invitation || staff.status === "suspended") {
      if (!cleared) return denyAuthority();
    } else {
      if (staff.claimsWithheld === true) return denyAuthority();
      if (cleared) throw new Error("Administrator authority no longer exists.");
      try {
        const identity = currentIdentityClaims({...claims, isSuspended: false, suspended: false}, recipient.uid);
        if (identity.role !== "admin" || identity.instituteId !== job.instituteId) return denyAuthority();
      } catch {
        return denyAuthority();
      }
    }
    return optionalString(institute.registeredName) ??
      (isRecord(institute.profile) ? optionalString(institute.profile.instituteName) : undefined) ?? "your institute";
  }

  private async buildMessage(job: CommunicationJob, instituteName: string): Promise<{
    html: string;
    idempotencyKey: string;
    recipientEmail: string;
    subject: string;
    text: string;
  }> {
    const auth = this.dependencies.auth ?? getFirebaseAdminApp().auth();
    const passwordLink = await auth.generatePasswordResetLink(job.recipientEmail);
    const invitation = job.communicationKind === "primary_administrator_invitation";
    const subject = invitation ?
      `Set up your ${instituteName} primary administrator account` :
      `Reset your ${instituteName} primary administrator password`;
    const introduction = invitation ?
      `You have been invited to become the primary administrator for ${instituteName} on Parabolic Platform.` :
      `A password reset was requested for your ${instituteName} primary administrator account.`;
    const verificationLink = invitation ?
      await auth.generateEmailVerificationLink(job.recipientEmail) : null;
    const action = invitation ? "Set your password" : "Reset your password";
    const text = invitation ?
      `${job.displayName},\n\n${introduction}\n\nVerify your email: ${verificationLink}\n\n${action}: ${passwordLink}\n\nSign in after completing both steps. If you did not expect this message, you can ignore it.` :
      `${job.displayName},\n\n${introduction}\n\n${action}: ${passwordLink}\n\nIf you did not expect this message, you can ignore it.`;
    const html = `<p>Hello ${escapeHtml(job.displayName)},</p><p>${escapeHtml(introduction)}</p>` +
      (verificationLink ? `<p><a href="${escapeHtml(verificationLink)}">Verify your email</a></p>` : "") +
      `<p><a href="${escapeHtml(passwordLink)}">${escapeHtml(action)}</a></p>` +
      (invitation ? "<p>Sign in after completing both steps.</p>" : "") +
      "<p>If you did not expect this message, you can ignore it.</p>";
    return {
      html,
      idempotencyKey: job.idempotencyKeyHash,
      recipientEmail: job.recipientEmail,
      subject,
      text,
    };
  }

  private async recordFailure(
    reference: FirebaseFirestore.DocumentReference,
    claimed: {attempt: string; attemptNumber: number; job: CommunicationJob},
    disposition: {code: string; retryable: boolean},
    uncertain: boolean,
  ): Promise<void> {
    const now = this.now();
    const retryCount = claimed.attemptNumber;
    const retryable = disposition.retryable && retryCount < Math.min(claimed.job.maxRetries, MAX_RETRIES);
    const delay = RETRY_DELAYS_MS[Math.min(retryCount - 1, RETRY_DELAYS_MS.length - 1)] ?? RETRY_DELAYS_MS[0];
    await this.dependencies.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists || snapshot.get("status") !== "processing" ||
        snapshot.get("activeAttempt") !== claimed.attempt) return;
      transaction.update(reference, {
        activeAttempt: null,
        dispatchPhase: null,
        deliveryState: uncertain ? "uncertain" : "not_sent",
        lastErrorCode: disposition.code,
        nextAttemptAt: retryable ? Timestamp.fromMillis(now.toMillis() + delay) : null,
        retryCount,
        status: retryable ? "retrying" : "failed",
        updatedAt: now,
      });
    });
  }

  private now(): Timestamp {
    return (this.dependencies.now ?? (() => Timestamp.now()))();
  }
}

export const vendorAdministratorCommunicationService =
  new VendorAdministratorCommunicationService();
