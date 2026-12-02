import {seedSupportCommunicationAuthority} from "./supportCommunicationAuthority";
import {seedVendorCommunicationAuthority} from "./vendorCommunicationAuthority";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import test from "node:test";
import {Timestamp} from "firebase-admin/firestore";
import {getFirebaseAdminApp} from "../../utils/firebaseAdmin";
import {EmailDeliveryProvider, EmailDeliveryProviderError} from "../../services/emailDeliveryProvider";
import {
  VendorAdministratorCommunicationService, buildVendorAdministratorCommunicationDocument,
} from "../../services/vendorAdministratorCommunication";
import {SupportNotificationService} from "../../services/supportNotifications";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return {promise, resolve};
};

export const registerLegacyRecoveryTests = (db: FirebaseFirestore.Firestore, family: "vendor" | "support") => {
  const fixture = async () => {
    const nonce = randomUUID().replace(/-/g, ""); const uid = `recovery_${nonce}`;
    const email = `${nonce}@example.test`; const institute = db.doc(`institutes/${uid}`);
    const auth = getFirebaseAdminApp().auth(); let now = Timestamp.fromMillis(Date.parse("2026-11-04T00:00:00Z"));
    let jump = false; let failCommit = false; let authIo = 0;
    const advance = (millis: number) => {
      now = Timestamp.fromMillis(now.toMillis() + millis);
    };
    const wrapped = new Proxy(db, {get(target, key) {
      if (key === "runTransaction") {
        return async (...args: unknown[]) => {
          if (failCommit) {
            failCommit = false; throw new Error("PRIVATE_COMMIT_FAILURE");
          }
          const result: unknown = await Reflect.apply(target.runTransaction, target, args);
          if (jump && result && typeof result === "object" && "finished" in result && result.finished === false) {
            jump = false; advance(300_001);
          }
          return result;
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }});
    await institute.create({primaryAdminUserId: uid, settingsUsers: {
      [uid]: {email, role: "admin", status: "active"},
    }});
    await auth.createUser({uid, email});
    const hash = createHash("sha256").update(nonce).digest("hex");
    const vendor = buildVendorAdministratorCommunicationDocument({
      commandIdHash: hash, completedAt: now, displayName: "Recovery Administrator", instituteId: uid,
      kind: "primary_administrator_password_reset", recipientEmail: email, targetUserId: uid,
    });
    const support = new SupportNotificationService({firestore: wrapped}).buildDocument({
      commandHash: hash, createdAt: now, instituteId: uid, assignedTeam: "platform_support",
      kind: "support_replied", recipientEmail: email, recipientTargetId: `institute:${uid}`,
      ticketDisplayId: "SUP-RECOVERY", ticketId: `ticket_${nonce}`, ticketStatus: "open",
    });
    const authority = family === "vendor" ? await seedVendorCommunicationAuthority(db, vendor.data) : undefined;
    const supportAuthority = family === "support" ?
      await seedSupportCommunicationAuthority(db, support.data, hash) : undefined;
    const id = family === "vendor" ? vendor.communicationId : support.receipt.notificationId as string;
    const reference = db.doc(`emailQueue/${id}`);
    await reference.create(family === "vendor" ? vendor.data : support.data);
    return {
      id, reference, advance, now: () => now, authIo: () => authIo,
      expireAfterClaim: () => {
        jump = true;
      }, failNextCommit: () => {
        failCommit = true;
      },
      make: (provider: EmailDeliveryProvider) => {
        if (family === "support") {
          const worker = new SupportNotificationService({firestore: wrapped, provider, now: () => now,
            auth: {getUser: (target) => {
              authIo += 1; return auth.getUser(target);
            }}});
          return {run: () => worker.processNotification(id), receipt: async () => support.receipt};
        }
        const worker = new VendorAdministratorCommunicationService({firestore: wrapped, provider, now: () => now,
          auth: {
            getUser: (target) => {
              authIo += 1; return auth.getUser(target);
            },
            generatePasswordResetLink: (target) => {
              authIo += 1; return auth.generatePasswordResetLink(target);
            },
            generateEmailVerificationLink: (target) => {
              authIo += 1; return auth.generateEmailVerificationLink(target);
            },
          },
        });
        return {run: () => worker.processCommunication(id), receipt: () => worker.loadReceipt(id)};
      },
      cleanup: async () => {
        await reference.delete(); await authority?.cleanup(); await supportAuthority?.cleanup();
        await institute.delete();
        if (family === "vendor") await auth.deleteUser(uid);
      },
    };
  };

  test(`${family} recovery: uncertain send or failed local confirmation never automatically resends`, async () => {
    for (const mode of ["network", "500", "unknown", "commit"]) {
      const f = await fixture(); let sends = 0;
      try {
        const worker = f.make({send: async () => {
          sends += 1;
          if (mode === "commit") {
            f.failNextCommit(); return {providerMessageId: "PRIVATE_COMMIT_ACCEPTANCE"};
          }
          if (mode === "unknown") throw new Error("PRIVATE_RECOVERY_BODY");
          throw new EmailDeliveryProviderError(
            mode === "network" ? "provider_network_error" : "provider_http_500", true, "PRIVATE_RECOVERY_BODY",
          );
        }});
        assert.equal(await worker.run(), true);
        const row = (await f.reference.get()).data() ?? {};
        assert.equal(row.status, "failed"); assert.equal(row.deliveryState, "uncertain");
        assert.equal(row.lastErrorCode, "communication_outcome_unknown");
        assert.equal(row.attemptCount, 1); assert.equal(row.activeAttempt, null);
        assert.equal(row.dispatchPhase, null); assert.equal(row.nextAttemptAt, null);
        assert.equal(row.providerMessageIdHash, null);
        assert.equal(await worker.run(), false); assert.equal(sends, 1);
        if (family === "vendor") assert.equal((await worker.receipt()).status, "failed");
        else assert.equal((await worker.receipt()).status, "queued");
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE_|oobCode=/);
      } finally {
        await f.cleanup();
      }
    }
  });

  test(`${family} recovery: expired dispatch fences a late provider acceptance`, async () => {
    const f = await fixture(); const entered = deferred<void>(); const release = deferred<void>();
    let sends = 0; let first: Promise<boolean> | undefined;
    try {
      const worker = f.make({send: async () => {
        sends += 1; entered.resolve(); await release.promise;
        return {providerMessageId: "PRIVATE_LATE_ACCEPTANCE"};
      }});
      first = worker.run(); await entered.promise;
      const claimed = await f.reference.get();
      assert.match(claimed.get("activeAttempt"), /^[0-9a-f-]{36}$/u);
      assert.equal(claimed.get("dispatchPhase"), "dispatching");
      assert.equal(await worker.run(), false);
      f.advance(300_001); assert.equal(await worker.run(), true);
      release.resolve(); await first;
      const stopped = await f.reference.get();
      assert.equal(stopped.get("status"), "failed"); assert.equal(stopped.get("deliveryState"), "uncertain");
      assert.equal(stopped.get("attemptCount"), 1); assert.equal(stopped.get("providerMessageIdHash"), null);
      assert.equal(stopped.get("activeAttempt"), null); assert.equal(stopped.get("dispatchPhase"), null);
      assert.equal(await worker.run(), false); assert.equal(sends, 1);
    } finally {
      release.resolve(); await first; await f.cleanup();
    }
  });

  test(`${family} recovery: legacy ambiguity and invalid or exhausted state stop before external I/O`, async () => {
    const cases = [
      {patch: {status: "processing", activeAttempt: 1}, code: "communication_outcome_unknown"},
      {patch: {status: "processing", activeAttempt: randomUUID(), dispatchPhase: "dispatching"},
        code: "communication_outcome_unknown"},
      {patch: {status: "retrying", lastErrorCode: "provider_network_error"}, code: "communication_outcome_unknown"},
      {patch: {attemptCount: 5, maxRetries: 999}, code: "communication_attempts_exhausted"},
      {patch: {status: "processing", attemptCount: 5, activeAttempt: randomUUID(), dispatchPhase: "preparing"},
        code: "communication_attempts_exhausted"},
      {patch: {attemptCount: -1}, code: "invalid_communication_authority"},
      {patch: {attemptCount: 0, retryCount: 1}, code: "invalid_communication_authority"},
      {patch: {attemptCount: "1"}, code: "invalid_communication_authority"},
      {patch: {maxRetries: 0}, code: "invalid_communication_authority"},
    ];
    for (const {patch, code} of cases) {
      const f = await fixture(); let sends = 0;
      try {
        await f.reference.update(patch);
        const worker = f.make({send: async () => {
          sends += 1; return {};
        }});
        assert.equal(await worker.run(), true);
        const row = await f.reference.get();
        assert.equal(row.get("status"), "failed"); assert.equal(row.get("lastErrorCode"), code);
        assert.equal(row.get("nextAttemptAt"), null); assert.equal(row.get("activeAttempt"), null);
        assert.equal(await worker.run(), false); assert.equal(sends, 0); assert.equal(f.authIo(), 0);
      } finally {
        await f.cleanup();
      }
    }
  });

  test(`${family} recovery: safe rejection and valid preparation reclaim preserve bounded attempts`, async () => {
    for (const mode of ["429", "legacy429", "preparing", "expiredLease"]) {
      const f = await fixture(); let sends = 0; const priorOwner = randomUUID();
      try {
        if (mode === "legacy429") {
          await f.reference.update({
            status: "retrying", retryCount: 1, lastErrorCode: "provider_http_429",
          });
        }
        if (mode === "preparing") {
          await f.reference.update({
            status: "processing", activeAttempt: priorOwner, attemptCount: 4, dispatchPhase: "preparing",
          });
        }
        if (mode === "expiredLease") f.expireAfterClaim();
        const worker = f.make({send: async () => {
          sends += 1; const dispatch = await f.reference.get();
          assert.equal(dispatch.get("dispatchPhase"), "dispatching");
          assert.notEqual(dispatch.get("activeAttempt"), priorOwner);
          if (mode === "429" && sends === 1) {
            throw new EmailDeliveryProviderError("provider_http_429", true, "safe rejection");
          }
          return {providerMessageId: "PRIVATE_SUCCESS_REFERENCE"};
        }});
        const first = await worker.run();
        if (mode === "429") {
          assert.equal(first, true); const row = await f.reference.get();
          assert.equal(row.get("status"), "retrying"); assert.equal(row.get("deliveryState"), "not_sent");
          assert.equal(row.get("attemptCount"), 1);
          assert.equal(row.get("nextAttemptAt").toMillis(), f.now().toMillis() + 60_000);
          assert.equal(await worker.run(), false); f.advance(60_000); assert.equal(await worker.run(), true);
        } else if (mode === "expiredLease") {
          assert.equal(first, false); assert.equal(sends, 0);
          assert.equal((await f.reference.get()).get("dispatchPhase"), "preparing");
          assert.equal(await worker.run(), true);
        } else assert.equal(first, true);
        const row = await f.reference.get();
        assert.equal(row.get("status"), "sent"); assert.equal(row.get("deliveryState"), "accepted");
        assert.equal(row.get("attemptCount"), mode === "preparing" ? 5 : 2);
        assert.equal(row.get("activeAttempt"), null); assert.equal(row.get("dispatchPhase"), null);
        assert.equal(row.get("nextAttemptAt"), null); assert.equal((await worker.receipt()).status, "queued");
        assert.equal(sends, mode === "429" ? 2 : 1); assert.equal(await worker.run(), false);
        assert.doesNotMatch(JSON.stringify(row.data()), /PRIVATE_SUCCESS_REFERENCE|oobCode=/);
      } finally {
        await f.cleanup();
      }
    }
  });
};
