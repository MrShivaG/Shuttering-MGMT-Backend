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
      max: 5, // Keep light for Render free PostgreSQL tier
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

function buildAdminUser({
  id = 'u_admin',
  name = process.env.ADMIN_NAME || 'Admin',
  phone = process.env.ADMIN_PHONE || '',
  pin = process.env.ADMIN_PIN || '1234',
} = {}) {
  const cleanPin = String(pin).trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    throw new Error('ADMIN_PIN must be a 4-digit numeric PIN');
  }
  return {
    id,
    name: String(name).trim() || 'Admin',
    phone: String(phone).trim(),
    pin: cleanPin,
    role: 'admin',
    permissions: buildAdminPermissions(),
    active: true,
  };
}

function buildInitialSnapshot(adminUser) {
  return {
    settings: {
      businessName: process.env.BUSINESS_NAME || 'Shuttering MGMT',
      businessPhone: adminUser.phone || '',
      businessAddress: '',
      language: 'en',
      workStartHour: 9,
      workEndHour: 17,
      morningReturnCutoffHour: 11,
      morningReturnCutoffMinute: 0,
    },
    users: [adminUser],
    currentUserId: adminUser.id,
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
        String(u.pin || '1234'),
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
  }
}

async function bootstrapAdmin({ forceReset = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const adminUser = buildAdminUser();
    const res = await client.query(
      `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main' FOR UPDATE`
    );

    if (res.rowCount === 0) {
      const initial = buildInitialSnapshot(adminUser);
      await client.query(
        `
        INSERT INTO workspace_state (id, data, version, updated_at)
        VALUES ('main', $1::jsonb, 1, NOW());
        `,
        [JSON.stringify(initial)]
      );
      await mirrorUsers(client, initial.users);
      await client.query(
        `INSERT INTO sync_log (version, summary) VALUES (1, 'Initial deploy: admin bootstrapped')`
      );
      console.log(`Bootstrapped initial admin user "${adminUser.name}" (${adminUser.id})`);
    } else if (forceReset) {
      const current = res.rows[0].data || {};
      const users = Array.isArray(current.users) ? [...current.users] : [];
      const adminIdx = users.findIndex((u) => u.id === 'u_admin' || u.role === 'admin');
      if (adminIdx >= 0) {
        users[adminIdx] = {
          ...users[adminIdx],
          name: adminUser.name,
          phone: adminUser.phone,
          pin: adminUser.pin,
          role: 'admin',
          permissions: buildAdminPermissions(),
          active: true,
        };
      } else {
        users.unshift(adminUser);
      }
      const next = { ...current, users };
      const nextVersion = Number(res.rows[0].version) + 1;
      await client.query(
        `
        UPDATE workspace_state
        SET data = $1::jsonb, version = $2, updated_at = NOW()
        WHERE id = 'main';
        `,
        [JSON.stringify(next), nextVersion]
      );
      await mirrorUsers(client, users);
      await client.query(
        `INSERT INTO sync_log (version, summary) VALUES ($1, 'Admin reset via env/script')`,
        [nextVersion]
      );
      console.log(`Admin account reset for "${adminUser.name}"`);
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
  bootstrapAdmin,
  mirrorUsers,
  buildAdminUser,
  buildAdminPermissions,
};
