/**
 * One-shot migration: Item Requests to the 2026-12 process.
 *
 * The process became ISSUE only, ended by the store alone:
 *   Pending (partly given included) / Closed / Short Closed / Declined.
 *
 * This script:
 *   - renames stored statuses   PARTIAL          → PENDING
 *                               COMPLETED        → CLOSED
 *                               PARTIALLY_CLOSED → SHORT_CLOSED
 *     (REJECTED / WITHDRAWN rows are left as they are: decided 2026-12-03.
 *      They stay readable under All.)
 *   - switches off the old "test-simulator" Access Control module, if a
 *     database has it (the Request Simulator was removed). Never deleted, so
 *     its audit trail still resolves.
 *   - REPORTS open RETURN / REPLACE requests, which the new screens no longer
 *     list or process. Nothing is changed on them; settle them by hand first.
 *
 * Idempotent; dry run unless --apply is passed.
 *
 * Run: node scripts/migrate-item-request-statuses.js [--apply]
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

const APPLY = process.argv.includes("--apply");
const RENAMES = [
  ["PARTIAL", "PENDING"],
  ["COMPLETED", "CLOSED"],
  ["PARTIALLY_CLOSED", "SHORT_CLOSED"],
];

const run = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("MONGO_URI is not set, so there is nothing to connect to.");
    process.exit(1);
  }

  await mongoose.connect(uri);
  console.log(`Mode: ${APPLY ? "APPLY" : "DRY RUN (pass --apply to write)"}`);
  const db = mongoose.connection.db;
  const requests = db.collection("item_requests");

  for (const [from, to] of RENAMES) {
    const n = await requests.countDocuments({ status: from });
    console.log(`Item requests ${from} → ${to}: ${n}`);
    if (APPLY && n) await requests.updateMany({ status: from }, { $set: { status: to } });
  }

  const legacy = await requests
    .aggregate([{ $match: { status: { $in: ["REJECTED", "WITHDRAWN"] } } }, { $group: { _id: "$status", n: { $sum: 1 } } }])
    .toArray();
  for (const l of legacy) console.log(`Left as they are (legacy, shown under All): ${l._id} ${l.n}`);

  const openOther = await requests
    .find({ type: { $in: ["RETURN", "REPLACE"] }, status: { $in: ["PENDING", "PARTIAL"] }, isActive: { $ne: false } })
    .project({ requestNumber: 1, type: 1, status: 1 })
    .toArray();
  if (openOther.length) {
    console.log(`⚠ OPEN Return / Replace requests the new screens will not show (${openOther.length}). Settle them first:`);
    openOther.forEach((r) => console.log(`    ${r.requestNumber}  ${r.type}  ${r.status}`));
  } else {
    console.log("Open Return / Replace requests: none");
  }

  const modules = db.collection("modules");
  const sim = await modules.findOne({ key: "test-simulator", isActive: { $ne: false } });
  console.log(`Old test-simulator module to switch off: ${sim ? 1 : 0}`);
  if (APPLY && sim) await modules.updateOne({ _id: sim._id }, { $set: { isActive: false } });

  console.log(APPLY ? "Done." : "Nothing written. Run again with --apply.");
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
