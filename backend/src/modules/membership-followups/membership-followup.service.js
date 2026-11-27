const { User } = require("../users/user.model");
const { userHasPaidMembership } = require("../subscriptions/paid-participants");
const { createNotification } = require("../notifications/notification.service");
const { membershipFollowUp } = require("../../utils/notificationCopy");

const MS_DAY = 24 * 60 * 60 * 1000;

/** First nudge after signup, then every N days, capped. */
const FIRST_DELAY_MS = 1 * MS_DAY;
const INTERVAL_MS = 5 * MS_DAY;
const CAP = 5;
const BATCH_LIMIT = 75;

/** Treat missing drip fields on legacy rows as "never sent". */
function neverSentCountClause() {
  return {
    $or: [
      { membershipFollowUpCount: { $lte: 0 } },
      { membershipFollowUpCount: null },
      { membershipFollowUpCount: { $exists: false } },
    ],
  };
}

function underCapClause() {
  return {
    $or: [
      { membershipFollowUpCount: { $lt: CAP } },
      { membershipFollowUpCount: null },
      { membershipFollowUpCount: { $exists: false } },
    ],
  };
}

function neverSentAtClause() {
  return {
    $or: [
      { membershipFollowUpLastSentAt: null },
      { membershipFollowUpLastSentAt: { $exists: false } },
    ],
  };
}

/**
 * Never-paid providers/buyers due for a membership nudge.
 * Does not touch paid members, admins, or suspended accounts.
 */
async function findDueCandidates(now = new Date()) {
  const firstEligibleBefore = new Date(now.getTime() - FIRST_DELAY_MS);
  const intervalEligibleBefore = new Date(now.getTime() - INTERVAL_MS);

  return User.find({
    role: { $in: ["material_provider", "verified_buyer"] },
    accountStatus: "active",
    $and: [
      underCapClause(),
      {
        $or: [
          {
            $and: [
              neverSentCountClause(),
              { createdAt: { $lte: firstEligibleBefore } },
              neverSentAtClause(),
            ],
          },
          {
            membershipFollowUpCount: { $gte: 1, $lt: CAP },
            membershipFollowUpLastSentAt: { $lte: intervalEligibleBefore },
          },
        ],
      },
    ],
  })
    .select("_id membershipFollowUpCount membershipFollowUpLastSentAt createdAt")
    .sort({ createdAt: 1 })
    .limit(BATCH_LIMIT)
    .lean();
}

async function claimFollowUpSlot(userId, expectedCount, now) {
  const and = [
    expectedCount <= 0
      ? neverSentCountClause()
      : { membershipFollowUpCount: expectedCount },
  ];

  if (expectedCount <= 0) {
    and.push({ createdAt: { $lte: new Date(now.getTime() - FIRST_DELAY_MS) } });
    and.push(neverSentAtClause());
  } else {
    and.push({
      membershipFollowUpLastSentAt: {
        $lte: new Date(now.getTime() - INTERVAL_MS),
      },
    });
  }

  return User.findOneAndUpdate(
    {
      _id: userId,
      role: { $in: ["material_provider", "verified_buyer"] },
      accountStatus: "active",
      $and: and,
    },
    {
      $inc: { membershipFollowUpCount: 1 },
      $set: { membershipFollowUpLastSentAt: now },
    },
    { returnDocument: "after" }
  ).select("_id membershipFollowUpCount");
}

/**
 * Send one membership follow-up (in-app + email + push via createNotification).
 * @returns {{ sent: number, skipped: number, errors: number, scanned: number }}
 */
async function processMembershipFollowUps(now = new Date()) {
  const candidates = await findDueCandidates(now);
  let sent = 0;
  let skipped = 0;
  let errors = 0;

  for (const row of candidates) {
    try {
      if (await userHasPaidMembership(row._id)) {
        skipped += 1;
        continue;
      }

      const expectedCount = Number(row.membershipFollowUpCount) || 0;
      const claimed = await claimFollowUpSlot(row._id, expectedCount, now);
      if (!claimed) {
        skipped += 1;
        continue;
      }

      // Rare race: paid between eligibility and claim — do not notify.
      if (await userHasPaidMembership(row._id)) {
        skipped += 1;
        continue;
      }

      const copy = membershipFollowUp();
      await createNotification({
        recipient: row._id,
        type: "membership_follow_up",
        title: copy.title,
        message: copy.message,
      });
      sent += 1;
    } catch (err) {
      errors += 1;
      process.stderr.write(
        `[membership-followup] failed for ${row._id}: ${err.message}\n`
      );
    }
  }

  return { sent, skipped, errors, scanned: candidates.length };
}

module.exports = {
  processMembershipFollowUps,
  findDueCandidates,
  FIRST_DELAY_MS,
  INTERVAL_MS,
  CAP,
};
