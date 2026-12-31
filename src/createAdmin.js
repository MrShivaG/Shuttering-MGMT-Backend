const { initSchema, ensureWorkspace, pool } = require('./db');
require('dotenv').config();

/**
 * CLI helper to create or reset the Admin account on Render Shell or locally.
 * Usage:
 *   npm run create-admin "Your Name" "4567" "9829012345"
 */
async function main() {
  const args = process.argv.slice(2);
  const name = args[0] || process.env.ADMIN_NAME;
  const pin = args[1] || process.env.ADMIN_PIN;
  const phone = args[2] || process.env.ADMIN_PHONE || '';

  if (!name || !pin) {
    console.error('Usage: npm run create-admin "Your Name" "4567" "9829012345"');
    process.exit(1);
  }

  await initSchema();
  await ensureWorkspace({ forceReset: true, name, pin, phone });
  console.log('Done! Admin account is ready.');
  await pool.end();
}

main().catch((err) => {
  console.error('Failed to create admin:', err.message);
  process.exit(1);
});
