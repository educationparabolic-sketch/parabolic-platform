import {guardBackgroundDiagnostics} from "../services/diagnosticDisclosure";
import {createLogger} from "../services/logging";
import * as functions from "firebase-functions";
import {
  adminSettingsCommunicationService,
} from "../services/adminSettingsCommunication";
import {supportNotificationService} from "../services/supportNotifications";
import {consumerCommunicationService} from "../services/consumerCommunications";
import {
  vendorAdministratorCommunicationService,
} from "../services/vendorAdministratorCommunication";

type EmailQueueWorkers = {
  adminSettings: Pick<typeof adminSettingsCommunicationService, "processDueCommunications">;
  support: Pick<typeof supportNotificationService, "processDueNotifications">;
  vendorAdministrator: Pick<typeof vendorAdministratorCommunicationService, "processDueCommunications">;
  consumer: Pick<typeof consumerCommunicationService, "processDueCommunications">;
};

export const runEmailQueueSchedule = async (workers: EmailQueueWorkers): Promise<void> => {
  const [
    adminSettingsProcessed, supportProcessed, vendorAdministratorProcessed, consumerProcessed,
  ] = await Promise.all([
    workers.adminSettings.processDueCommunications(50),
    workers.support.processDueNotifications(50),
    workers.vendorAdministrator.processDueCommunications(50),
    workers.consumer.processDueCommunications(50),
  ]);
  createLogger("emailQueueTrigger").info("Processed due asynchronous email communications.", {
    adminSettingsProcessed,
    supportProcessed,
    vendorAdministratorProcessed,
    consumerProcessed,
  });
};

export const handleEmailQueueSchedule = (): Promise<void> => runEmailQueueSchedule({
  adminSettings: adminSettingsCommunicationService,
  support: supportNotificationService,
  vendorAdministrator: vendorAdministratorCommunicationService,
  consumer: consumerCommunicationService,
});

export const processEmailQueue = functions.runWith({secrets: ["EMAIL_PROVIDER_KEY"]}).pubsub
  .schedule("every 1 minutes")
  .timeZone("UTC")
  .onRun(guardBackgroundDiagnostics(handleEmailQueueSchedule));
