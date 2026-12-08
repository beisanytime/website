# Beis Anytime API worker

One Cloudflare Worker now backs the whole product. It is deployed as `beis-api`
(`https://beis-api.beisanytime.workers.dev`) and the site and apps call it at
**`https://api.beisanytime.com`**.

`worker/index.js` is self-contained — the Google ID-token verifier lives in the same
file — so it can be deployed with `wrangler` or pasted into the dashboard.

## Routes

Sessions
- `POST /api/session` — exchange a verified Google ID token for a worker session token
- `DELETE /api/session` — revoke the session token (sign out)

Library and media
- `GET /api/all-shiurim` — R2 library merged with the legacy KV library
- `GET /api/shiurim/id/:id` — one shiur
- `GET|HEAD /api/video-proxy?key=…` — serves videos/thumbnails from R2 (Range aware)

Admin (require a verified admin Google ID token)
- `POST /api/admin/prepare-upload`, `PUT /api/admin/upload-part`, `POST /api/admin/complete-upload`, `POST /api/admin/abort-upload`
- `PUT /api/upload-proxy` (thumbnail)
- `GET /api/admin/me` — whether the signed-in account is an admin
- `GET /api/admin/shiurim`, `PUT /api/admin/shiurim/:id` `{ title, rabbi, date, description, tags[] }`, `DELETE /api/admin/shiurim/:id`
- `GET /api/admin/admins`, `POST /api/admin/admins` `{ email }`, `DELETE /api/admin/admins/:email`
- `POST /api/admin/refresh-thumbnails`, `POST /api/admin/cleanup-malformed-thumbnails`
- `GET /api/admin/upload-logs`
- `GET /api/debug-r2`

Social
- `GET /api/views/:id`, `POST /api/views/increment` `{ id }`
- `GET /api/likes/:id`, `POST /api/likes/:id` (toggle; signed in)
- `GET /api/comments/:id`, `POST /api/comments/:id` `{ text }` (signed in)
- `DELETE /api/comments/:id/:commentId` (admin)
- `GET /api/users/:email`, `PUT /api/users/:email` `{ displayName }` (self or admin)
- `POST /api/ban` `{ email }` (admin)

Community feed (D1)
- `GET /api/posts`, `POST /api/posts` `{ content }` (admin), `DELETE /api/posts/:id` (admin)

Everything else is proxied to the legacy worker at `beis-anytime-api` (with credentials
and identity headers stripped).

## Identity

Callers send a credential as `Authorization: Bearer <token>`. The worker verifies the
RS256 signature of a Google ID token against Google's JWKS and checks issuer,
audience, expiry and the verified-email claim before trusting the email. `X-User-Email`
is ignored everywhere — it used to be spoofable.

Google ID tokens expire after about an hour and browsers cannot reissue one without a
user gesture, so `POST /api/session` trades a verified Google token for an opaque
session token (`sess_…`) that lasts 30 days. The site stores that token and sends it
in the same header on later requests, so admin access does not lapse hourly; only the
session's own expiry needs another Google sign-in. Only a SHA-256 hash of the session
token is stored, and `DELETE /api/session` (sign out) revokes it.

Admin access on the library/upload routes needs a verified admin Google identity:
either an address in `ADMIN_EMAILS` or an address appointed from the dashboard
(stored in the D1 `admins` table). Social admin actions (delete comment, ban) accept a
verified admin identity or the optional `ADMIN_API_KEY` secret in `X-Admin-Key`.

Shiur edits are overrides stored in the D1 `shiur_metadata` table and merged into
`/api/all-shiurim` and `/api/shiurim/id/:id` responses.

## Bindings to create

| Binding | Type | Used for |
| --- | --- | --- |
| `NEW_VIDEO_BUCKET` | R2 | library videos and thumbnails |
| `DB` | D1 | community posts, admin team, sessions and shiur metadata |
| `VIEWS_KV` | KV | view counts |
| `LIKES_KV` | KV | likes per shiur |
| `COMMENTS_KV` | KV | comments per shiur |
| `USERS_KV` | KV | display names |
| `BANS_KV` | KV | banned commenters |
| `UPLOAD_LOGS_KV` | KV | upload history |

D1 schema (run once):

```sql
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT NOT NULL,
  display_name TEXT,
  avatar_url TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS admins (
  email TEXT PRIMARY KEY,
  added_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shiur_metadata (
  id TEXT PRIMARY KEY,
  title TEXT,
  rabbi TEXT,
  date TEXT,
  description TEXT,
  tags TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
```

The worker also creates the `admins`, `sessions` and `shiur_metadata` tables on first
use, so an existing deployment does not need a migration step.

## Variables and secrets

- `ADMIN_EMAILS` — comma-separated admin Google addresses (default `joshuacalvert1@gmail.com`)
- `GOOGLE_CLIENT_ID` — ID-token audience (defaults to the public web client id)
- `ALLOWED_ORIGINS` — comma-separated origins; unset keeps `*`
- `R2_PUBLIC_URL` — public R2 domain (default `https://r2.beisanytime.com`)
- `ADMIN_API_KEY` (optional secret) — alternative to a Google identity for social admin actions

## Deploy

```bash
cd worker
wrangler deploy            # bundles worker/index.js
```

Recommended `wrangler.toml`:

```toml
name = "beis-api"
main = "index.js"
compatibility_date = "2025-01-01"

routes = [
  { pattern = "api.beisanytime.com", custom_domain = true }
]
```

The `custom_domain` route requires `beisanytime.com` to be on the same Cloudflare
account; the Workers dashboard equivalent is *Settings → Domains & Routes → Add
custom domain*. Until it is added, the site and app have no working API URL.

## Smoke tests

```bash
curl "https://api.beisanytime.com/api/all-shiurim"
curl "https://api.beisanytime.com/api/views/<shiur-id>"
curl -X POST "https://api.beisanytime.com/api/views/increment" \
  -H "Content-Type: application/json" -d '{"id":"<shiur-id>"}'
curl "https://api.beisanytime.com/api/posts"

# Signed-in comment (401 without a token)
curl -X POST "https://api.beisanytime.com/api/comments/<shiur-id>" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <google-id-token>" \
  -d '{"text":"Hello"}'
```

## Still open

- Comment and like writes are not rate limited.
- The legacy `beis-anytime-api` worker is still queried for old shiurim; retire it once
  the library is fully in R2.
