const {
  processMembershipFollowUps,
} = require("./membership-followup.service");

/** Hourly sweep — cheap query; batch-capped inside the service. */
const TICK_MS = 60 * 60 * 1000;
/** Delay first run so boot / DB settle before any mail. */
const START_DELAY_MS = 90 * 1000;

let running = false;
let timer = null;
let startTimer = null;

async function tick() {
  if (running) return;
  running = true;
  try {
    const result = await processMembershipFollowUps();
    if (result.sent > 0 || result.errors > 0) {
      process.stdout.write(
        `[membership-followup] scanned=${result.scanned} sent=${result.sent} skipped=${result.skipped} errors=${result.errors}\n`
      );
    }
  } catch (err) {
    process.stderr.write(`[membership-followup] tick failed: ${err.message}\n`);
  } finally {
    running = false;
  }
}

/**
 * Background job for unpaid membership nudges.
 * Safe no-op when NODE_ENV=test or MEMBERSHIP_FOLLOWUP_ENABLED=false.
 */
function startMembershipFollowUpJob(env) {
  if (env?.NODE_ENV === "test") return;
  if (process.env.MEMBERSHIP_FOLLOWUP_ENABLED === "false") return;
  if (timer || startTimer) return;

  startTimer = setTimeout(() => {
    startTimer = null;
    void tick();
    timer = setInterval(() => {
      void tick();
    }, TICK_MS);
    if (typeof timer.unref === "function") timer.unref();
  }, START_DELAY_MS);

  if (typeof startTimer.unref === "function") startTimer.unref();
  process.stdout.write(
    "[membership-followup] job scheduled (1d then every 5d, cap 5)\n"
  );
}

function stopMembershipFollowUpJob() {
  if (startTimer) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  startMembershipFollowUpJob,
  stopMembershipFollowUpJob,
  tick,
};
