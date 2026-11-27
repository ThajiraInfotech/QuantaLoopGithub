/**
 * Force one membership follow-up (in-app + email + push) for UI testing.
 * Bypasses the 1-day / 5-day schedule; does not change drip counters unless --count.
 *
 * Usage:
 *   node src/scripts/send-test-membership-followup.js --email=you@example.com
 *   node src/scripts/send-test-membership-followup.js --list
 */
require("dotenv").config();

const { loadEnv } = require("../config/env");
const { connectDatabase } = require("../config/database");
const { User } = require("../modules/users/user.model");
const {
  userHasPaidMembership,
  paidParticipantIds,
} = require("../modules/subscriptions/paid-participants");
const {
  configureNotificationEmails,
  createNotification,
} = require("../modules/notifications/notification.service");
const {
  configureWebPush,
} = require("../modules/notifications/push-notification.service");
const { membershipFollowUp } = require("../utils/notificationCopy");
const {
  sendNotificationEmail,
  isEmailConfigured,
} = require("../services/email/email.service");
const {
  buildNotificationActionUrl,
} = require("../utils/notificationEmailLinks");
const {
  toPublicNotification,
} = require("../modules/notifications/notification.model");

function parseArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : "";
}

async function listUnpaid(limit = 15) {
  const paidIds = await paidParticipantIds();
  const paidSet = new Set(paidIds.map((id) => String(id)));
  const users = await User.find({
    role: { $in: ["material_provider", "verified_buyer"] },
    accountStatus: "active",
  })
    .select("email name companyName role createdAt membershipFollowUpCount")
    .sort({ createdAt: -1 })
    .limit(80)
    .lean();

  const unpaid = users.filter((u) => !paidSet.has(String(u._id))).slice(0, limit);
  console.log(`Never-paid users (latest ${unpaid.length}):`);
  for (const u of unpaid) {
    console.log(
      `  ${u.email}  |  ${u.role}  |  count=${u.membershipFollowUpCount ?? 0}  |  ${u.companyName}`
    );
  }
  if (!unpaid.length) {
    console.log("  (none found — register without paying, then re-run)");
  }
}

async function main() {
  const env = loadEnv();
  await connectDatabase(env.MONGO_URI);
  configureNotificationEmails(env);
  configureWebPush(env);

  if (process.argv.includes("--list")) {
    await listUnpaid();
    process.exit(0);
  }

  const email = (parseArg("email") || "").toLowerCase();
  if (!email) {
    console.log("Pass --email=you@example.com (account you will open in the UI)");
    console.log("Or --list to see never-paid accounts\n");
    await listUnpaid();
    process.exit(1);
  }

  const user = await User.findOne({ email }).lean();
  if (!user) {
    throw new Error(`No user found for ${email}`);
  }
  if (user.role === "admin") {
    throw new Error("Pick a provider/buyer account, not admin");
  }
  if (await userHasPaidMembership(user._id)) {
    throw new Error(`${email} already has paid membership — use a never-paid account`);
  }

  const copy = membershipFollowUp();
  const doc = await createNotification({
    recipient: user._id,
    type: "membership_follow_up",
    title: copy.title,
    message: copy.message,
  });

  // createNotification emails in the background — await a second send so
  // short-lived CLI scripts don't exit before SMTP finishes.
  if (isEmailConfigured(env)) {
    const notification = toPublicNotification(doc);
    const actionUrl = buildNotificationActionUrl(env, notification);
    await sendNotificationEmail(env, {
      to: email,
      recipientName: user.companyName || user.name,
      title: copy.title,
      message: copy.message,
      actionUrl,
    });
    console.log("Email delivered to SMTP for", email);
  } else {
    console.log("SMTP not configured — in-app/push only");
  }

  if (process.argv.includes("--count")) {
    await User.updateOne(
      { _id: user._id },
      {
        $inc: { membershipFollowUpCount: 1 },
        $set: { membershipFollowUpLastSentAt: new Date() },
      }
    );
  }

  console.log("Sent membership follow-up:");
  console.log("  to:", email);
  console.log("  notification id:", doc._id.toString());
  console.log("  title:", copy.title);
  console.log("");
  console.log("UI check:");
  console.log("  1. Log in as", email);
  console.log("  2. Open the bell / Notifications");
  console.log("  3. Click it → should go to /onboarding/membership");
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
