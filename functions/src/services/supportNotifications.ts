/* eslint-disable max-len, require-jsdoc */
import {createHash, randomUUID} from "node:crypto";
import {Timestamp} from "firebase-admin/firestore";
import type {
  SupportAssignedTeam,
  SupportNotificationKind,
  SupportNotificationReceipt,
  SupportTicketStatus,
} from "../../../shared/contracts/adminSupport";
import {getFirebaseAdminApp, getFirestore} from "../utils/firebaseAdmin";
import {
  EmailDeliveryProvider,
  EmailDeliveryProviderError,
  emailDeliveryProvider,
} from "./emailDeliveryProvider";
import {currentIdentityClaims, hasCurrentStaffMembership} from "./currentAccountIdentity";
import {MiddlewareRejectionError} from "../types/middleware";
import {InstituteAuthorityEnforcementError, InstituteAuthorityEnforcementService} from "./instituteAuthorityEnforcement";
import {createLogger} from "./logging";

const EMAIL_QUEUE_COLLECTION = "emailQueue";
const SOURCE = "admin_support";
const MAX_RETRIES = 5;
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
const PROCESSING_LEASE_MS = 5 * 60_000;

type JobStatus = "cancelled" | "failed" | "pending" | "processing" | "retrying" | "sent";

interface CurrentAccount {
  uid: string;
  email?: string;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
}

interface SupportNotificationJob {
  createdAt?: Timestamp;
  assignedTeam: SupportAssignedTeam;
  instituteId: string;
  maxRetries: number;
  nextAttemptAt?: Timestamp;
  notificationKind: SupportNotificationKind;
  recipientEmail: string;
  recipientTargetId: string;
  retryCount: number;
  source: typeof SOURCE;
  status: JobStatus;
  ticketDisplayId: string;
  ticketId: string;
  ticketStatus: SupportTicketStatus;
}

interface Dependencies {
  auth: {getUser(uid: string): Promise<CurrentAccount>};
  firestore: FirebaseFirestore.Firestore;
  now: () => Timestamp;
  provider: EmailDeliveryProvider;
  resolveSupportInbox: () => string;
}

export interface SupportNotificationDocumentInput {
  assignedTeam: SupportAssignedTeam;
  commandHash: string;
  createdAt: Timestamp;
  instituteId: string;
  kind: SupportNotificationKind;
  recipientEmail: string;
  recipientTargetId: string;
  ticketDisplayId: string;
  ticketId: string;
  ticketStatus: SupportTicketStatus;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const requiredString = (value: unknown, field: string, maximum = 500): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum) {
    throw new Error(`Support notification field "${field}" is invalid.`);
  }
  return value.trim();
};

const normalizeEmail = (value: unknown, field: string): string => {
  const email = requiredString(value, field, 320).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    throw new Error(`Support notification field "${field}" is invalid.`);
  }
  return email;
};

const defaultSupportInbox = (): string =>
  normalizeEmail(process.env.SUPPORT_NOTIFICATION_EMAIL, "SUPPORT_NOTIFICATION_EMAIL");

const toJob = (value: unknown): SupportNotificationJob | null => {
  if (!isRecord(value) || value.source !== SOURCE) return null;
  const kind = value.notificationKind;
  const status = value.status;
  const assignedTeam = value.assignedTeam;
  const ticketStatus = value.ticketStatus;
  if (typeof kind !== "string" || ![
    "assignment_changed", "institute_replied", "status_changed", "support_replied", "ticket_created",
  ].includes(kind) || typeof status !== "string" || ![
    "cancelled", "failed", "pending", "processing", "retrying", "sent",
  ].includes(status) || typeof assignedTeam !== "string" || ![
    "institute_operations", "platform_support", "vendor_billing",
  ].includes(assignedTeam) || typeof ticketStatus !== "string" || ![
    "open", "in_progress", "awaiting_institute", "resolved", "closed",
  ].includes(ticketStatus) || (value.nextAttemptAt !== null && !(value.nextAttemptAt instanceof Timestamp))) {
    return null;
  }
  return {
    createdAt: value.createdAt instanceof Timestamp ? value.createdAt : undefined,
    assignedTeam: assignedTeam as SupportAssignedTeam,
    instituteId: requiredString(value.instituteId, "instituteId", 128),
    maxRetries: Number.isInteger(value.maxRetries) && Number(value.maxRetries) > 0 ? Number(value.maxRetries) : MAX_RETRIES,
    nextAttemptAt: value.nextAttemptAt instanceof Timestamp ? value.nextAttemptAt : undefined,
    notificationKind: kind as SupportNotificationKind,
    recipientEmail: normalizeEmail(value.recipientEmail, "recipientEmail"),
    recipientTargetId: requiredString(value.recipientTargetId, "recipientTargetId", 128),
    retryCount: Number.isInteger(value.retryCount) && Number(value.retryCount) >= 0 ? Number(value.retryCount) : 0,
    source: SOURCE,
    status: status as JobStatus,
    ticketDisplayId: requiredString(value.ticketDisplayId, "ticketDisplayId", 64),
    ticketId: requiredString(value.ticketId, "ticketId", 128),
    ticketStatus: ticketStatus as SupportTicketStatus,
  };
};

const definiteProviderRejection = (code: unknown): boolean =>
  typeof code === "string" && (code === "provider_not_configured" ||
    /^provider_http_(400|401|403|404|405|413|415|422|425|429)$/u.test(code));

class SupportNotificationAuthorityError extends Error {}
const denyAuthority = (): never => {
  throw new SupportNotificationAuthorityError("Persisted support notification authority is invalid.");
};
const safeIdentifier = (value: string): boolean => value.length > 0 && value.length <= 128 && value === value.trim() &&
  value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") &&
  ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(",")}]` :
  isRecord(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}` : JSON.stringify(value) ?? "undefined";

const disposition = (error: unknown): {code: string; retryable: boolean} =>
  error instanceof SupportNotificationAuthorityError ? {code: "communication_authority_changed", retryable: false} :
    error instanceof EmailDeliveryProviderError ?
      {code: error.code, retryable: error.retryable} :
      {code: "support_notification_processing_error", retryable: true};

const eventLabel = (kind: SupportNotificationKind): string => {
  if (kind === "ticket_created") return "A support ticket was created";
  if (kind === "institute_replied") return "An institute replied to a support ticket";
  if (kind === "support_replied") return "Support replied to your ticket";
  if (kind === "assignment_changed") return "Support ticket assignment changed";
  return "Support ticket status changed";
};

export class SupportNotificationService {
  private readonly dependencies: Dependencies;
  private readonly logger = createLogger("SupportNotificationService");

  constructor(dependencies: Partial<Dependencies> = {}) {
    this.dependencies = {
      auth: dependencies.auth ?? getFirebaseAdminApp().auth(),
      firestore: dependencies.firestore ?? getFirestore(),
      now: dependencies.now ?? (() => Timestamp.now()),
      provider: dependencies.provider ?? emailDeliveryProvider,
      resolveSupportInbox: dependencies.resolveSupportInbox ?? defaultSupportInbox,
    };
  }

  public supportInbox(): string {
    return normalizeEmail(this.dependencies.resolveSupportInbox(), "SUPPORT_NOTIFICATION_EMAIL");
  }

  public buildDocument(input: SupportNotificationDocumentInput): {
    data: Record<string, unknown>;
    receipt: SupportNotificationReceipt;
    reference: FirebaseFirestore.DocumentReference;
  } {
    const notificationId = `support_notification_${sha256(`${input.commandHash}:${input.kind}:${input.recipientTargetId}`).slice(0, 40)}`;
    return {
      data: {
        activeAttempt: null,
        assignedTeam: input.assignedTeam,
        createdAt: input.createdAt,
        instituteId: input.instituteId,
        lastAttemptAt: null,
        lastErrorCode: null,
        maxRetries: MAX_RETRIES,
        nextAttemptAt: input.createdAt,
        notificationId,
        notificationKind: input.kind,
        providerMessageIdHash: null,
        recipientEmail: normalizeEmail(input.recipientEmail, "recipientEmail"),
        recipientTargetId: requiredString(input.recipientTargetId, "recipientTargetId", 128),
        retryCount: 0,
        sentAt: null,
        source: SOURCE,
        status: "pending",
        templateType: `support_${input.kind}`,
        ticketDisplayId: input.ticketDisplayId,
        ticketId: input.ticketId,
        ticketStatus: input.ticketStatus,
        updatedAt: input.createdAt,
      },
      receipt: {kind: input.kind, notificationId, status: "queued"},
      reference: this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION).doc(notificationId),
    };
  }

  private async source(
    transaction: FirebaseFirestore.Transaction,
    reference: FirebaseFirestore.DocumentReference,
    job: SupportNotificationJob,
  ) {
    if (!safeIdentifier(job.instituteId) || !safeIdentifier(job.ticketId) || !job.createdAt ||
        !/^[A-Z0-9-]{1,64}$/u.test(job.ticketDisplayId)) return denyAuthority();
    const root = this.dependencies.firestore.doc(`institutes/${job.instituteId}`);
    const candidates = await transaction.get(root.collection("supportCommands").where("notification.notificationId", "==", reference.id).limit(2));
    if (candidates.size !== 1) return denyAuthority();
    const commandSnapshot = candidates.docs[0]; const command = commandSnapshot.data();
    const hash = command.idempotencyKeyHash;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash)) return denyAuthority();
    const suffix = hash.slice(0, 40); const auditId = `support_audit_${suffix}`;
    const [queue, institute, ticket, auditSnapshot] = await transaction.getAll(reference, root,
      root.collection("supportTickets").doc(job.ticketId), root.collection("auditLogs").doc(auditId));
    const audit = auditSnapshot.data(); const result = command.ticketResult;
    const sameTime = (value: unknown) => value instanceof Timestamp && !!job.createdAt && value.isEqual(job.createdAt);
    if (!queue.exists || !institute.exists || !ticket.exists || !audit || !isRecord(result) ||
        commandSnapshot.id !== `support_${suffix}` || command.schemaVersion !== 1 || command.status !== "complete" ||
        command.ticketId !== job.ticketId || command.auditEventId !== auditId || !sameTime(command.completedAt) ||
        !isRecord(command.notification) || command.notification.status !== "queued" || command.notification.kind !== job.notificationKind ||
        command.notification.notificationId !== reference.id ||
        reference.id !== `support_notification_${sha256(`${hash}:${job.notificationKind}:${job.recipientTargetId}`).slice(0, 40)}` ||
        queue.get("notificationId") !== reference.id || !sameTime(queue.get("createdAt"))) return denyAuthority();
    for (const [key, value] of Object.entries({assignedTeam: job.assignedTeam, instituteId: job.instituteId,
      notificationKind: job.notificationKind, recipientEmail: job.recipientEmail, recipientTargetId: job.recipientTargetId,
      source: SOURCE, templateType: `support_${job.notificationKind}`, ticketDisplayId: job.ticketDisplayId,
      ticketId: job.ticketId, ticketStatus: job.ticketStatus})) {
      if (queue.get(key) !== value) return denyAuthority();
    }
    if (result.ticketId !== job.ticketId || result.displayId !== job.ticketDisplayId || result.status !== job.ticketStatus ||
        result.assignedTeam !== job.assignedTeam || result.updatedAt !== job.createdAt.toDate().toISOString() ||
        !Number.isSafeInteger(result.revision) || Number(result.revision) < 1 ||
        ticket.get("schemaVersion") !== 1 || ticket.get("instituteId") !== job.instituteId || ticket.get("ticketId") !== job.ticketId ||
        ticket.get("displayId") !== job.ticketDisplayId || ticket.get("assignedTeam") !== job.assignedTeam ||
        !Number.isSafeInteger(ticket.get("revision")) || ticket.get("revision") < Number(result.revision) ||
        audit.schemaVersion !== 1 || audit.eventId !== auditId || audit.instituteId !== job.instituteId || audit.ticketId !== job.ticketId ||
        audit.revision !== result.revision || !sameTime(audit.occurredAt) || audit.idempotencyKeyHash !== hash ||
        typeof command.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(command.fingerprint) ||
        audit.fingerprint !== command.fingerprint || audit.messageId !== command.messageId ||
        typeof audit.actorUserId !== "string" || !safeIdentifier(audit.actorUserId)) return denyAuthority();
    const vendor = audit.actorRole === "vendor";
    const action = command.action;
    const mapping: Record<string, [string, string]> = {
      CREATE_TICKET: ["ticket_created", "SUPPORT_TICKET_CREATED"],
      ADD_INSTITUTE_REPLY: ["institute_replied", "SUPPORT_TICKET_INSTITUTE_REPLY_ADDED"],
      ADD_SUPPORT_REPLY: ["support_replied", "SUPPORT_REPLY_ADDED"],
      ASSIGN_SUPPORT_OPERATOR: ["assignment_changed", "SUPPORT_OPERATOR_ASSIGNED"],
    };
    const expected = typeof action === "string" && /^CHANGE_INSTITUTE_LIFECYCLE:(resolve|close|reopen)$/u.test(action) ?
      ["status_changed", "SUPPORT_TICKET_INSTITUTE_LIFECYCLE_CHANGED"] :
      typeof action === "string" && /^CHANGE_SUPPORT_WORKFLOW:(start_progress|await_institute|resolve|close|reopen)$/u.test(action) ?
        ["status_changed", "SUPPORT_TICKET_WORKFLOW_CHANGED"] : mapping[action];
    if (!expected || expected[0] !== job.notificationKind || expected[1] !== audit.action ||
        vendor !== ["SUPPORT_REPLY_ADDED", "SUPPORT_OPERATOR_ASSIGNED", "SUPPORT_TICKET_WORKFLOW_CHANGED"].includes(audit.action) ||
        (!vendor && !["admin", "director", "teacher"].includes(audit.actorRole))) return denyAuthority();
    if (vendor) {
      const twinId = `support_vendor_audit_${suffix}`;
      const twin = await transaction.get(this.dependencies.firestore.doc(`vendorAuditLogs/${twinId}`));
      if (!twin.exists || stable(twin.data()) !== stable({...audit, eventId: twinId, targetType: "support_ticket"}) ||
          job.recipientTargetId !== `institute:${ticket.get("createdByUserId")}` || result.instituteId !== job.instituteId) return denyAuthority();
    } else {
      if (action === "CREATE_TICKET") {
        if (job.recipientTargetId !== `support_inbox:${job.assignedTeam}` || ticket.get("createdByUserId") !== audit.actorUserId) return denyAuthority();
      } else {
        const assigned = ticket.get("assignedOperatorUserId");
        if (job.recipientTargetId !== (assigned ? `vendor:${assigned}` : `support_inbox:${job.assignedTeam}`)) return denyAuthority();
      }
      if (job.recipientEmail !== this.supportInbox()) return denyAuthority();
    }
    const hasMessage = ["CREATE_TICKET", "ADD_INSTITUTE_REPLY", "ADD_SUPPORT_REPLY"].includes(action);
    if (hasMessage) {
      if (command.messageId !== `support_message_${suffix}`) return denyAuthority();
      const message = await transaction.get(ticket.ref.collection("messages").doc(command.messageId));
      if (!message.exists || message.get("schemaVersion") !== 1 || message.get("messageId") !== command.messageId ||
          message.get("ticketId") !== job.ticketId || message.get("authorUserId") !== audit.actorUserId ||
          message.get("authorType") !== (vendor ? "support" : "institute") || !sameTime(message.get("createdAt"))) return denyAuthority();
    } else if (command.messageId !== null) return denyAuthority();
    return {institute, ticket, actorId: audit.actorUserId as string, actorRole: audit.actorRole as string};
  }

  private async currentAccounts(reference: FirebaseFirestore.DocumentReference, job: SupportNotificationJob) {
    const source = await this.dependencies.firestore.runTransaction((transaction) => this.source(transaction, reference, job));
    let actor: CurrentAccount;
    try {
      actor = await this.dependencies.auth.getUser(source.actorId);
    } catch (error) {
      if ((error as {code?: string}).code === "auth/user-not-found") return denyAuthority();
      throw error;
    }
    if (actor.uid !== source.actorId || actor.disabled !== false) return denyAuthority();
    const prefix = source.actorRole === "vendor" ? "institute:" : "vendor:";
    const recipientId = job.recipientTargetId.startsWith(prefix) ? job.recipientTargetId.slice(prefix.length) : null;
    if (recipientId && !safeIdentifier(recipientId)) return denyAuthority();
    const recipient = recipientId ? await this.dependencies.auth.getUser(recipientId) : null;
    return {actor, recipient};
  }

  private async authorize(
    transaction: FirebaseFirestore.Transaction, reference: FirebaseFirestore.DocumentReference, job: SupportNotificationJob,
    accounts: {actor: CurrentAccount; recipient: CurrentAccount | null},
  ): Promise<void> {
    const source = await this.source(transaction, reference, job);
    const {actor, recipient} = accounts;
    if (actor.uid !== source.actorId || actor.disabled !== false) return denyAuthority();
    const authority = new InstituteAuthorityEnforcementService({firestore: this.dependencies.firestore,
      now: () => this.dependencies.now().toDate()});
    const staffAccount = async (account: CurrentAccount, role?: string) => {
      const users = source.institute.get("settingsUsers"); const staff = isRecord(users) ? users[account.uid] : null;
      try {
        const identity = currentIdentityClaims(account.customClaims ?? {}, account.uid);
        if (account.disabled !== false || identity.instituteId !== job.instituteId ||
            !["admin", "teacher", "director"].includes(identity.role) || (role && identity.role !== role) ||
            !isRecord(staff) || staff.claimsWithheld === true ||
            !hasCurrentStaffMembership(users, account.uid, identity.role) ||
            typeof staff.email !== "string" || staff.email.toLowerCase() !== account.email?.toLowerCase()) return denyAuthority();
        const current = await authority.readCurrentAuthority(transaction, job.instituteId);
        authority.assertTokenAuthority(current, account.customClaims ?? {});
      } catch (error) {
        if (error instanceof MiddlewareRejectionError || error instanceof InstituteAuthorityEnforcementError) return denyAuthority();
        throw error;
      }
    };
    const vendorAccount = (account: CurrentAccount) => {
      try {
        if (account.disabled !== false || currentIdentityClaims(account.customClaims ?? {}, account.uid).role !== "vendor") return denyAuthority();
      } catch {
        return denyAuthority();
      }
    };
    if (source.actorRole === "vendor") {
      vendorAccount(actor);
      const uid = job.recipientTargetId.slice("institute:".length);
      if (!recipient || recipient.uid !== uid || recipient.email?.toLowerCase() !== job.recipientEmail) return denyAuthority();
      await staffAccount(recipient);
    } else {
      await staffAccount(actor, source.actorRole);
      if (job.recipientTargetId.startsWith("vendor:")) {
        if (!recipient || recipient.uid !== job.recipientTargetId.slice("vendor:".length)) return denyAuthority();
        vendorAccount(recipient);
      }
    }
  }

  public async processDueNotifications(limit = 50): Promise<number> {
    const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 50;
    const snapshot = await this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION)
      .where("source", "==", SOURCE)
      .where("nextAttemptAt", "<=", this.dependencies.now())
      .limit(bounded)
      .get();
    let processed = 0;
    for (const document of snapshot.docs) {
      if (await this.processNotification(document.id)) processed += 1;
    }
    return processed;
  }

  public async processNotification(notificationId: string): Promise<boolean> {
    const reference = this.dependencies.firestore.collection(EMAIL_QUEUE_COLLECTION).doc(notificationId);
    const claimed = await this.dependencies.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      const job = snapshot.exists ? toJob(snapshot.data()) : null;
      if (!job || !job.nextAttemptAt || !["pending", "processing", "retrying"].includes(job.status)) return null;
      const now = this.dependencies.now();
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
      const accounts = await this.currentAccounts(reference, claimed.job);
      await this.dependencies.firestore.runTransaction((transaction) => this.authorize(transaction, reference, claimed.job, accounts));
      const label = eventLabel(claimed.job.notificationKind);
      const subject = `${label}: ${claimed.job.ticketDisplayId}`;
      const text = `${label}. Ticket ${claimed.job.ticketDisplayId} is ${claimed.job.ticketStatus}. Sign in to Parabolic Platform to review it.`;
      const html = `<p>${label}.</p><p>Ticket <strong>${claimed.job.ticketDisplayId}</strong> is ${claimed.job.ticketStatus}.</p><p>Sign in to Parabolic Platform to review it.</p>`;
      const freshAccounts = await this.currentAccounts(reference, claimed.job);
      const owns = await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        const lease = snapshot.get("nextAttemptAt");
        if (!snapshot.exists || snapshot.get("activeAttempt") !== claimed.attempt ||
            snapshot.get("status") !== "processing" || snapshot.get("dispatchPhase") !== "preparing" ||
            !(lease instanceof Timestamp) || lease.toMillis() <= this.dependencies.now().toMillis()) return false;
        await this.authorize(transaction, reference, claimed.job, freshAccounts);
        transaction.update(reference, {dispatchPhase: "dispatching", updatedAt: this.dependencies.now()});
        return true;
      });
      if (!owns) return false;
      dispatching = true;
      const delivery = await this.dependencies.provider.send({
        html,
        idempotencyKey: notificationId,
        recipientEmail: claimed.job.recipientEmail,
        subject,
        text,
      });
      const now = this.dependencies.now();
      await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists || snapshot.get("status") !== "processing" || snapshot.get("activeAttempt") !== claimed.attempt) return;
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
      this.logger.info("Support notification accepted by provider.", {kind: claimed.job.notificationKind, notificationId});
    } catch (error) {
      const uncertain = dispatching && !(error instanceof EmailDeliveryProviderError && definiteProviderRejection(error.code));
      const failure = uncertain ? {code: "communication_outcome_unknown", retryable: false} : disposition(error);
      const now = this.dependencies.now();
      const retryCount = claimed.attemptNumber;
      const retryable = failure.retryable && retryCount < Math.min(claimed.job.maxRetries, MAX_RETRIES);
      const delay = RETRY_DELAYS_MS[Math.min(retryCount - 1, RETRY_DELAYS_MS.length - 1)] ?? RETRY_DELAYS_MS[0];
      await this.dependencies.firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists || snapshot.get("status") !== "processing" || snapshot.get("activeAttempt") !== claimed.attempt) return;
        transaction.update(reference, {
          activeAttempt: null,
          dispatchPhase: null,
          deliveryState: uncertain ? "uncertain" : "not_sent",
          lastErrorCode: failure.code,
          nextAttemptAt: retryable ? Timestamp.fromMillis(now.toMillis() + delay) : null,
          retryCount,
          status: retryable ? "retrying" : "failed",
          updatedAt: now,
        });
      });
      this.logger.warn("Support notification attempt failed.", {
        errorCode: failure.code,
        notificationId,
        retryable,
      });
    }
    return true;
  }
}

export const supportNotificationService = new SupportNotificationService();
