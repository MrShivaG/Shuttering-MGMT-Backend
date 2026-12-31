# Shuttering MGMT Backend

Render Free-Tier compatible **Node.js + Express + PostgreSQL** backend for **Shuttering MGMT**.

## First-Time Admin Account (2 Easy Ways)

### Option A: Right inside the Flutter App (Easiest!)
1. Deploy this backend on Render (no env vars required except `DATABASE_URL`).
2. Open the **Shuttering MGMT** app → tap the **three dots (`⋮`)** icon on the Login screen → **Server Settings**.
3. Enter your Render **API URL** (and **API Key** if you set one on Render).
4. Because no Admin exists yet on the fresh database, the app **automatically shows "Create Admin Account"**! Enter your Name, Phone, and 4-digit PIN and you're in.

### Option B: Via Render Environment Variables or Shell
Set these in Render → **Environment**:
- `ADMIN_NAME` — your name
- `ADMIN_PHONE` — your phone number
- `ADMIN_PIN` — your 4-digit PIN
- `API_KEY` — optional shared key (Render auto-generates one when deployed via `render.yaml`; find it under **Service → Environment → `API_KEY`**, or delete it if you don't want an API key!)

Or run inside **Render Shell**:
```bash
npm run create-admin "Your Name" "4567" "9829012345"
```

## Where to Find Your `API_KEY` on Render
1. Open **Render Dashboard** → click **`shuttering-mgmt-api`**.
2. Click **Environment** in the left sidebar.
3. Click the eye icon next to **`API_KEY`** and copy it into the app's **Server Settings**.
*(If you deployed manually without `render.yaml`, you can click **Add Environment Variable** → key `API_KEY` → enter any secret text, or leave it unset.)*

## Endpoints
- `GET /health` — Fast wake-up check (`db`, `apiKeyRequired`, `needsAdminSetup`)
- `POST /api/admin/setup` — Create first Admin account when DB has no admin yet
- `POST /api/auth/login` — Verify account & 4-digit PIN against PostgreSQL
- `GET /api/users` — List active account names/roles (no PINs exposed)
- `GET /api/state` — Pull latest workspace snapshot
- `PUT /api/state` — Push local snapshot atomically into PostgreSQL
- `POST /api/admin/bootstrap` — Reset/create Admin account (protected by `API_KEY`)
