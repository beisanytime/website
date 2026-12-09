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

Albums (photos and videos in `ALBUM_BUCKET`, metadata in D1; signed in)
- `GET /api/albums` — album shelf (locked albums hide their cover and banner)
- `GET /api/albums/:id` — photos and videos with short-lived signed URLs; records the viewer
- `POST /api/albums/:id/unlock` `{ password }` — returns an `albumToken` for locked albums
- `GET|HEAD /api/album-media?a=…&k=…&e=…&s=…` — signed media stream (`private, no-store`); supports byte ranges for video seeking
- Admin: `GET|POST /api/admin/albums`, `PUT|DELETE /api/admin/albums/:id`
- Admin: `PUT /api/admin/albums/:id/photos?name=…` (raw image or video body), `DELETE /api/admin/albums/:id/photos/:photoId`
- Admin: `POST /api/admin/albums/:id/uploads` `{ name }`, `PUT /api/admin/albums/:id/uploads/part?key=…&uploadId=…&partNumber=…`, `POST /api/admin/albums/:id/uploads/complete` `{ key, uploadId, parts }`, `POST /api/admin/albums/:id/uploads/abort` `{ key, uploadId }` — chunked video upload
- Admin: `POST /api/admin/albums/:id/cover` `{ photoId }`, `POST /api/admin/albums/:id/banner` `{ photoId }` (empty clears it), `GET /api/admin/albums/:id/views`

Album access is layered: the caller must be signed in (any member, not just admins),
then a locked album needs its password. Admins skip the password. Unlock tokens are HMAC-signed, bound to the album,
the caller's email and the album's `password_version` (bumped whenever the password
changes, which invalidates outstanding unlocks), and last 12 hours. Ten wrong
passwords per album/account in 15 minutes returns HTTP 429. Media URLs are signed for
one hour because `<img>` and `<video>` cannot send an `Authorization` header.
Passwords are stored as PBKDF2-SHA256 (100k iterations, random 16-byte salt).

Album object keys are `albums/<albumId>/<YYYY-MM-DD-Rabbi-Title>.jpg` (or `.mp4`) —
the same filename convention as videos, kept inside the album prefix so an album can
be listed and deleted as a unit. Accepted files are JPG, PNG, WebP and GIF up to 20 MB,
and MP4, M4V, MOV, WebM and OGV up to 2 GB. Large videos go through the album upload
routes (`uploads` → `uploads/part` × N → `uploads/complete`), which stream 25 MB parts
past the Workers 100 MB request-body limit; small files use the single `photos` PUT.
Only photos can be the album cover; videos are shown in the grid and played in the
lightbox using `<video>` with range requests.

Every album also has a banner: the item chosen with `.../banner`, otherwise the cover,
otherwise the first item in the album. Photos and videos both work as banners, so a
video-only album still has a hero image and a card thumbnail (browsers paint a frame)
without any server-side thumbnail generation. The album list returns `bannerUrl` and
`bannerContentType`; the detail response adds `bannerPhotoId` and `bannerSet`.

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
| `ALBUM_BUCKET` | R2 | album photos and videos, under `albums/<albumId>/` |
| `DB` | D1 | community posts, admin team, sessions, shiur metadata, albums |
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

CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  cover_photo_id TEXT,
  banner_photo_id TEXT,
  password_hash TEXT,
  password_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS album_photos (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  size INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_album_photos_album ON album_photos (album_id, sort_order);

CREATE TABLE IF NOT EXISTS album_views (
  id INTEGER PRIMARY KEY,
  album_id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  first_viewed_at TEXT NOT NULL,
  last_viewed_at TEXT NOT NULL,
  view_count INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_album_views_person ON album_views (album_id, email);

CREATE TABLE IF NOT EXISTS album_unlock_attempts (
  album_id TEXT NOT NULL,
  email TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (album_id, email)
);
```

The worker also creates the `admins`, `sessions`, `shiur_metadata` and all `album*`
tables on first use, so an existing deployment does not need a migration step.

## Variables and secrets

- `ADMIN_EMAILS` — comma-separated admin Google addresses (default `joshuacalvert1@gmail.com`)
- `GOOGLE_CLIENT_ID` — ID-token audience (defaults to the public web client id)
- `ALLOWED_ORIGINS` — comma-separated origins; unset keeps `*`
- `R2_PUBLIC_URL` — public R2 domain (default `https://r2.beisanytime.com`)
- `ADMIN_API_KEY` (optional secret) — alternative to a Google identity for social admin actions
- `ALBUM_TOKEN_SECRET` (required for albums) — signs unlock tokens and media URLs; use a long random value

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

# Albums: the shelf needs a signed-in credential
curl "https://api.beisanytime.com/api/albums" -H "Authorization: Bearer <token>"

# Locked album: 403 with { locked: true, album }, then unlock for a token
curl -X POST "https://api.beisanytime.com/api/albums/<album-id>/unlock" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"password":"<album-password>"}'
curl "https://api.beisanytime.com/api/albums/<album-id>" \
  -H "Authorization: Bearer <token>" -H "X-Album-Token: <albumToken>"

# Admin: create an album, upload a photo, read the view report
curl -X POST "https://api.beisanytime.com/api/admin/albums" \
  -H "Content-Type: application/json" -H "Authorization: Bearer <admin-token>" \
  -d '{"title":"Purim 2026","description":"Seuda photos","password":"optional"}'
curl -X PUT "https://api.beisanytime.com/api/admin/albums/<album-id>/photos?name=2026-03-03-Rabbi-Hartman-Purim-01.jpg" \
  -H "Content-Type: image/jpeg" -H "Authorization: Bearer <admin-token>" \
  --data-binary @photo.jpg
curl -X PUT "https://api.beisanytime.com/api/admin/albums/<album-id>/photos?name=2026-03-03-Rabbi-Hartman-Purim-Clip.mp4" \
  -H "Content-Type: video/mp4" -H "Authorization: Bearer <admin-token>" \
  --data-binary @clip.mp4

# Bigger videos: start a chunked upload, send parts, then complete it
curl -X POST "https://api.beisanytime.com/api/admin/albums/<album-id>/uploads" \
  -H "Content-Type: application/json" -H "Authorization: Bearer <admin-token>" \
  -d '{"name":"Purim-Clip.mp4"}'
# -> { uploadId, r2Key } then PUT each 25 MB part to
#    /api/admin/albums/<album-id>/uploads/part?key=<r2Key>&uploadId=<uploadId>&partNumber=<n>
# and POST { key, uploadId, parts } to /api/admin/albums/<album-id>/uploads/complete
curl "https://api.beisanytime.com/api/admin/albums/<album-id>/views" \
  -H "Authorization: Bearer <admin-token>"
```

## Still open

- Comment and like writes are not rate limited.
- Album unlock runs PBKDF2 with 100k iterations, which can exceed the free Workers
  CPU limit; run the worker on a paid plan or lower `ALBUM_PBKDF2_ITERATIONS`.
- The legacy `beis-anytime-api` worker is still queried for old shiurim; retire it once
  the library is fully in R2.
