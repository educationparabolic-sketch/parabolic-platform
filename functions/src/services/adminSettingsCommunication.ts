/* eslint-disable max-len */
import {createHash, randomUUID} from "node:crypto";
import {Timestamp} from "firebase-admin/firestore";
import type {
  AdminSettingsCommunicationKind,
  AdminSettingsCommunicationReceipt,
} from "../../../shared/contracts/adminSettings";
import {getFirebaseAdminApp, getFirestore} from "../utils/firebaseAdmin";
import {
  EmailDeliveryProvider,
  EmailDeliveryProviderError,
  emailDeliveryProvider,
} from "./emailDeliveryProvider";
import {createLogger} from "./logging";
import {currentIdentityClaims, hasCurrentStaffMembership} from "./currentAccountIdentity";
import {InstituteAuthorityEnforcementError, InstituteAuthorityEnforcementService} from "./instituteAuthorityEnforcement";

const EMAIL_QUEUE_COLLECTION = "emailQueue";
const ADMIN_SETTINGS_SOURCE = "admin_settings";
const MAX_RETRIES = 5;
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
const PROCESSING_LEASE_MS = 5 * 60_000;

type CommunicationJobStatus =
  | "pending"
  | "processing"
  | "retrying"
  | "sent"
  | "failed"
  | "cancelled";

interface CurrentStaffAccount {
  uid: string;
  email?: string;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
}

interface CommunicationJob {
  createdAt?: Timestamp;
  communicationKind: AdminSettingsCommunicationKind;
  displayName: string;
  idempotencyKeyHash: string;
  instituteId: string;
  maxRetries: number;
  nextAttemptAt?: Timestamp;
  recipientEmail: string;
  retryCount: number;
  source: typeof ADMIN_SETTINGS_SOURCE;
  status: CommunicationJobStatus;
  targetUserId: string;
}

interface AdminSettingsCommunicationDependencies {
  auth?: {
    generatePasswordResetLink(email: string): Promise<string>;
    getUser(uid: string): Promise<CurrentStaffAccount>;
  };
  firestore: FirebaseFirestore.Firestore;
  now?: () => Timestamp;
  provider?: EmailDeliveryProvider;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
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
  if (!isPlainObject(value) || value.source !== ADMIN_SETTINGS_SOURCE) return null;
  const kind = optionalString(value.communicationKind);
  const status = optionalString(value.status);
  if ((kind !== "staff_invitation" && kind !== "staff_password_reset") ||
    !status || !["pending", "processing", "retrying", "sent", "failed", "cancelled"].includes(status) ||
    (value.nextAttemptAt !== null && !(value.nextAttemptAt instanceof Timestamp))) return null;
  const retryCount = typeof value.retryCount === "number" && Number.isInteger(value.retryCount) && value.retryCount >= 0 ? value.retryCount : 0;
  const maxRetries = typeof value.maxRetries === "number" && Number.isInteger(value.maxRetries) && value.maxRetries > 0 ? value.maxRetries : MAX_RETRIES;
  return {
    communicationKind: kind,
    createdAt: value.createdAt instanceof Timestamp ? value.createdAt : undefined,
    displayName: requiredString(value.displayName, "displayName"),
    idempotencyKeyHash: requiredString(value.idempotencyKeyHash, "idempotencyKeyHash"),
    instituteId: requiredString(value.instituteId, "instituteId"),
    maxRetries,
    nextAttemptAt: value.nextAttemptAt instanceof Timestamp ? value.nextAttemptAt : undefined,
    recipientEmail: requiredString(value.recipientEmail, "recipientEmail").toLowerCase(),
    retryCount,
    source: ADMIN_SETTINGS_SOURCE,
    status: status as CommunicationJobStatus,
    targetUserId: requiredString(value.targetUserId, "targetUserId"),
  };
};

const toReceiptStatus = (
  status: CommunicationJobStatus,
): AdminSettingsCommunicationReceipt["status"] => {
  // Sending to the provider does not confirm recipient delivery.
  if (status === "sent") return "queued";
  if (status === "failed" || status === "cancelled") return "failed";
  return "queued";
};

const denyAuthority = (): never => {
  throw new AdminSettingsCommunicationAuthorityError("communication_authority_changed", "Staff authority no longer exists.");
};
const safeIdentifier = (value: string): boolean => value.length > 0 && value.length <= 256 && value === value.trim() &&
  value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") &&
  ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(",")}]` :
  isPlainObject(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}` : JSON.stringify(value);

const definiteProviderRejection = (code: unknown): boolean =>
  typeof code === "string" && (code === "provider_not_configured" ||
    /^provider_http_(400|401|403|404|405|413|415|422|425|429)$/u.test(code));

const errorDisposition = (error: unknown): {code: string; retryable: boolean} => {
  if (error instanceof EmailDeliveryProviderError) {
    return {code: error.code, retryable: error.retryable};
  }
  if (error instanceof AdminSettingsCommunicationAuthorityError) {
    return {code: error.code, retryable: false};
  }
  return {code: "communication_processing_error", retryable: true};
};

export class AdminSettingsCommunicationAuthorityError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "AdminSettingsCommunicationAuthorityError";
  }
}

export const buildAdminSettingsCommunicationDocument = (input: {
  commandIdHash: string;
  completedAt: Timestamp;
  displayName: string;
  instituteId: string;
  kind: AdminSettingsCommunicationKind;
  recipientEmail: string;
  targetUserId: string;
}): {communicationId: string; data: Record<string, unknown>} => {
  const communicationId = `settings_communication_${input.commandIdHash.slice(0, 40)}`;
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
      source: ADMIN_SETTINGS_SOURCE,
      status: "pending",
      targetUserId: input.targetUserId,
      templateType: input.kind,
      updatedAt: input.completedAt,
    },
  };
};

/** Processes queued Admin settings communication without persisting action links. */
export class AdminSettingsCommunicationService {
  private readonly logger = createLogger("AdminSettingsCommunicationService");

  constructor(private readonly dependencies: AdminSettingsCommunicationDependencies = {
    firestore: getFirestore(),
  }) {}

  public async loadReceipt(communicationId: string): Promise<AdminSettingsCommunicationReceipt> {
    const snapshot = await this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION).doc(communicationId).get();
    if (!snapshot.exists) throw new Error("Settings communication authority is missing.");
    const job = toJob(snapshot.data());
    if (!job) throw new Error("Settings communication authority is invalid.");
    return {
      communicationId,
      kind: job.communicationKind,
      status: toReceiptStatus(job.status),
    };
  }

  public async processDueCommunications(limit = 50): Promise<number> {
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 50;
    const now = this.now();
    const snapshot = await this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION)
      .where("source", "==", ADMIN_SETTINGS_SOURCE)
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
      const content = await this.dependencies.firestore.runTransaction((transaction) =>
        this.authorize(transaction, reference, claimed.job, accounts));
      const message = await this.buildMessage(claimed.job, content);
      const freshAccounts = await this.currentAccounts(claimed.job);
      const owns = await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        const lease = snapshot.get("nextAttemptAt");
        if (!snapshot.exists || snapshot.get("activeAttempt") !== claimed.attempt ||
            snapshot.get("status") !== "processing" || snapshot.get("dispatchPhase") !== "preparing" ||
            !(lease instanceof Timestamp) || lease.toMillis() <= this.now().toMillis()) return false;
        const current = await this.authorize(transaction, reference, claimed.job, freshAccounts);
        if (current !== content) return denyAuthority();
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
      this.logger.info("Admin settings communication accepted by provider.", {
        communicationId,
        instituteId: claimed.job.instituteId,
        kind: claimed.job.communicationKind,
      });
      return true;
    } catch (error) {
      const uncertain = dispatching && !(error instanceof EmailDeliveryProviderError && definiteProviderRejection(error.code));
      const disposition = uncertain ? {code: "communication_outcome_unknown", retryable: false} : errorDisposition(error);
      await this.recordFailure(reference, claimed, disposition, uncertain);
      this.logger.warn("Admin settings communication attempt failed.", {
        communicationId,
        errorCode: disposition.code,
        instituteId: claimed.job.instituteId,
        kind: claimed.job.communicationKind,
        retryable: disposition.retryable,
      });
      return true;
    }
  }

  private async currentAccounts(job: CommunicationJob): Promise<{actor: CurrentStaffAccount; target: CurrentStaffAccount}> {
    if (!safeIdentifier(job.instituteId) || !safeIdentifier(job.targetUserId) ||
        !/^[a-f0-9]{64}$/u.test(job.idempotencyKeyHash)) return denyAuthority();
    const audit = await this.dependencies.firestore.doc(`institutes/${job.instituteId}/settingsAudit/settings_audit_${job.idempotencyKeyHash.slice(0, 40)}`).get();
    const actorId = audit.get("actorUserId");
    if (!audit.exists || typeof actorId !== "string" || !safeIdentifier(actorId)) return denyAuthority();
    const auth = this.dependencies.auth ?? getFirebaseAdminApp().auth();
    let actor: CurrentStaffAccount;
    try {
      actor = await auth.getUser(actorId);
    } catch (error) {
      if ((error as {code?: unknown}).code === "auth/user-not-found") return denyAuthority();
      throw error;
    }
    if (actor.uid !== actorId || actor.disabled !== false) return denyAuthority();
    const target = await auth.getUser(job.targetUserId);
    return {actor, target};
  }

  private async authorize(
    transaction: FirebaseFirestore.Transaction,
    reference: FirebaseFirestore.DocumentReference,
    job: CommunicationJob,
    accounts: {actor: CurrentStaffAccount; target: CurrentStaffAccount},
  ): Promise<string> {
    const hash = job.idempotencyKeyHash; const suffix = hash.slice(0, 40);
    const root = this.dependencies.firestore.doc(`institutes/${job.instituteId}`);
    const [queue, institute, command, audit] = await transaction.getAll(reference, root,
      root.collection("settingsCommands").doc(`settings_${suffix}`),
      root.collection("settingsAudit").doc(`settings_audit_${suffix}`));
    if (reference.id !== `settings_communication_${suffix}` || !queue.exists || !institute.exists ||
        !command.exists || !audit.exists || !(job.createdAt instanceof Timestamp) ||
        !(queue.get("createdAt") instanceof Timestamp) || !queue.get("createdAt").isEqual(job.createdAt) ||
        !(command.get("completedAt") instanceof Timestamp) || !command.get("completedAt").isEqual(job.createdAt) ||
        !(audit.get("occurredAt") instanceof Timestamp) || !audit.get("occurredAt").isEqual(job.createdAt)) return denyAuthority();
    const same = {communicationKind: job.communicationKind, displayName: job.displayName,
      idempotencyKeyHash: hash, instituteId: job.instituteId, recipientEmail: job.recipientEmail,
      source: ADMIN_SETTINGS_SOURCE, targetUserId: job.targetUserId, templateType: job.communicationKind};
    if (Object.entries(same).some(([key, value]) => queue.get(key) !== value)) return denyAuthority();
    const invitation = job.communicationKind === "staff_invitation";
    const action = invitation ? "UPSERT_USER_ACCESS" : "RESET_USER_PASSWORD";
    const users = institute.get("settingsUsers");
    const staff = isPlainObject(users) ? users[job.targetUserId] : null;
    const actorStaff = isPlainObject(users) ? users[accounts.actor.uid] : null;
    if (!isPlainObject(staff) || !isPlainObject(actorStaff) ||
        !["admin", "teacher", "director"].includes(String(staff.role)) ||
        !["active", "suspended", "invitation_pending"].includes(String(staff.status)) ||
        (invitation && staff.status !== "invitation_pending") || staff.claimsWithheld === true || actorStaff.claimsWithheld === true ||
        typeof staff.email !== "string" || staff.email.toLowerCase() !== job.recipientEmail ||
        staff.displayName !== job.displayName || !hasCurrentStaffMembership(users, accounts.actor.uid, "admin") ||
        typeof actorStaff.email !== "string" || actorStaff.email.toLowerCase() !== accounts.actor.email?.toLowerCase() ||
        audit.get("actorRole") !== "admin" || audit.get("actorUserId") !== accounts.actor.uid ||
        audit.get("area") !== "staff_access" || audit.get("actionType") !== action ||
        audit.get("targetId") !== job.targetUserId || audit.get("eventId") !== `settings_audit_${suffix}` ||
        command.get("actionType") !== action || command.get("commandIdHash") !== hash ||
        command.get("communication.communicationId") !== reference.id ||
        command.get("communication.kind") !== job.communicationKind ||
        command.get("receipt.auditEventId") !== audit.id || command.get("receipt.targetUserId") !== job.targetUserId ||
        command.get("receipt.completedAt") !== job.createdAt.toDate().toISOString() ||
        !Number.isSafeInteger(audit.get("revision")) || audit.get("revision") < 1 ||
        command.get("receipt.revision") !== audit.get("revision") ||
        !Number.isSafeInteger(institute.get("settingsRevision")) ||
        institute.get("settingsRevision") < audit.get("revision")) return denyAuthority();
    const intent = invitation ? {kind: "invitation", invitation: {
      displayName: job.displayName, email: job.recipientEmail, role: staff.role,
    }} : {kind: "password_reset", targetUserId: job.targetUserId};
    if (command.get("fingerprint") !== sha256(stable({actionType: action, intent}))) return denyAuthority();
    let actorIdentity; let targetIdentity;
    const target = accounts.target; const claims = target.customClaims ?? {};
    // A producer may be completing the recipient's Auth reconciliation. Retry without sending.
    if (claims.role === undefined) throw new Error("Staff authority no longer exists.");
    const suspendedReset = !invitation && staff.status === "suspended";
    if (target.uid !== job.targetUserId || target.email?.toLowerCase() !== job.recipientEmail ||
        target.disabled !== suspendedReset || (suspendedReset && claims.isSuspended !== true)) return denyAuthority();
    try {
      actorIdentity = currentIdentityClaims(accounts.actor.customClaims ?? {}, accounts.actor.uid);
      targetIdentity = currentIdentityClaims(suspendedReset ? {...claims, isSuspended: false, suspended: false} : claims, target.uid);
    } catch {
      return denyAuthority();
    }
    if (actorIdentity.role !== "admin" || actorIdentity.instituteId !== job.instituteId ||
        targetIdentity.role !== staff.role || targetIdentity.instituteId !== job.instituteId) return denyAuthority();
    const authority = new InstituteAuthorityEnforcementService({firestore: this.dependencies.firestore, now: () => this.now().toDate()});
    try {
      const current = await authority.readCurrentAuthority(transaction, job.instituteId);
      authority.assertTokenAuthority(current, accounts.actor.customClaims ?? {});
    } catch (error) {
      if (error instanceof InstituteAuthorityEnforcementError) return denyAuthority();
      throw error;
    }
    const profile = institute.get("profile");
    return isPlainObject(profile) ? optionalString(profile.instituteName) ?? "your institute" : "your institute";
  }

  private async buildMessage(job: CommunicationJob, instituteName: string): Promise<{
    html: string;
    idempotencyKey: string;
    recipientEmail: string;
    subject: string;
    text: string;
  }> {
    const auth = this.dependencies.auth ?? getFirebaseAdminApp().auth();
    const actionLink = await auth.generatePasswordResetLink(job.recipientEmail);
    const isInvitation = job.communicationKind === "staff_invitation";
    const subject = isInvitation ?
      `Set up your ${instituteName} staff account` :
      `Reset your ${instituteName} staff password`;
    const introduction = isInvitation ?
      `You have been invited to join ${instituteName} on Parabolic Platform.` :
      `A password reset was requested for your ${instituteName} staff account.`;
    const action = isInvitation ? "Set your password" : "Reset your password";
    const text = `${job.displayName},\n\n${introduction}\n\n${action}: ${actionLink}\n\nIf you did not expect this message, you can ignore it.`;
    const html = `<p>Hello ${escapeHtml(job.displayName)},</p><p>${escapeHtml(introduction)}</p>` +
      `<p><a href="${escapeHtml(actionLink)}">${escapeHtml(action)}</a></p>` +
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

export const adminSettingsCommunicationService = new AdminSettingsCommunicationService();
