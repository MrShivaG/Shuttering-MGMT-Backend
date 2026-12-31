require('dotenv').config();
const { initSchema, bootstrapAdmin, pool } = require('./db');

/**
 * CLI helper to create or reset the Admin account on Render Shell or locally.
 * Usage:
 *   ADMIN_NAME="Rajesh" ADMIN_PHONE="9829012345" ADMIN_PIN="4567" npm run create-admin
 */
async function main() {
  const args = process.argv.slice(2);
  if (args[0]) process.env.ADMIN_NAME = args[0];
  if (args[1]) process.env.ADMIN_PIN = args[1];
  if (args[2]) process.env.ADMIN_PHONE = args[2];

  await initSchema();
  await bootstrapAdmin({ forceReset: true });
  console.log('Done! Admin account is ready.');
  await pool.end();
}

main().catch((err) => {
  console.error('Failed to create admin:', err.message);
  process.exit(1);
});
