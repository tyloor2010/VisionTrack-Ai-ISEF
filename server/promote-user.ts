import { pool } from "./db";

const email = process.argv[2]?.trim().toLowerCase();
const role = process.argv[3];
const demoAccounts = new Set([
  "admin@visiontrackai.site",
  "guardian@visiontrackai.site",
  "operator@visiontrackai.site",
]);

if (!email || !["admin", "operator"].includes(role ?? "")) {
  console.error("Usage: bun run user:promote -- <registered-email> <admin|operator>");
  process.exitCode = 1;
} else if (demoAccounts.has(email)) {
  console.error("Public demo accounts cannot be promoted. Register a separate private account.");
  process.exitCode = 1;
} else {
  try {
    const result = await pool.query(
      "UPDATE users SET role = $1 WHERE lower(email) = $2 RETURNING name, email, role",
      [role, email],
    );
    if (!result.rowCount) {
      console.error("No registered account exists for that email.");
      process.exitCode = 1;
    } else {
      console.log(`Updated ${result.rows[0].email} to ${result.rows[0].role}.`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not update the account role.");
    process.exitCode = 1;
  }
}

await pool.end();
