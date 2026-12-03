import cron from "node-cron";
import { runAnnualRenewal, syncNotPaidCurrentYearFlags } from "./renewals.js";

// Note: this co-op does not send any email automatically. The June 1 cron below
// still charges cards on file, but never emails members — staff send any
// receipts, reminders, or notices manually from the admin UI.
// The same daily tick keeps "not paid current year" aligned. April 1 is when
// that flag turns on for the June 1 renewal two months later.

async function runDailyBilling() {
  const today = new Date();
  try {
    const flags = await syncNotPaidCurrentYearFlags(today);
    if (flags.marked || flags.cleared) {
      console.info(
        `Not paid current year ${flags.year}: marked ${flags.marked}, cleared ${flags.cleared} (${flags.scanned} scanned)`
      );
    }
  } catch (err) {
    console.error("Not paid current year sync failed", err);
  }
  if (today.getUTCMonth() !== 5 || today.getUTCDate() !== 1) return;
  const report = await runAnnualRenewal({ date: today });
  console.info(`June 1 renewal: ${report.total} members`, report.counts);
}

export function startScheduledJobs() {
  cron.schedule("5 12 * * *", () => {
    void runDailyBilling();
  });
  console.info("Cron scheduled: daily 12:05 UTC — dues flag sync, and June 1 annual billing (no automatic emails)");
}
