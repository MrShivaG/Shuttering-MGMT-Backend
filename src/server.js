require('dotenv').config();
const express = require('express');
const cors = require('cors');
const {
  pool,
  initSchema,
  ensureWorkspace,
  mirrorUsers,
  hasAnyAdmin,
  isValidPin,
} = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = (process.env.API_KEY || '').trim();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

let dbReady = false;
let lastDbError = null;

async function ensureDbReady(retries = 6) {
  if (!pool) {
    lastDbError = 'DATABASE_URL missing';
    return false;
  }
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await initSchema();
      const forceReset =
        String(process.env.FORCE_ADMIN_RESET || '').toLowerCase() === 'true';
      await ensureWorkspace({ forceReset });
      dbReady = true;
      lastDbError = null;
      return true;
    } catch (err) {
      lastDbError = err.message;
      console.error(`DB init attempt ${attempt}/${retries} failed:`, err.message);
      await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, 8000)));
    }
  }
  return false;
}

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const provided = String(req.headers['x-api-key'] || '').trim();
  if (provided !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'Invalid API key' });
  }
  return next();
}

function requireDb(req, res, next) {
  if (!dbReady) {
    return res.status(503).json({
      ok: false,
      error: 'Database is waking up, please retry shortly',
      details: lastDbError,
    });
  }
  return next();
}

// Fast wake-up endpoint used by Render health checks and the mobile app on open
app.get('/health', async (_req, res) => {
  if (!dbReady) {
    ensureDbReady(1).catch(() => {});
    return res.status(200).json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'initializing',
      apiKeyRequired: API_KEY.length > 0,
      needsAdminSetup: false,
      serverTime: new Date().toISOString(),
    });
  }

  try {
    const r = await pool.query(
      `SELECT version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    const adminExists = await hasAnyAdmin();
    return res.json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'connected',
      apiKeyRequired: API_KEY.length > 0,
      needsAdminSetup: !adminExists,
      version: r.rowCount ? Number(r.rows[0].version) : 0,
      updatedAt: r.rowCount ? r.rows[0].updated_at : null,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(200).json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'reconnecting',
      apiKeyRequired: API_KEY.length > 0,
      error: err.message,
      serverTime: new Date().toISOString(),
    });
  }
});

app.get('/', (_req, res) => {
  res.json({
    service: 'Shuttering MGMT Backend',
    status: 'running',
    health: '/health',
    apiKeyRequired: API_KEY.length > 0,
  });
});

// First-time Admin setup (callable directly from the app when no admin exists yet)
app.post('/api/admin/setup', requireApiKey, requireDb, async (req, res) => {
  try {
    const adminExists = await hasAnyAdmin();
    if (adminExists) {
      return res.status(409).json({
        ok: false,
        error: 'Admin account already exists. Please login instead.',
      });
    }

    const { name, phone, pin } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ ok: false, error: 'Admin name is required' });
    }
    if (!isValidPin(pin)) {
      return res.status(400).json({ ok: false, error: 'PIN must be 4 to 12 digits' });
    }

    await ensureWorkspace({
      forceReset: true,
      name: String(name).trim(),
      phone: String(phone || '').trim(),
      pin: String(pin).trim(),
    });

    const r = await pool.query(
      `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    return res.json({
      ok: true,
      snapshot: r.rows[0].data,
      version: Number(r.rows[0].version),
      updatedAt: r.rows[0].updated_at,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

// Reset/create admin via API key (for recovery / scripts)
app.post('/api/admin/bootstrap', requireApiKey, requireDb, async (req, res) => {
  try {
    const { name, phone, pin } = req.body || {};
    await ensureWorkspace({ forceReset: true, name, phone, pin });
    return res.json({ ok: true, message: 'Admin updated successfully' });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

// Validate user login directly against PostgreSQL
app.post('/api/auth/login', requireApiKey, requireDb, async (req, res) => {
  try {
    const { userId, identifier, pin } = req.body || {};
    const cleanPin = String(pin || '').trim();
    if (!isValidPin(cleanPin)) {
      return res.status(401).json({ ok: false, error: 'Invalid PIN format (4-12 digits)' });
    }

    const r = await pool.query(
      `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    if (r.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'Workspace not initialized' });
    }
    const snapshot = r.rows[0].data || {};
    const users = Array.isArray(snapshot.users) ? snapshot.users : [];
    const target = users.find((u) => {
      if (!u || u.active === false) return false;
      if (userId) return u.id === userId;
      const iden = String(identifier || '').trim().toLowerCase();
      return (
        iden &&
        (String(u.name || '').trim().toLowerCase() === iden ||
          String(u.phone || '').trim().toLowerCase() === iden)
      );
    });

    if (!target || String(target.pin || '').trim() !== cleanPin) {
      return res.status(401).json({ ok: false, error: 'Invalid account or PIN' });
    }

    return res.json({
      ok: true,
      user: target,
      snapshot,
      version: Number(r.rows[0].version),
      updatedAt: r.rows[0].updated_at,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// List active account names (no PINs exposed!) so the login picker stays clean
app.get('/api/users', requireApiKey, requireDb, async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, name, phone, role, active FROM users WHERE active = TRUE ORDER BY role ASC, name ASC`
    );
    return res.json({ ok: true, users: r.rows });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Pull latest synchronized snapshot
app.get('/api/state', requireApiKey, requireDb, async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    if (r.rowCount === 0) {
      await ensureWorkspace({ forceReset: false });
      const created = await pool.query(
        `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main'`
      );
      return res.json({
        ok: true,
        snapshot: created.rows[0].data,
        version: Number(created.rows[0].version),
        updatedAt: created.rows[0].updated_at,
      });
    }
    return res.json({
      ok: true,
      snapshot: r.rows[0].data,
      version: Number(r.rows[0].version),
      updatedAt: r.rows[0].updated_at,
    });
  } catch (err) {
    console.error('GET /api/state failed:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Push full local snapshot atomically into PostgreSQL
app.put('/api/state', requireApiKey, requireDb, async (req, res) => {
  const { snapshot, clientUpdatedAt } = req.body || {};
  if (!snapshot || typeof snapshot !== 'object') {
    return res.status(400).json({ ok: false, error: 'Missing snapshot object' });
  }

  const users = Array.isArray(snapshot.users) ? snapshot.users : [];
  const hasAdmin = users.some((u) => u && u.role === 'admin' && u.active !== false);
  if (!hasAdmin) {
    return res.status(400).json({
      ok: false,
      error: 'Snapshot must keep at least one active admin user',
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      `SELECT version FROM workspace_state WHERE id = 'main' FOR UPDATE`
    );
    const nextVersion = cur.rowCount ? Number(cur.rows[0].version) + 1 : 1;

    await client.query(
      `
      INSERT INTO workspace_state (id, data, version, updated_at)
      VALUES ('main', $1::jsonb, $2, NOW())
      ON CONFLICT (id) DO UPDATE SET
        data = EXCLUDED.data,
        version = EXCLUDED.version,
        updated_at = NOW();
      `,
      [JSON.stringify(snapshot), nextVersion]
    );

    await mirrorUsers(client, users);

    const summary = `clients:${(snapshot.clients || []).length} assets:${(snapshot.assets || []).length} rentals:${(snapshot.rentals || []).length} contracts:${(snapshot.contracts || []).length} payments:${(snapshot.payments || []).length}`;
    await client.query(
      `INSERT INTO sync_log (version, client_updated_at, summary) VALUES ($1, $2, $3);`,
      [nextVersion, clientUpdatedAt || null, summary]
    );

    const saved = await client.query(
      `SELECT version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    await client.query('COMMIT');

    return res.json({
      ok: true,
      version: Number(saved.rows[0].version),
      updatedAt: saved.rows[0].updated_at,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('PUT /api/state failed:', err);
    return res.status(500).json({ ok: false, error: err.message });
  } finally {
    client.release();
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Shuttering MGMT Backend listening on port ${PORT}`);
  console.log(`API_KEY protection: ${API_KEY ? 'ENABLED' : 'DISABLED (optional)'}`);
  ensureDbReady();
});
