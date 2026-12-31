const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;

const pool = connectionString
  ? new Pool({
      connectionString,
      ssl:
        process.env.PGSSL === 'false'
          ? false
          : connectionString.includes('localhost') ||
              connectionString.includes('127.0.0.1')
            ? false
            : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    })
  : null;

function buildAdminPermissions() {
  return {
    viewDashboardFinancials: true,
    manageAssets: true,
    manageClients: true,
    manageRentals: true,
    manageContracts: true,
    viewPayments: true,
    recordPayments: true,
    deletePayments: true,
    viewExpenses: true,
    addExpenses: true,
    manageLabour: true,
    manageUsers: true,
  };
}

function isValidPin(pin) {
  return /^\d{4,12}$/.test(String(pin || '').trim());
}

function buildAdminUser({ id = 'u_admin', name, phone = '', pin }) {
  const cleanName = String(name || '').trim();
  const cleanPin = String(pin || '').trim();
  if (!cleanName) {
    throw new Error('Admin name is required');
  }
  if (!isValidPin(cleanPin)) {
    throw new Error('ADMIN_PIN must be 4 to 12 digits');
  }
  return {
    id,
    name: cleanName,
    phone: String(phone || '').trim(),
    pin: cleanPin,
    role: 'admin',
    permissions: buildAdminPermissions(),
    active: true,
  };
}

function buildEmptySnapshot(users = [], phone = '') {
  return {
    settings: {
      businessName: process.env.BUSINESS_NAME || 'Shuttering MGMT',
      businessPhone: phone,
      businessAddress: '',
      language: 'en',
      workStartHour: 9,
      workEndHour: 17,
      morningReturnCutoffHour: 11,
      morningReturnCutoffMinute: 0,
    },
    users,
    currentUserId: users.length ? users[0].id : null,
    assets: [],
    clients: [],
    rentals: [],
    contracts: [],
    workers: [],
    labourEntries: [],
    payments: [],
    expenses: [],
    activityLogs: [],
  };
}

async function initSchema() {
  if (!pool) {
    throw new Error('DATABASE_URL is not configured');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace_state (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      version BIGINT NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      pin TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'staff',
      permissions JSONB NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sync_log (
      id BIGSERIAL PRIMARY KEY,
      version BIGINT NOT NULL,
      client_updated_at TIMESTAMPTZ,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      summary TEXT NOT NULL DEFAULT ''
    );
  `);
}

async function mirrorUsers(client, users = []) {
  for (const u of users) {
    if (!u || !u.id) continue;
    await client.query(
      `
      INSERT INTO users (id, name, phone, pin, role, permissions, active, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NOW())
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        pin = EXCLUDED.pin,
        role = EXCLUDED.role,
        permissions = EXCLUDED.permissions,
        active = EXCLUDED.active,
        updated_at = NOW();
      `,
      [
        u.id,
        u.name || 'User',
        u.phone || '',
        String(u.pin || ''),
        u.role || 'staff',
        JSON.stringify(u.permissions || {}),
        u.active !== false,
      ]
    );
  }

  const validIds = users.map((u) => u && u.id).filter(Boolean);
  if (validIds.length > 0) {
    await client.query('DELETE FROM users WHERE NOT (id = ANY($1::text[]))', [
      validIds,
    ]);
  } else {
    await client.query('DELETE FROM users');
  }
}

async function hasAnyAdmin() {
  const res = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND active = TRUE`
  );
  return res.rows[0].cnt > 0;
}

/**
 * Ensures workspace_state exists.
 * - If ADMIN_PIN env var is explicitly provided on Render, bootstraps that Admin.
 * - Otherwise leaves users empty so the owner creates their Admin right inside the app!
 */
async function ensureWorkspace({ forceReset = false, name, phone, pin } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT data, version FROM workspace_state WHERE id = 'main' FOR UPDATE`
    );

    const envPin = String(pin ?? process.env.ADMIN_PIN ?? '').trim();
    const envName = String(name ?? process.env.ADMIN_NAME ?? 'Admin').trim();
    const envPhone = String(phone ?? process.env.ADMIN_PHONE ?? '').trim();
    const shouldCreateFromEnv = isValidPin(envPin);

    if (res.rowCount === 0) {
      const users = shouldCreateFromEnv
        ? [buildAdminUser({ name: envName, phone: envPhone, pin: envPin })]
        : [];
      const initial = buildEmptySnapshot(users, envPhone);
      await client.query(
        `INSERT INTO workspace_state (id, data, version, updated_at) VALUES ('main', $1::jsonb, 1, NOW())`,
        [JSON.stringify(initial)]
      );
      await mirrorUsers(client, users);
      await client.query(
        `INSERT INTO sync_log (version, summary) VALUES (1, $1)`,
        [
          users.length
            ? `Initial deploy: admin "${envName}" created from env`
            : 'Initial deploy: waiting for first-time admin setup',
        ]
      );
      console.log(
        users.length
          ? `Bootstrapped admin "${envName}" from env.`
          : 'No ADMIN_PIN env var set. Ready for first-time Admin setup in app.'
      );
    } else if (forceReset && shouldCreateFromEnv) {
      const current = res.rows[0].data || {};
      const users = Array.isArray(current.users) ? [...current.users] : [];
      const adminUser = buildAdminUser({ name: envName, phone: envPhone, pin: envPin });
      const idx = users.findIndex((u) => u && (u.id === 'u_admin' || u.role === 'admin'));
      if (idx >= 0) {
        users[idx] = { ...users[idx], ...adminUser, id: users[idx].id };
      } else {
        users.unshift(adminUser);
      }
      const next = { ...current, users };
      const nextVersion = Number(res.rows[0].version) + 1;
      await client.query(
        `UPDATE workspace_state SET data = $1::jsonb, version = $2, updated_at = NOW() WHERE id = 'main'`,
        [JSON.stringify(next), nextVersion]
      );
      await mirrorUsers(client, users);
      await client.query(
        `INSERT INTO sync_log (version, summary) VALUES ($1, 'Admin created/reset')`,
        [nextVersion]
      );
      console.log(`Admin account set for "${adminUser.name}".`);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  pool,
  initSchema,
  ensureWorkspace,
  mirrorUsers,
  hasAnyAdmin,
  isValidPin,
  buildAdminUser,
  buildAdminPermissions,
};
