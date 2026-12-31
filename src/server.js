require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { pool, initSchema, bootstrapAdmin, mirrorUsers } = require('./db');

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
      const forceReset = String(process.env.FORCE_ADMIN_RESET || '').toLowerCase() === 'true';
      await bootstrapAdmin({ forceReset });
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
    // Trigger background check if not ready yet
    ensureDbReady(1).catch(() => {});
    return res.status(200).json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'initializing',
      serverTime: new Date().toISOString(),
    });
  }

  try {
    const r = await pool.query(
      `SELECT version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    return res.json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'connected',
      version: r.rowCount ? Number(r.rows[0].version) : 0,
      updatedAt: r.rowCount ? r.rows[0].updated_at : null,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(200).json({
      ok: true,
      service: 'Shuttering MGMT Backend',
      db: 'reconnecting',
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
  });
});

// Pull latest synchronized snapshot
app.get('/api/state', requireApiKey, requireDb, async (_req, res) => {
  try {
    const r = await pool.query(
      `SELECT data, version, updated_at FROM workspace_state WHERE id = 'main'`
    );
    if (r.rowCount === 0) {
      await bootstrapAdmin({ forceReset: false });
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

  // Always guarantee at least 1 active admin exists in synced users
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
      `
      INSERT INTO sync_log (version, client_updated_at, summary)
      VALUES ($1, $2, $3);
      `,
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

// Create or reset Admin from deployment token or on empty DB
app.post('/api/admin/bootstrap', requireApiKey, requireDb, async (req, res) => {
  try {
    const { name, phone, pin } = req.body || {};
    if (name) process.env.ADMIN_NAME = String(name).trim();
    if (phone !== undefined) process.env.ADMIN_PHONE = String(phone).trim();
    if (pin) process.env.ADMIN_PIN = String(pin).trim();

    await bootstrapAdmin({ forceReset: true });
    return res.json({ ok: true, message: 'Admin updated successfully' });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

// Start listening immediately so Render detects the open port quickly
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Shuttering MGMT Backend listening on port ${PORT}`);
  ensureDbReady();
});
