import { db } from "./db/client.js";
import { initDb } from "./db/schema.js";
import { seedDatabase } from "./services/seed.js";

async function main() {
  const args = new Set(process.argv.slice(2));
  const accountsOnly = args.has("--accounts-only");
  const forceDemos = args.has("--force-demos");

  await initDb(db);
  const summary = await seedDatabase({
    includeDemoAudits: !accountsOnly,
    forceDemoAudits: forceDemos,
  });

  console.info("LedgerPulse Node.js Database Initialized & Seeded:");
  console.info(`  Dialect         : ${summary.dialect}`);
  console.info(`  Users           : ${summary.users_count}`);
  console.info(`  Audits          : ${summary.audits_count}`);
  console.info(`  Findings        : ${summary.findings_count}`);
  console.info(`  New Demo Audits : ${summary.created_demo_audits}`);
  console.info("Demo Logins:");
  console.info("  Auditor : auditor@ledgerpulse.local / Auditor@123");
  console.info("  Client  : client@meridianglobal.local / Client@123");
  await db.close();
}

main().catch(async (err) => {
  console.error("Failed to seed LedgerPulse database:", err);
  await db.close();
  process.exit(1);
});
