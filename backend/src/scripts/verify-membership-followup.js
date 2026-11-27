/**
 * Smoke-test unpaid membership follow-up drip (never-paid only, cap 5).
 *
 *   node src/scripts/verify-membership-followup.js
 */
require("dotenv").config();

const assert = require("assert");
const bcrypt = require("bcryptjs");

const { connectSeedDatabase, disconnectSeedDatabase } = require("./utils/db");
const { User } = require("../modules/users/user.model");
const { Notification } = require("../modules/notifications/notification.model");
const { Subscription } = require("../modules/subscriptions/subscription.model");
const {
  configureNotificationEmails,
} = require("../modules/notifications/notification.service");
const {
  processMembershipFollowUps,
  CAP,
  FIRST_DELAY_MS,
  INTERVAL_MS,
} = require("../modules/membership-followups/membership-followup.service");
const { loadEnv } = require("../config/env");

const RUN_ID = Date.now().toString(36);
const PASSWORD = "FollowUpTest123!";

async function cleanup(ids) {
  await Notification.deleteMany({ recipient: { $in: ids } });
  await Subscription.deleteMany({ user: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
}

async function main() {
  const env = loadEnv();
  configureNotificationEmails(env);
  await connectSeedDatabase();

  const password = await bcrypt.hash(PASSWORD, 10);
  const createdIds = [];

  try {
    const unpaid = await User.create({
      name: "Follow Up Unpaid",
      companyName: `FollowUp Co ${RUN_ID}`,
      email: `followup.unpaid.${RUN_ID}@example.com`,
      password,
      role: "material_provider",
      industryType: "plastics",
      materialTypes: ["HDPE"],
      location: "Chennai",
      emailVerified: true,
    });
    createdIds.push(unpaid._id);
    await User.collection.updateOne(
      { _id: unpaid._id },
      { $set: { createdAt: new Date(Date.now() - FIRST_DELAY_MS - 60_000) } }
    );

    const tooNew = await User.create({
      name: "Follow Up Fresh",
      companyName: `Fresh Co ${RUN_ID}`,
      email: `followup.fresh.${RUN_ID}@example.com`,
      password,
      role: "verified_buyer",
      industryType: "plastics",
      materialTypes: ["HDPE"],
      location: "Chennai",
      emailVerified: true,
    });
    createdIds.push(tooNew._id);

    const paidUser = await User.create({
      name: "Follow Up Paid",
      companyName: `Paid Co ${RUN_ID}`,
      email: `followup.paid.${RUN_ID}@example.com`,
      password,
      role: "material_provider",
      industryType: "plastics",
      materialTypes: ["HDPE"],
      location: "Chennai",
      emailVerified: true,
    });
    createdIds.push(paidUser._id);
    await User.collection.updateOne(
      { _id: paidUser._id },
      { $set: { createdAt: new Date(Date.now() - FIRST_DELAY_MS - 60_000) } }
    );

    await Subscription.create({
      user: paidUser._id,
      catalogPlanId: "annual_access",
      idempotencyKey: `followup-verify-${RUN_ID}`,
      status: "active",
      checkoutState: "ready",
      latestPaymentId: `pay_test_${RUN_ID}`,
      currentEndAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const first = await processMembershipFollowUps();
    assert.ok(first.sent >= 1, "expected at least one send");

    const unpaidAfter = await User.findById(unpaid._id)
      .select("membershipFollowUpCount membershipFollowUpLastSentAt")
      .lean();
    assert.equal(unpaidAfter.membershipFollowUpCount, 1);
    assert.ok(unpaidAfter.membershipFollowUpLastSentAt);

    const notifs = await Notification.find({
      recipient: unpaid._id,
      type: "membership_follow_up",
    }).lean();
    assert.equal(notifs.length, 1);

    const freshAfter = await User.findById(tooNew._id)
      .select("membershipFollowUpCount")
      .lean();
    assert.equal(Number(freshAfter.membershipFollowUpCount) || 0, 0);

    const paidNotifs = await Notification.countDocuments({
      recipient: paidUser._id,
      type: "membership_follow_up",
    });
    assert.equal(paidNotifs, 0);

    // Immediate re-run must not re-send (5-day gap).
    const second = await processMembershipFollowUps();
    const unpaidNotifs2 = await Notification.countDocuments({
      recipient: unpaid._id,
      type: "membership_follow_up",
    });
    assert.equal(unpaidNotifs2, 1);
    assert.ok(
      second.sent === 0 ||
        !(await Notification.findOne({
          recipient: unpaid._id,
          type: "membership_follow_up",
          createdAt: { $gt: notifs[0].createdAt },
        })),
      "must not double-send before interval"
    );

    // Cap: force count to CAP-1 with last send far enough ago, then send once more to hit CAP.
    await User.updateOne(
      { _id: unpaid._id },
      {
        $set: {
          membershipFollowUpCount: CAP - 1,
          membershipFollowUpLastSentAt: new Date(
            Date.now() - INTERVAL_MS - 60_000
          ),
        },
      }
    );
    await processMembershipFollowUps();
    const capped = await User.findById(unpaid._id)
      .select("membershipFollowUpCount")
      .lean();
    assert.equal(capped.membershipFollowUpCount, CAP);

    await User.updateOne(
      { _id: unpaid._id },
      {
        $set: {
          membershipFollowUpLastSentAt: new Date(
            Date.now() - INTERVAL_MS - 60_000
          ),
        },
      }
    );
    const afterCap = await processMembershipFollowUps();
    const finalCount = await Notification.countDocuments({
      recipient: unpaid._id,
      type: "membership_follow_up",
    });
    assert.ok(finalCount <= CAP, "must respect cap");
    assert.ok(
      afterCap.scanned === 0 ||
        (await User.findById(unpaid._id).select("membershipFollowUpCount").lean())
          .membershipFollowUpCount === CAP,
      "capped user stays at CAP"
    );

    console.log("verify-membership-followup: OK");
    console.log(
      `  firstDelayMs=${FIRST_DELAY_MS} intervalMs=${INTERVAL_MS} cap=${CAP}`
    );
  } finally {
    await cleanup(createdIds);
    await disconnectSeedDatabase();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
