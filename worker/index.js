 /**
 * Beis Anytime — the single API worker.
 *
 * Deployed as `beis-api` (https://beis-api.beisanytime.workers.dev) and served to
 * the site and the apps at https://api.beisanytime.com.
 *
 * Routes
 *   Library / media  GET  /api/all-shiurim
 *                    GET  /api/shiurim/id/:id
 *                    GET  /api/video-proxy?key=...
 *                    PUT  /api/upload-proxy?key=...
 *   Admin            POST /api/admin/prepare-upload | upload-part | complete-upload | abort-upload
 *                    GET  /api/admin/shiurim | upload-logs
 *                    DELETE /api/admin/shiurim/:id
 *                    POST /api/admin/refresh-thumbnails | cleanup-malformed-thumbnails
 *                    GET  /api/debug-r2
 *   Social           GET|POST /api/views/:id, POST /api/views/increment
 *                    GET|POST /api/likes/:id
 *                    GET|POST /api/comments/:id, DELETE /api/comments/:id/:commentId
 *                    GET|PUT  /api/users/:email
 *                    POST /api/ban
 *   Community feed   GET|POST /api/posts, DELETE /api/posts/:id
 *   Albums           GET  /api/albums | /api/albums/:id | /api/album-media
 *                    POST /api/albums/:id/unlock
 *                    GET|POST /api/admin/albums, PUT|DELETE /api/admin/albums/:id
 *                    PUT  /api/admin/albums/:id/photos
 *                    DELETE /api/admin/albums/:id/photos/:photoId
 *                    POST /api/admin/albums/:id/cover
 *                    GET  /api/admin/albums/:id/views
 *   Fallback         everything else is proxied to the legacy KV worker.
 *
 * Bindings
 *   NEW_VIDEO_BUCKET (R2)  ALBUM_BUCKET (R2)  DB (D1)
 *   VIEWS_KV  LIKES_KV  COMMENTS_KV  USERS_KV  BANS_KV  UPLOAD_LOGS_KV (KV)
 *
 * Secrets / vars
 *   ADMIN_EMAILS        comma-separated admin Google addresses (default joshuacalvert1@gmail.com)
 *   GOOGLE_CLIENT_ID    ID-token audience (defaults to the public web client id)
 *   ALLOWED_ORIGINS     comma-separated origins; unset keeps "*"
 *   R2_PUBLIC_URL       public R2 domain (default https://r2.beisanytime.com)
 *   ADMIN_API_KEY       optional secret accepted as X-Admin-Key for social admin actions
 *   ALBUM_TOKEN_SECRET  required for albums; signs unlock tokens and photo URLs
 *
 * Identity: callers prove who they are with a Google ID token in
 * `Authorization: Bearer <id_token>`. The token is verified here against Google's
 * JWKS (RS256, issuer, audience, expiry, verified email), so the email in it can be
 * trusted. X-User-Email is never trusted.
 *
 * Sessions: POST /api/session trades a verified Google token for an opaque token
 * (30 days) because Google ID tokens cannot be renewed silently. The same
 * Authorization header accepts either; sessions are stored as SHA-256 hashes.
 */

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const VALID_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const SIGNING_KEY_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

// The public OAuth client id shipped in the web app. Public by design, not a secret.
const DEFAULT_GOOGLE_CLIENT_ID =
  '248585696121-67ecvsoqhtbpc0b2qt5f486864p0uvnq.apps.googleusercontent.com';

const DEFAULT_ADMIN_EMAILS = ['joshuacalvert1@gmail.com'];

const OLD_WORKER_URL = 'https://beis-anytime-api.beisanytime.workers.dev';

const MAX_POST_LENGTH = 5000;
const MAX_COMMENT_LENGTH = 2000;
const MAX_DISPLAY_NAME_LENGTH = 80;

// --- Albums ------------------------------------------------------------------
// Album media live in their own R2 bucket under albums/<albumId>/, keeping the
// video filename convention. Metadata, membership and view reports live in D1.
// <img>/<video> tags cannot send Authorization, so media URLs carry a short-lived HMAC.
const ALBUM_KEY_PREFIX = 'albums/';
const ALBUM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const ALBUM_MEDIA_TTL_MS = 12 * 60 * 60 * 1000;
const ALBUM_UNLOCK_WINDOW_MS = 15 * 60 * 1000;
const ALBUM_UNLOCK_MAX_FAILURES = 10;
const ALBUM_PBKDF2_ITERATIONS = 100000;
const ALBUM_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALBUM_THUMB_MAX_BYTES = 1024 * 1024;
const ALBUM_THUMB_PREFIX = 'thumbs/';
// Videos over the Workers request-body limit go through the chunked upload routes,
// so the cap is a sane storage limit rather than a single-request limit.
const ALBUM_MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const ALBUM_ID_PATTERN = /^[a-z0-9-]{1,64}$/;
const ALBUM_MEDIA_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg'
};

const albumIsVideo = (contentType) => String(contentType || '').startsWith('video/');
const albumSizeLimit = (contentType) =>
  albumIsVideo(contentType) ? ALBUM_MAX_VIDEO_BYTES : ALBUM_MAX_IMAGE_BYTES;
const albumSizeLimitLabel = (contentType) =>
  albumIsVideo(contentType) ? 'Videos must be 2 GB or smaller' : 'Photos must be 20 MB or smaller';

// --- Google ID token verification -------------------------------------------

let cachedKeys = null;
let cachedKeysExpireAt = 0;

const base64UrlToBytes = (value) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const base64UrlToJson = (value) => JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));

const getAdminEmails = (env) => {
  const configured = String((env && env.ADMIN_EMAILS) || '');
  const emails = configured.split(',').map(email => email.trim().toLowerCase()).filter(Boolean);
  return emails.length ? emails : DEFAULT_ADMIN_EMAILS;
};

const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

// Admins appointed from the dashboard live in D1. The env allow-list (ADMIN_EMAILS)
// always keeps admin access and cannot be removed from the dashboard.
let adminSchemaReady = null;

const ensureAdminSchema = (env) => {
  if (!env || !env.DB) return Promise.resolve();
  if (!adminSchemaReady) {
    adminSchemaReady = (async () => {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS admins (
        email TEXT PRIMARY KEY,
        added_by TEXT,
        created_at TEXT NOT NULL
      )`).run();
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS shiur_metadata (
        id TEXT PRIMARY KEY,
        title TEXT,
        rabbi TEXT,
        date TEXT,
        description TEXT,
        tags TEXT,
        updated_by TEXT,
        updated_at TEXT NOT NULL
      )`).run();
    })().catch(error => {
      adminSchemaReady = null;
      throw error;
    });
  }
  return adminSchemaReady;
};

const isAdminEmail = async (email, env) => {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  if (getAdminEmails(env).includes(normalized)) return true;
  if (!env || !env.DB) return false;
  try {
    await ensureAdminSchema(env);
    const row = await env.DB.prepare('SELECT email FROM admins WHERE email = ?')
      .bind(normalized)
      .first();
    return !!row;
  } catch (error) {
    console.error('Unable to check appointed admins:', error);
    return false;
  }
};

// Constant-time-ish string compare so password checks do not leak length/prefix.
const timingSafeEqual = (a, b) => {
  const left = String(a ?? '');
  const right = String(b ?? '');
  let mismatch = left.length === right.length ? 0 : 1;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    mismatch |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return mismatch === 0;
};

const bearerToken = (request) => {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
};

const getSigningKeys = async () => {
  if (cachedKeys && Date.now() < cachedKeysExpireAt) return cachedKeys;
  const response = await fetch(GOOGLE_CERTS_URL, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Unable to fetch Google signing keys (HTTP ${response.status})`);
  const jwks = await response.json();
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new Error('Google signing keys response was empty');
  }
  cachedKeys = jwks.keys;
  cachedKeysExpireAt = Date.now() + SIGNING_KEY_TTL_MS;
  return cachedKeys;
};

/**
 * Verify a Google ID token and return its claims, or null when it is not valid.
 */
const verifyGoogleIdToken = async (token, audience) => {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = base64UrlToJson(parts[0]);
    if (!header || header.alg !== 'RS256' || !header.kid) return null;

    const keys = await getSigningKeys();
    const jwk = keys.find(key => key.kid === header.kid);
    if (!jwk) return null;

    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const signatureValid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!signatureValid) return null;

    const payload = base64UrlToJson(parts[1]);
    if (!payload) return null;

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS < now) return null;
    if (typeof payload.iat === 'number' && payload.iat - CLOCK_SKEW_SECONDS > now) return null;
    if (!VALID_ISSUERS.has(payload.iss)) return null;

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (audience && !audiences.includes(audience)) return null;

    if (!payload.email || payload.email_verified === false) return null;

    return payload;
  } catch (error) {
    console.error('Google ID token verification failed:', error);
    return null;
  }
};

// --- Worker sessions ---------------------------------------------------------
// A Google ID token only lives for about an hour, and browsers cannot renew one
// silently without a user gesture. After verifying a Google token the worker can
// hand out its own opaque session token, which the site stores and sends in the
// same Authorization header. That keeps admin access alive across the hourly token
// expiry; only a session that has itself expired needs a fresh Google sign-in.

const SESSION_PREFIX = 'sess_';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

let sessionSchemaReady = null;

const ensureSessionSchema = (env) => {
  if (!env || !env.DB) return Promise.resolve();
  if (!sessionSchemaReady) {
    sessionSchemaReady = (async () => {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        name TEXT,
        picture TEXT,
        created_at TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`).run();
    })().catch(error => {
      sessionSchemaReady = null;
      throw error;
    });
  }
  return sessionSchemaReady;
};

const sha256Hex = async (value) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

const randomSessionToken = () => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${SESSION_PREFIX}${encoded}`;
};

// Stores only a hash of the token, so a leaked D1 row cannot be replayed.
const createSession = async (claims, env) => {
  if (!env || !env.DB || !claims || !claims.email) return null;
  await ensureSessionSchema(env);
  const token = randomSessionToken();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, email, name, picture, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    await sha256Hex(token),
    String(claims.email).toLowerCase(),
    claims.name || '',
    claims.picture || '',
    new Date().toISOString(),
    expiresAt
  ).run();
  return { token, expiresAt };
};

const resolveSession = async (token, env) => {
  if (!env || !env.DB) return null;
  try {
    await ensureSessionSchema(env);
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      'SELECT email, name, picture, expires_at FROM sessions WHERE token_hash = ?'
    ).bind(tokenHash).first();
    if (!row) return null;
    if (Number(row.expires_at) <= Date.now()) {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
      return null;
    }
    return {
      email: row.email,
      name: row.name || row.email,
      picture: row.picture || ''
    };
  } catch (error) {
    console.error('Unable to resolve session:', error);
    return null;
  }
};

const revokeSession = async (token, env) => {
  if (!env || !env.DB) return;
  await ensureSessionSchema(env);
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .run();
};

// Both credential types arrive as `Authorization: Bearer ...`; the prefix says
// which verifier to use.
const resolveIdentity = async (token, env) => {
  if (!token) return null;
  if (token.startsWith(SESSION_PREFIX)) return await resolveSession(token, env);
  return await verifyGoogleIdToken(
    token,
    (env && env.GOOGLE_CLIENT_ID) || DEFAULT_GOOGLE_CLIENT_ID
  );
};

/**
 * Admin access for the library/upload routes: a verified admin Google identity.
 * Returns { ok: true, email, name } or { ok: false, status, error }.
 */
const authenticateAdmin = async (request, env) => {
  const token = bearerToken(request);
  const payload = token ? await resolveIdentity(token, env) : null;
  if (!payload) {
    return { ok: false, status: 401, error: 'Google sign-in required' };
  }

  const email = String(payload.email).toLowerCase();
  if (!(await isAdminEmail(email, env))) {
    return { ok: false, status: 403, error: 'This Google account is not an admin' };
  }

  return { ok: true, email, name: payload.name || email };
};

// --- Album helpers -----------------------------------------------------------
// Album tables are created on first use, the same way admins and sessions are.
let albumSchemaReady = null;

const ensureAlbumSchema = (env) => {
  if (!env || !env.DB) return Promise.resolve();
  if (!albumSchemaReady) {
    albumSchemaReady = (async () => {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS albums (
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
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS album_photos (
          id TEXT PRIMARY KEY,
          album_id TEXT NOT NULL,
          r2_key TEXT NOT NULL,
          thumb_key TEXT,
          filename TEXT NOT NULL,
          content_type TEXT NOT NULL DEFAULT 'image/jpeg',
          size INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          uploaded_by TEXT,
          created_at TEXT NOT NULL
        )`),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_album_photos_album ON album_photos (album_id, sort_order)'),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS album_views (
          id INTEGER PRIMARY KEY,
          album_id TEXT NOT NULL,
          email TEXT NOT NULL,
          name TEXT,
          first_viewed_at TEXT NOT NULL,
          last_viewed_at TEXT NOT NULL,
          view_count INTEGER NOT NULL DEFAULT 1
        )`),
        env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_album_views_person ON album_views (album_id, email)'),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS album_unlock_attempts (
          album_id TEXT NOT NULL,
          email TEXT NOT NULL,
          window_start INTEGER NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (album_id, email)
        )`)
      ]);

      // Databases created before banners or thumbnails existed need the columns added in place.
      try {
        const columns = await env.DB.prepare('PRAGMA table_info(albums)').all();
        const hasBanner = (columns.results || []).some(column => column.name === 'banner_photo_id');
        if (!hasBanner) {
          await env.DB.prepare('ALTER TABLE albums ADD COLUMN banner_photo_id TEXT').run();
        }
      } catch (error) {
        console.error('Unable to add albums.banner_photo_id:', error);
      }
      try {
        const columns = await env.DB.prepare('PRAGMA table_info(album_photos)').all();
        const hasThumb = (columns.results || []).some(column => column.name === 'thumb_key');
        if (!hasThumb) {
          await env.DB.prepare('ALTER TABLE album_photos ADD COLUMN thumb_key TEXT').run();
        }
      } catch (error) {
        console.error('Unable to add album_photos.thumb_key:', error);
      }
    })().catch(error => {
      albumSchemaReady = null;
      throw error;
    });
  }
  return albumSchemaReady;
};

const bytesToBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const bytesToBase64Url = (bytes) => bytesToBase64(bytes)
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');

const textToBase64Url = (text) => bytesToBase64Url(new TextEncoder().encode(text));

const base64UrlToText = (value) => new TextDecoder().decode(base64UrlToBytes(value));

// Album routes need this secret; without it album tokens and photo URLs are refused
// rather than signed with a predictable fallback.
const getAlbumSecret = (env) => {
  const secret = env && env.ALBUM_TOKEN_SECRET;
  return typeof secret === 'string' && secret.trim().length >= 16 ? secret.trim() : null;
};

const hmacBase64Url = async (secret, message) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToBase64Url(new Uint8Array(signature));
};

const deriveAlbumPassword = async (password, salt, iterations) => {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    256
  );
  return new Uint8Array(bits);
};

// Format: pbkdf2$<iterations>$<salt>$<hash>. Keeping the cost inside the value
// means the iteration count can be raised later without breaking old albums.
const hashAlbumPassword = async (password) => {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const derived = await deriveAlbumPassword(password, salt, ALBUM_PBKDF2_ITERATIONS);
  return `pbkdf2$${ALBUM_PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(derived)}`;
};

const verifyAlbumPassword = async (password, stored) => {
  if (typeof stored !== 'string' || !stored) return false;
  const [scheme, iterationsText, saltText, hashText] = stored.split('$');
  if (scheme !== 'pbkdf2') return false;
  const iterations = Number.parseInt(iterationsText, 10);
  if (!Number.isInteger(iterations) || iterations < 1000) return false;
  try {
    const derived = await deriveAlbumPassword(password, base64UrlToBytes(saltText), iterations);
    return timingSafeEqual(bytesToBase64(derived), hashText);
  } catch (error) {
    return false;
  }
};

const createAlbumToken = async (secret, albumId, email, passwordVersion) => {
  const payload = textToBase64Url(JSON.stringify({
    a: albumId,
    e: email,
    v: Number(passwordVersion) || 0,
    x: Date.now() + ALBUM_TOKEN_TTL_MS
  }));
  const signature = await hmacBase64Url(secret, `album-token:${payload}`);
  return `${payload}.${signature}`;
};

const readAlbumToken = async (secret, token, albumId, email) => {
  if (!token) return null;
  const [payload, signature] = String(token).split('.');
  if (!payload || !signature) return null;
  const expected = await hmacBase64Url(secret, `album-token:${payload}`);
  if (!timingSafeEqual(signature, expected)) return null;
  let claims;
  try { claims = JSON.parse(base64UrlToText(payload)); } catch (error) { return null; }
  if (!claims || claims.a !== albumId || claims.e !== email) return null;
  if (!Number.isFinite(Number(claims.x)) || Number(claims.x) <= Date.now()) return null;
  return claims;
};

// One expiry for the whole response, one signature per photo. `variant` selects a
// rendition ('' for the original, 'thumb' for the small preview stored at upload).
const albumMediaSigner = (secret, origin) => {
  const expiresAt = Date.now() + ALBUM_MEDIA_TTL_MS;
  return async (albumId, photoId, variant = '') => {
    const signature = await hmacBase64Url(secret, `album-media:${albumId}:${photoId}:${variant}:${expiresAt}`);
    const variantParam = variant ? `&v=${encodeURIComponent(variant)}` : '';
    return `${origin}/api/album-media?a=${encodeURIComponent(albumId)}&k=${encodeURIComponent(photoId)}&e=${expiresAt}&s=${signature}${variantParam}`;
  };
};

// <video> seeks with byte ranges, so turn a Range header into an R2 range.
const parseAlbumByteRange = (value, size) => {
  const match = String(value || '').match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end, length: end - start + 1 };
};

const sanitizeAlbumPhotoName = (value) => {
  const raw = String(value || '').split(/[\\/]/).pop().trim();
  const match = raw.match(/\.([A-Za-z0-9]+)$/);
  const ext = match ? match[1].toLowerCase() : '';
  const contentType = ALBUM_MEDIA_TYPES[ext];
  if (!contentType) return null;
  const stem = raw.slice(0, raw.length - ext.length - 1)
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80) || 'media';
  return { stem, ext, contentType, filename: `${stem}.${ext}` };
};

const slugifyAlbumTitle = (title) => String(title || '')
  .toLowerCase()
  .replace(/[^a-z0-9\s-]/g, '')
  .trim()
  .replace(/\s+/g, '-')
  .replace(/-{2,}/g, '-')
  .slice(0, 40)
  .replace(/^-+|-+$/g, '');

const albumRandomSuffix = () => {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
};

const getAlbumRow = async (env, albumId) => {
  await ensureAlbumSchema(env);
  return await env.DB.prepare('SELECT * FROM albums WHERE id = ?').bind(albumId).first();
};

// Keeps both files when two uploads share a name.
const nextAlbumPhotoKey = async (env, albumId, parsed) => {
  let filename = parsed.filename;
  let key = `${ALBUM_KEY_PREFIX}${albumId}/${filename}`;
  for (let suffix = 2; suffix <= 50; suffix += 1) {
    const clash = await env.DB.prepare('SELECT id FROM album_photos WHERE r2_key = ?').bind(key).first();
    if (!clash) break;
    filename = `${parsed.stem}-${suffix}.${parsed.ext}`;
    key = `${ALBUM_KEY_PREFIX}${albumId}/${filename}`;
  }
  return { filename, key };
};

const insertAlbumPhoto = async (env, { albumId, key, filename, contentType, size, uploadedBy }) => {
  const photoId = crypto.randomUUID();
  const nextOrder = await env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM album_photos WHERE album_id = ?'
  ).bind(albumId).first();
  await env.DB.prepare(
    `INSERT INTO album_photos (id, album_id, r2_key, filename, content_type, size, sort_order, uploaded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    photoId,
    albumId,
    key,
    filename,
    contentType,
    Number(size || 0),
    Number(nextOrder && nextOrder.next) || 1,
    uploadedBy || '',
    new Date().toISOString()
  ).run();

  // A video cannot be the album cover, so only the first photo becomes one.
  if (!albumIsVideo(contentType)) {
    await env.DB.prepare(
      'UPDATE albums SET cover_photo_id = ?, updated_at = ? WHERE id = ? AND cover_photo_id IS NULL'
    ).bind(photoId, new Date().toISOString(), albumId).run();
  }
  return photoId;
};

const listAlbumObjectKeys = async (env, albumId) => {
  const keys = [];
  let cursor;
  do {
    const page = await env.ALBUM_BUCKET.list({ prefix: `${ALBUM_KEY_PREFIX}${albumId}/`, cursor });
    (page.objects || []).forEach(object => keys.push(object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
};

const recordAlbumView = async (env, albumId, claims) => {
  const email = String(claims.email).toLowerCase();
  const name = claims.name || email;
  const now = new Date().toISOString();
  const existing = await env.DB.prepare(
    'SELECT id FROM album_views WHERE album_id = ? AND email = ?'
  ).bind(albumId, email).first();
  if (existing) {
    await env.DB.prepare(
      'UPDATE album_views SET last_viewed_at = ?, view_count = view_count + 1, name = ? WHERE id = ?'
    ).bind(now, name, existing.id).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO album_views (album_id, email, name, first_viewed_at, last_viewed_at, view_count)
       VALUES (?, ?, ?, ?, ?, 1)`
    ).bind(albumId, email, name, now, now).run();
  }
};

// Returns seconds to wait, or 0 when the caller may try a password.
const albumUnlockRetryAfter = async (env, albumId, email) => {
  const row = await env.DB.prepare(
    'SELECT window_start, failures FROM album_unlock_attempts WHERE album_id = ? AND email = ?'
  ).bind(albumId, email).first();
  if (!row) return 0;
  const elapsed = Date.now() - Number(row.window_start);
  if (elapsed > ALBUM_UNLOCK_WINDOW_MS) return 0;
  if (Number(row.failures) < ALBUM_UNLOCK_MAX_FAILURES) return 0;
  return Math.max(1, Math.ceil((ALBUM_UNLOCK_WINDOW_MS - elapsed) / 1000));
};

const recordAlbumUnlockFailure = async (env, albumId, email) => {
  const now = Date.now();
  const row = await env.DB.prepare(
    'SELECT window_start, failures FROM album_unlock_attempts WHERE album_id = ? AND email = ?'
  ).bind(albumId, email).first();
  const fresh = !row || now - Number(row.window_start) > ALBUM_UNLOCK_WINDOW_MS;
  const windowStart = fresh ? now : Number(row.window_start);
  const failures = fresh ? 1 : Number(row.failures) + 1;
  await env.DB.prepare(
    `INSERT INTO album_unlock_attempts (album_id, email, window_start, failures)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(album_id, email) DO UPDATE SET
       window_start = excluded.window_start,
       failures = excluded.failures`
  ).bind(albumId, email, windowStart, failures).run();
};

const clearAlbumUnlockFailures = async (env, albumId, email) => {
  await env.DB.prepare(
    'DELETE FROM album_unlock_attempts WHERE album_id = ? AND email = ?'
  ).bind(albumId, email).run();
};

// --- KV JSON helpers (social data) ------------------------------------------

const getKVJson = async (kv, key) => {
  const txt = await kv.get(key);
  if (!txt) return null;
  try { return JSON.parse(txt); } catch (e) { return null; }
};

const putKVJson = async (kv, key, val) => {
  await kv.put(key, JSON.stringify(val));
};

// --- Shiur metadata overrides (D1) ------------------------------------------
// The library itself is built from R2 filenames and the legacy KV worker, so edits
// (title, speaker, date, description, tags) are stored as an override keyed by shiur id
// and merged into every response that returns a shiur.

const parseTags = (value) => {
  if (Array.isArray(value)) return value.filter(tag => typeof tag === 'string');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(tag => typeof tag === 'string') : [];
  } catch (error) {
    return [];
  }
};

const mergeShiurOverride = (shiur, override) => {
  if (!shiur || !override) return shiur;
  const merged = { ...shiur };
  ['title', 'rabbi', 'date', 'description'].forEach(field => {
    if (typeof override[field] === 'string' && override[field].trim()) {
      merged[field] = override[field];
    }
  });
  const tags = parseTags(override.tags);
  if (tags.length) merged.tags = tags;
  merged.edited = true;
  return merged;
};

// Returns a Map of shiur id -> override row. Pass an id to load just one.
const getShiurOverrides = async (env, id) => {
  const overrides = new Map();
  if (!env || !env.DB) return overrides;
  try {
    await ensureAdminSchema(env);
    const statement = id
      ? env.DB.prepare('SELECT * FROM shiur_metadata WHERE id = ?').bind(String(id))
      : env.DB.prepare('SELECT * FROM shiur_metadata');
    const { results } = await statement.all();
    (results || []).forEach(row => overrides.set(String(row.id), row));
  } catch (error) {
    console.error('Unable to load shiur metadata:', error);
  }
  return overrides;
};

// Path segments arrive percent-encoded; KV keys are built from the decoded id so a
// GET and the matching POST (which sends the id in a JSON body) address the same key.
const decodePart = (value) => {
  try { return decodeURIComponent(value); } catch (e) { return value; }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // Configuration
    const R2_PUBLIC_BASE = env.R2_PUBLIC_URL || 'https://r2.beisanytime.com';

    // Set ALLOWED_ORIGINS (comma-separated) to lock the API to the real site.
    // Unset keeps the previous "*" behaviour so the existing deployment keeps working.
    const allowedOrigins = String(env.ALLOWED_ORIGINS || '')
      .split(',')
      .map(origin => origin.trim())
      .filter(Boolean);
    const requestOrigin = request.headers.get("Origin") || '';
    const allowOrigin = allowedOrigins.length === 0
      ? "*"
      : (allowedOrigins.includes(requestOrigin) ? requestOrigin : allowedOrigins[0]);

    const corsHeaders = {
      "Access-Control-Allow-Origin": allowOrigin,
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Range, Authorization, X-User-Email, X-Admin-Key, X-User-Name, X-Album-Token",
      // Every upload part is its own URL, so each one preflights. Letting browsers cache
      // the preflight removes an extra round trip before each 25 MB part.
      "Access-Control-Max-Age": "7200",
      "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, ETag, Content-Type",
    };

    if (method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // --- Helpers: JSON responses and complete bucket listing ---
    const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
    const json = jsonResponse;
    const noContent = () => new Response(null, { status: 204, headers: corsHeaders });

    // R2 returns at most 1000 keys per call; follow the cursor so big libraries are complete.
    const listAllKeys = async (prefix) => {
      const objects = [];
      let cursor;
      do {
        const page = await env.NEW_VIDEO_BUCKET.list(prefix ? { prefix, cursor } : { cursor });
        objects.push(...page.objects);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return objects;
    };

    // --- Identity: verified Google ID token, resolved once per request ---
    let identityPromise = null;
    const getIdentity = () => {
      if (!identityPromise) {
        identityPromise = (async () => {
          const token = bearerToken(request);
          return await resolveIdentity(token, env);
        })();
      }
      return identityPromise;
    };
    const getIdentityEmail = async () => {
      const claims = await getIdentity();
      return claims && claims.email ? String(claims.email).toLowerCase() : null;
    };
    // Social admin actions: a verified admin Google account, or the ADMIN_API_KEY secret.
    const isAdminRequest = async () => {
      const email = await getIdentityEmail();
      if (email && await isAdminEmail(email, env)) return true;
      const expectedKey = env.ADMIN_API_KEY;
      return !!(expectedKey && timingSafeEqual(request.headers.get('X-Admin-Key') || '', expectedKey));
    };

    // --- Helper: Verify a verified admin Google identity ---
    const verifyAdminAccess = async (request) => {
      const result = await authenticateAdmin(request, env);
      if (!result.ok) {
        console.error(`Admin request rejected: ${result.error}`);
        return false;
      }
      return true;
    };

    // --- Helper: Log upload to KV ---
    const logUpload = async (env, userEmail, userName, filename, type) => {
      try {
        if (!env.UPLOAD_LOGS_KV) return;
        const timestamp = new Date().toISOString();
        const key = `upload:${Date.now()}:${filename}`;
        const entry = { timestamp, email: userEmail, name: userName, filename, type };
        await env.UPLOAD_LOGS_KV.put(key, JSON.stringify(entry), {
          expirationTtl: 60 * 60 * 24 * 365 // 1 year retention
        });
        console.log(`Upload logged: ${userName} (${userEmail}) uploaded ${filename}`);
      } catch (err) {
        console.error('Failed to log upload:', err);
      }
    };

    // --- Utility: Parse filename to Metadata ---
    const parseFilename = (filename) => {
      const cleanName = filename.replace(/\.(mp4|mov|m4a|mp3)$/i, '');
      const base = `${url.origin}/api/video-proxy?key=`;

      // Helper to build URLs using the proxy
      const getProxyUrl = (key) => `${base}${encodeURIComponent(key)}`;

      // Try OLD format first: split by " - " (space dash space)
      const oldParts = cleanName.split(' - ');
      if (oldParts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(oldParts[0].trim())) {
        const date = oldParts[0].trim();
        const rabbi = oldParts[1].trim().replace(/_/g, ' ');
        const title = oldParts.slice(2).join(' - ').trim().replace(/_/g, ' ');
        return {
          id: filename,
          title: title,
          rabbi: rabbi,
          date: date,
          thumbnailUrl: getProxyUrl(`thumbnails/${cleanName}.jpg`),
          playbackUrl: getProxyUrl(filename),
          source: 'r2'
        };
      }

      // Try NEW format: YYYY-MM-DD-Rabbi-Title (date is first 10 chars)
      const dateMatch = cleanName.match(/^(\d{4}-\d{2}-\d{2})-(.+)$/);
      if (dateMatch) {
        const date = dateMatch[1];
        const rest = dateMatch[2];
        const firstDash = rest.indexOf('-');
        let rabbi, title;
        if (firstDash !== -1) {
          rabbi = rest.substring(0, firstDash).replace(/_/g, ' ');
          title = rest.substring(firstDash + 1).replace(/_/g, ' ');
        } else {
          rabbi = 'guests';
          title = rest.replace(/_/g, ' ');
        }
        return {
          id: filename,
          title: title,
          rabbi: rabbi,
          date: date,
          thumbnailUrl: getProxyUrl(`thumbnails/${cleanName}.jpg`),
          playbackUrl: getProxyUrl(filename),
          source: 'r2'
        };
      }

      // Fallback: return basic info so the video still shows
      return {
        id: filename,
        title: cleanName.replace(/[-_]/g, ' '),
        rabbi: 'guests',
        date: new Date().toISOString().split('T')[0],
        thumbnailUrl: getProxyUrl(`thumbnails/${cleanName}.jpg`),
        playbackUrl: getProxyUrl(filename),
        source: 'r2'
      };
    };

    // ============================================================
    // SOCIAL: views, likes, comments, display names, bans
    // ============================================================
    const parts = path.replace(/\/+$/, '').split('/').filter(Boolean);
    const isApi = parts[0] === 'api';

    // --- Views ---
    // GET /api/views/:id  |  POST /api/views/increment { id }
    if (isApi && parts[1] === 'views') {
      if (!env.VIEWS_KV) return json({ error: 'VIEWS_KV is not bound' }, 500);

      if (method === 'POST' && parts[2] === 'increment') {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'Invalid JSON' }, 400); }
        const id = body && body.id;
        if (!id) return json({ error: 'Missing id' }, 400);
        const key = String(id);
        const prev = await env.VIEWS_KV.get(key) || '0';
        const next = String((parseInt(prev, 10) || 0) + 1);
        await env.VIEWS_KV.put(key, next);
        return json({ count: parseInt(next, 10) });
      }

      if (method === 'GET' && parts[2] && parts[2] !== 'increment') {
        const val = await env.VIEWS_KV.get(decodePart(parts[2])) || '0';
        return json({ count: parseInt(val, 10) });
      }

      return json({ error: 'Not found' }, 404);
    }

    // --- Likes ---
    if (isApi && parts[1] === 'likes') {
      if (!env.LIKES_KV) return json({ error: 'LIKES_KV is not bound' }, 500);
      const id = parts[2] ? decodePart(parts[2]) : '';
      if (!id) return json({ error: 'Missing id' }, 400);
      const key = `likes:${id}`;

      if (method === 'GET') {
        const data = await getKVJson(env.LIKES_KV, key) || { users: [] };
        const users = Array.isArray(data.users) ? data.users : [];
        const email = await getIdentityEmail();
        return json({ count: users.length, userLiked: !!(email && users.includes(email)) });
      }

      if (method === 'POST') {
        const email = await getIdentityEmail();
        if (!email) return json({ error: 'Google sign-in required' }, 401);
        const data = await getKVJson(env.LIKES_KV, key) || { users: [] };
        data.users = Array.isArray(data.users) ? data.users : [];
        const idx = data.users.indexOf(email);
        let userLiked;
        if (idx >= 0) {
          data.users.splice(idx, 1);
          userLiked = false;
        } else {
          data.users.push(email);
          userLiked = true;
        }
        await putKVJson(env.LIKES_KV, key, data);
        return json({ count: data.users.length, userLiked });
      }

      return json({ error: 'Method not allowed' }, 405);
    }

    // --- Comments ---
    if (isApi && parts[1] === 'comments') {
      if (!env.COMMENTS_KV) return json({ error: 'COMMENTS_KV is not bound' }, 500);
      const id = parts[2] ? decodePart(parts[2]) : '';
      const commentId = parts[3] ? decodePart(parts[3]) : '';
      if (!id) return json({ error: 'Missing id' }, 400);
      const key = `comments:${id}`;

      if (method === 'GET' && !commentId) {
        const data = await getKVJson(env.COMMENTS_KV, key) || { comments: [] };
        const comments = (data.comments || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        return json({ comments });
      }

      if (method === 'POST' && !commentId) {
        const claims = await getIdentity();
        if (!claims || !claims.email) return json({ error: 'Google sign-in required' }, 401);
        const email = String(claims.email).toLowerCase();

        if (env.BANS_KV) {
          const banned = await env.BANS_KV.get(`ban:${email}`);
          if (banned) return json({ error: 'You are banned from commenting' }, 403);
        }

        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'Invalid JSON' }, 400); }
        const text = body && body.text ? String(body.text).slice(0, MAX_COMMENT_LENGTH).trim() : '';
        if (!text) return json({ error: 'Empty comment' }, 400);

        const storedUser = env.USERS_KV ? (await getKVJson(env.USERS_KV, `user:${email}`) || {}) : {};
        const displayName = storedUser.displayName || claims.name || email;

        const comment = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          email,
          displayName,
          text,
          createdAt: new Date().toISOString()
        };
        const data = await getKVJson(env.COMMENTS_KV, key) || { comments: [] };
        data.comments = data.comments || [];
        data.comments.push(comment);
        await putKVJson(env.COMMENTS_KV, key, data);
        return json({ ok: true, comment });
      }

      if (method === 'DELETE' && commentId) {
        if (!(await isAdminRequest())) return json({ error: 'Admin only' }, 403);
        const data = await getKVJson(env.COMMENTS_KV, key) || { comments: [] };
        data.comments = (data.comments || []).filter(c => c.id !== commentId);
        await putKVJson(env.COMMENTS_KV, key, data);
        return noContent();
      }

      return json({ error: 'Method not allowed' }, 405);
    }

    // --- Display names ---
    // GET /api/users/:email  |  PUT /api/users/:email { displayName }
    if (isApi && parts[1] === 'users' && parts[2]) {
      if (!env.USERS_KV) return json({ error: 'USERS_KV is not bound' }, 500);
      const email = decodeURIComponent(parts[2]).toLowerCase();
      const key = `user:${email}`;

      if (method === 'GET') {
        const data = await getKVJson(env.USERS_KV, key) || {};
        return json(data);
      }

      if (method === 'PUT') {
        const callerEmail = await getIdentityEmail();
        if (!callerEmail) return json({ error: 'Google sign-in required' }, 401);
        if (callerEmail !== email && !(await isAdminRequest())) {
          return json({ error: 'Permission denied' }, 403);
        }
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'Invalid JSON' }, 400); }
        const displayName = body && body.displayName
          ? String(body.displayName).slice(0, MAX_DISPLAY_NAME_LENGTH).trim()
          : '';
        const prev = await getKVJson(env.USERS_KV, key) || {};
        prev.displayName = displayName;
        await putKVJson(env.USERS_KV, key, prev);
        return json({ ok: true });
      }

      return json({ error: 'Method not allowed' }, 405);
    }

    // --- Bans ---
    // POST /api/ban { email }
    if (isApi && parts[1] === 'ban' && method === 'POST') {
      if (!env.BANS_KV) return json({ error: 'BANS_KV is not bound' }, 500);
      if (!(await isAdminRequest())) return json({ error: 'Admin only' }, 403);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'Invalid JSON' }, 400); }
      const email = body && body.email ? String(body.email).trim().toLowerCase() : '';
      if (!email) return json({ error: 'Missing email' }, 400);
      await env.BANS_KV.put(`ban:${email}`, '1');
      return json({ ok: true });
    }

    // ============================================================
    // COMMUNITY FEED (D1)
    // ============================================================
    if (isApi && parts[1] === 'posts') {
      if (!env.DB) return json({ error: 'DB is not bound' }, 500);

      const requireAdmin = async () => {
        const claims = await getIdentity();
        if (!claims || !claims.email) return { ok: false, response: json({ error: 'Google sign-in required' }, 401) };
        const email = String(claims.email).toLowerCase();
        if (!(await isAdminEmail(email, env))) return { ok: false, response: json({ error: 'Not an admin account' }, 403) };
        return {
          ok: true,
          email,
          name: claims.name || email,
          picture: claims.picture || ''
        };
      };

      try {
        // GET /api/posts
        if (parts.length === 2 && method === 'GET') {
          const { results } = await env.DB.prepare(
            'SELECT * FROM posts ORDER BY created_at DESC LIMIT 50'
          ).all();
          return json(results);
        }

        // POST /api/posts
        if (parts.length === 2 && method === 'POST') {
          const identity = await requireAdmin();
          if (!identity.ok) return identity.response;

          let body;
          try { body = await request.json(); } catch (e) { return json({ error: 'Invalid JSON' }, 400); }
          const content = typeof body?.content === 'string' ? body.content.trim() : '';

          if (!content) return json({ error: 'Missing content' }, 400);
          if (content.length > MAX_POST_LENGTH) {
            return json({ error: `Post is too long (limit ${MAX_POST_LENGTH} characters)` }, 400);
          }

          await env.DB.prepare(
            `INSERT INTO posts (user_email, display_name, avatar_url, content)
             VALUES (?, ?, ?, ?)`
          ).bind(identity.email, identity.name, identity.picture, content).run();

          return json({ success: true });
        }

        // DELETE /api/posts/:id
        if (parts.length === 3 && method === 'DELETE') {
          const identity = await requireAdmin();
          if (!identity.ok) return identity.response;

          const id = Number.parseInt(parts[2], 10);
          if (!Number.isInteger(id) || id < 1) return json({ error: 'Invalid post id' }, 400);

          await env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(id).run();
          return json({ success: true });
        }

        return json({ error: 'Not found' }, 404);
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // ============================================================
    // ALBUMS: private photo albums (R2 bytes + D1 metadata)
    // ============================================================

    // --- Route: GET|HEAD /api/album-media ---
    // <img> tags cannot send an Authorization header, so album detail hands out
    // signed URLs. The signature binds the album, photo, rendition and expiry.
    if (path === "/api/album-media" && (method === "GET" || method === "HEAD")) {
      const secret = getAlbumSecret(env);
      if (!env.DB || !env.ALBUM_BUCKET || !secret) {
        return new Response("Album storage is not configured", { status: 500, headers: corsHeaders });
      }
      const albumId = url.searchParams.get("a") || '';
      const photoId = url.searchParams.get("k") || '';
      const expiresAt = Number(url.searchParams.get("e"));
      const signature = url.searchParams.get("s") || '';
      const variant = url.searchParams.get("v") || '';
      if (!ALBUM_ID_PATTERN.test(albumId) || !photoId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()
        || (variant !== '' && variant !== 'thumb')) {
        return new Response("Link expired", { status: 403, headers: corsHeaders });
      }
      const expected = await hmacBase64Url(secret, `album-media:${albumId}:${photoId}:${variant}:${expiresAt}`);
      if (!timingSafeEqual(signature, expected)) {
        return new Response("Invalid link", { status: 403, headers: corsHeaders });
      }
      try {
        await ensureAlbumSchema(env);
        const photo = await env.DB.prepare(
          'SELECT r2_key, thumb_key, content_type FROM album_photos WHERE id = ? AND album_id = ?'
        ).bind(photoId, albumId).first();
        if (!photo) return new Response("Not found", { status: 404, headers: corsHeaders });

        const useThumb = variant === 'thumb' && !!photo.thumb_key;
        const objectKey = useThumb ? photo.thumb_key : photo.r2_key;
        const contentType = useThumb ? 'image/jpeg' : (photo.content_type || 'image/jpeg');

        const rangeHeader = method === 'GET' ? request.headers.get('Range') : null;
        let meta = null;
        let range = null;
        if (rangeHeader) {
          meta = await env.ALBUM_BUCKET.head(objectKey);
          if (!meta) return new Response("Not found", { status: 404, headers: corsHeaders });
          range = parseAlbumByteRange(rangeHeader, Number(meta.size));
          if (!range) {
            return new Response("Range not satisfiable", {
              status: 416,
              headers: { ...corsHeaders, 'Content-Range': `bytes */${Number(meta.size)}` }
            });
          }
        }

        const object = await env.ALBUM_BUCKET.get(
          objectKey,
          range ? { range: { offset: range.start, length: range.length } } : undefined
        );
        if (!object) return new Response("Not found", { status: 404, headers: corsHeaders });
        const totalSize = meta ? Number(meta.size) : Number(object.size);
        const headers = new Headers(corsHeaders);
        headers.set("Content-Type", contentType);
        headers.set("Content-Length", String(range ? range.length : totalSize));
        headers.set("ETag", object.httpEtag);
        headers.set("Accept-Ranges", "bytes");
        if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${totalSize}`);
        // The URL is immutable for its signed lifetime, so the browser may reuse the
        // bytes (the grid preview and the lightbox share one URL instead of downloading twice).
        const maxAge = Math.max(60, Math.min(
          Math.floor((expiresAt - Date.now()) / 1000),
          Math.floor(ALBUM_MEDIA_TTL_MS / 1000)
        ));
        headers.set("Cache-Control", `private, max-age=${maxAge}`);
        headers.set("Content-Disposition", "inline");
        return new Response(method === "HEAD" ? null : object.body, {
          status: range ? 206 : 200,
          headers
        });
      } catch (error) {
        console.error('Unable to serve album photo:', error);
        return new Response("Unable to read photo", { status: 502, headers: corsHeaders });
      }
    }

    if (isApi && parts[1] === 'albums') {
      if (!env.DB || !env.ALBUM_BUCKET) return json({ error: 'Album storage is not configured' }, 500);
      const secret = getAlbumSecret(env);
      if (!secret) return json({ error: 'ALBUM_TOKEN_SECRET is not set on the worker' }, 500);
      await ensureAlbumSchema(env);

      // Albums are for signed-in members only, password or not.
      const claims = await getIdentity();
      if (!claims || !claims.email) return json({ error: 'Sign in required' }, 401);
      const viewerEmail = String(claims.email).toLowerCase();
      const viewerIsAdmin = await isAdminEmail(viewerEmail, env);
      const signPhoto = albumMediaSigner(secret, url.origin);

      // GET /api/albums — the album shelf.
      if (parts.length === 2 && method === 'GET') {
        const { results } = await env.DB.prepare(
          `SELECT a.*,
             (SELECT COUNT(*) FROM album_photos p WHERE p.album_id = a.id) AS photo_count
           FROM albums a ORDER BY a.created_at DESC`
        ).all();
        const albums = [];
        for (const row of results || []) {
          const locked = !!row.password_hash;
          // A locked album does not reveal its cover or banner until the password is entered.
          const canPreview = !locked || viewerIsAdmin;
          const coverUrl = canPreview && row.cover_photo_id
            ? await signPhoto(row.id, row.cover_photo_id)
            : null;
          // The card shows the album banner: the chosen banner, else the cover,
          // else the first item (so video-only albums still get a frame).
          let bannerPhotoId = null;
          let bannerContentType = '';
          let bannerThumbKey = '';
          if (canPreview) {
            for (const candidate of [row.banner_photo_id, row.cover_photo_id]) {
              if (!candidate) continue;
              const photo = await env.DB.prepare(
                'SELECT id, content_type, thumb_key FROM album_photos WHERE id = ? AND album_id = ?'
              ).bind(candidate, row.id).first();
              if (photo) { bannerPhotoId = photo.id; bannerContentType = photo.content_type || ''; bannerThumbKey = photo.thumb_key || ''; break; }
            }
            if (!bannerPhotoId) {
              const first = await env.DB.prepare(
                'SELECT id, content_type, thumb_key FROM album_photos WHERE album_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1'
              ).bind(row.id).first();
              if (first) { bannerPhotoId = first.id; bannerContentType = first.content_type || ''; bannerThumbKey = first.thumb_key || ''; }
            }
          }
          albums.push({
            id: row.id,
            title: row.title,
            description: row.description || '',
            locked,
            coverUrl,
            bannerPhotoId,
            bannerContentType,
            bannerUrl: bannerPhotoId ? await signPhoto(row.id, bannerPhotoId) : null,
            bannerThumbUrl: bannerPhotoId && bannerThumbKey ? await signPhoto(row.id, bannerPhotoId, 'thumb') : null,
            photoCount: Number(row.photo_count || 0),
            createdAt: row.created_at,
            updatedAt: row.updated_at
          });
        }
        return json({ albums });
      }

      const albumId = parts[2] ? decodePart(parts[2]) : '';
      if (!ALBUM_ID_PATTERN.test(albumId)) return json({ error: 'Album not found' }, 404);

      // GET /api/albums/:id — photos plus signed URLs. Records the viewer.
      if (parts.length === 3 && method === 'GET') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);
        const locked = !!album.password_hash;
        if (locked && !viewerIsAdmin) {
          const tokenClaims = await readAlbumToken(
            secret,
            request.headers.get('X-Album-Token') || '',
            albumId,
            viewerEmail
          );
          if (!tokenClaims || Number(tokenClaims.v) !== Number(album.password_version)) {
            return json({
              error: 'Album password required',
              locked: true,
              album: { id: album.id, title: album.title, description: album.description || '' }
            }, 403);
          }
        }

        const { results } = await env.DB.prepare(
          'SELECT * FROM album_photos WHERE album_id = ? ORDER BY sort_order ASC, created_at ASC'
        ).bind(albumId).all();
        const photos = [];
        for (const photo of results || []) {
          photos.push({
            id: photo.id,
            name: photo.filename,
            contentType: photo.content_type || '',
            url: await signPhoto(albumId, photo.id),
            thumbUrl: photo.thumb_key ? await signPhoto(albumId, photo.id, 'thumb') : null,
            createdAt: photo.created_at
          });
        }
        const isVideoItem = (photo) => String(photo.contentType || '').startsWith('video/');
        // Video items cannot be the cover, so it falls back to the first photo.
        const defaultCover = photos.find(photo => !isVideoItem(photo));
        const coverPhotoId = album.cover_photo_id || (defaultCover && defaultCover.id) || null;
        const coverMatch = coverPhotoId ? photos.find(photo => photo.id === coverPhotoId) : null;
        const coverUrl = coverMatch ? coverMatch.url : (coverPhotoId ? await signPhoto(albumId, coverPhotoId) : null);

        // The banner is the album hero: the chosen item, else the cover, else the
        // first item in the album. Photos and videos both work as banners.
        const bannerPhotoId = [album.banner_photo_id, coverPhotoId, photos[0] && photos[0].id]
          .find(candidate => candidate && photos.some(photo => photo.id === candidate)) || null;
        const bannerMatch = bannerPhotoId ? photos.find(photo => photo.id === bannerPhotoId) : null;

        // Admin previews would otherwise pad the viewer report they read.
        if (!viewerIsAdmin) {
          try {
            await recordAlbumView(env, albumId, claims);
          } catch (error) {
            console.error('Unable to record album view:', error);
          }
        }

        return json({
          album: {
            id: album.id,
            title: album.title,
            description: album.description || '',
            locked,
            coverPhotoId,
            coverUrl,
            bannerPhotoId,
            bannerSet: !!album.banner_photo_id,
            bannerUrl: bannerMatch ? bannerMatch.url : null,
            bannerThumbUrl: bannerMatch && bannerMatch.thumbUrl ? bannerMatch.thumbUrl : null,
            bannerContentType: bannerMatch ? bannerMatch.contentType : '',
            photos
          }
        });
      }

      // POST /api/albums/:id/unlock { password }
      if (parts.length === 4 && parts[3] === 'unlock' && method === 'POST') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);

        // Open albums (and admins) need no password.
        if (!album.password_hash || viewerIsAdmin) {
          return json({
            success: true,
            unlocked: true,
            albumToken: await createAlbumToken(secret, albumId, viewerEmail, album.password_version)
          });
        }

        const retryAfter = await albumUnlockRetryAfter(env, albumId, viewerEmail);
        if (retryAfter) {
          return new Response(JSON.stringify({ error: 'Too many incorrect passwords. Try again later.' }), {
            status: 429,
            headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) }
          });
        }

        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const password = typeof (body && body.password) === 'string' ? body.password : '';
        if (!password) return json({ error: 'Enter the album password' }, 400);

        if (!(await verifyAlbumPassword(password, album.password_hash))) {
          await recordAlbumUnlockFailure(env, albumId, viewerEmail);
          return json({ error: 'Incorrect password' }, 403);
        }

        await clearAlbumUnlockFailures(env, albumId, viewerEmail);
        return json({
          success: true,
          albumToken: await createAlbumToken(secret, albumId, viewerEmail, album.password_version),
          expiresAt: Date.now() + ALBUM_TOKEN_TTL_MS
        });
      }

      return json({ error: 'Not found' }, 404);
    }

    // --- Admin album routes ---
    if (isApi && parts[1] === 'admin' && parts[2] === 'albums') {
      if (!env.DB || !env.ALBUM_BUCKET) return json({ error: 'Album storage is not configured' }, 500);
      const secret = getAlbumSecret(env);
      if (!secret) return json({ error: 'ALBUM_TOKEN_SECRET is not set on the worker' }, 500);
      if (!(await verifyAdminAccess(request))) return json({ error: 'Unauthorized' }, 401);
      await ensureAlbumSchema(env);
      const adminEmail = await getIdentityEmail();
      const signPhoto = albumMediaSigner(secret, url.origin);

      // GET /api/admin/albums
      if (parts.length === 3 && method === 'GET') {
        const { results } = await env.DB.prepare(
          `SELECT a.*,
             (SELECT COUNT(*) FROM album_photos p WHERE p.album_id = a.id) AS photo_count,
             (SELECT COUNT(*) FROM album_views v WHERE v.album_id = a.id) AS viewer_count
           FROM albums a ORDER BY a.created_at DESC`
        ).all();
        const albums = [];
        for (const row of results || []) {
          albums.push({
            id: row.id,
            title: row.title,
            description: row.description || '',
            locked: !!row.password_hash,
            coverPhotoId: row.cover_photo_id || null,
            coverUrl: row.cover_photo_id ? await signPhoto(row.id, row.cover_photo_id) : null,
            photoCount: Number(row.photo_count || 0),
            viewerCount: Number(row.viewer_count || 0),
            createdAt: row.created_at,
            updatedAt: row.updated_at
          });
        }
        return json({ albums });
      }

      // POST /api/admin/albums { title, description, password }
      if (parts.length === 3 && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 120) : '';
        if (!title) return json({ error: 'An album title is required' }, 400);
        const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 2000) : '';
        const password = typeof body?.password === 'string' ? body.password.trim() : '';
        if (password && password.length < 4) return json({ error: 'Album passwords need at least 4 characters' }, 400);
        if (password.length > 200) return json({ error: 'That password is too long' }, 400);

        const base = slugifyAlbumTitle(title) || 'album';
        let albumId = `${base}-${albumRandomSuffix()}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const clash = await env.DB.prepare('SELECT id FROM albums WHERE id = ?').bind(albumId).first();
          if (!clash) break;
          albumId = `${base}-${albumRandomSuffix()}`;
        }

        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO albums (id, title, description, cover_photo_id, password_hash, password_version, created_by, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 1, ?, ?, ?)`
        ).bind(
          albumId,
          title,
          description,
          password ? await hashAlbumPassword(password) : null,
          adminEmail || '',
          now,
          now
        ).run();

        return json({ success: true, album: { id: albumId, title, description, locked: !!password } }, 201);
      }

      const albumId = parts[3] ? decodePart(parts[3]) : '';
      if (!ALBUM_ID_PATTERN.test(albumId)) return json({ error: 'Album not found' }, 404);

      // PUT /api/admin/albums/:id { title, description, password, coverPhotoId }
      if (parts.length === 4 && method === 'PUT') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }

        const fields = [];
        const params = [];

        if (typeof body?.title === 'string') {
          const title = body.title.trim().slice(0, 120);
          if (!title) return json({ error: 'An album title is required' }, 400);
          fields.push('title = ?');
          params.push(title);
        }
        if (typeof body?.description === 'string') {
          fields.push('description = ?');
          params.push(body.description.trim().slice(0, 2000));
        }
        if (typeof body?.password === 'string') {
          const password = body.password.trim();
          if (password && password.length < 4) return json({ error: 'Album passwords need at least 4 characters' }, 400);
          if (password.length > 200) return json({ error: 'That password is too long' }, 400);
          // Bumping the version invalidates every outstanding unlock token.
          fields.push('password_hash = ?', 'password_version = password_version + 1');
          params.push(password ? await hashAlbumPassword(password) : null);
        }
        if (body && Object.prototype.hasOwnProperty.call(body, 'coverPhotoId')) {
          const coverPhotoId = body.coverPhotoId ? String(body.coverPhotoId) : null;
          if (coverPhotoId) {
            const photo = await env.DB.prepare(
              'SELECT id, content_type FROM album_photos WHERE id = ? AND album_id = ?'
            ).bind(coverPhotoId, albumId).first();
            if (!photo) return json({ error: 'That item is not in this album' }, 400);
            if (albumIsVideo(photo.content_type)) return json({ error: 'Choose a photo to use as the cover' }, 400);
          }
          fields.push('cover_photo_id = ?');
          params.push(coverPhotoId);
        }
        if (!fields.length) return json({ error: 'Nothing to update' }, 400);

        fields.push('updated_at = ?');
        params.push(new Date().toISOString());
        params.push(albumId);
        await env.DB.prepare(`UPDATE albums SET ${fields.join(', ')} WHERE id = ?`).bind(...params).run();
        return json({ success: true });
      }

      // DELETE /api/admin/albums/:id — removes the album, its rows and its objects.
      if (parts.length === 4 && method === 'DELETE') {
        const keys = await listAlbumObjectKeys(env, albumId);
        for (let i = 0; i < keys.length; i += 1000) {
          await env.ALBUM_BUCKET.delete(keys.slice(i, i + 1000));
        }
        await env.DB.batch([
          env.DB.prepare('DELETE FROM album_photos WHERE album_id = ?').bind(albumId),
          env.DB.prepare('DELETE FROM album_views WHERE album_id = ?').bind(albumId),
          env.DB.prepare('DELETE FROM album_unlock_attempts WHERE album_id = ?').bind(albumId),
          env.DB.prepare('DELETE FROM albums WHERE id = ?').bind(albumId)
        ]);
        return json({ success: true, deletedPhotos: keys.length });
      }

      // POST /api/admin/albums/:id/cover { photoId }
      if (parts.length === 5 && parts[4] === 'cover' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const photoId = body && body.photoId ? String(body.photoId) : '';
        const photo = await env.DB.prepare(
          'SELECT id, content_type FROM album_photos WHERE id = ? AND album_id = ?'
        ).bind(photoId, albumId).first();
        if (!photo) return json({ error: 'Item not found in this album' }, 404);
        if (albumIsVideo(photo.content_type)) return json({ error: 'Choose a photo to use as the cover' }, 400);
        await env.DB.prepare('UPDATE albums SET cover_photo_id = ?, updated_at = ? WHERE id = ?')
          .bind(photoId, new Date().toISOString(), albumId).run();
        return json({ success: true });
      }

      // POST /api/admin/albums/:id/banner { photoId } — hero image; photos and videos both fit.
      if (parts.length === 5 && parts[4] === 'banner' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const photoId = body && body.photoId ? String(body.photoId) : '';
        if (!photoId) {
          await env.DB.prepare('UPDATE albums SET banner_photo_id = NULL, updated_at = ? WHERE id = ?')
            .bind(new Date().toISOString(), albumId).run();
          return json({ success: true, bannerPhotoId: null });
        }
        const photo = await env.DB.prepare(
          'SELECT id FROM album_photos WHERE id = ? AND album_id = ?'
        ).bind(photoId, albumId).first();
        if (!photo) return json({ error: 'Item not found in this album' }, 404);
        await env.DB.prepare('UPDATE albums SET banner_photo_id = ?, updated_at = ? WHERE id = ?')
          .bind(photoId, new Date().toISOString(), albumId).run();
        return json({ success: true, bannerPhotoId: photoId });
      }

      // PUT /api/admin/albums/:id/photos?name=<file name> — raw image or video body.
      if (parts.length === 5 && parts[4] === 'photos' && method === 'PUT') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);

        const parsed = sanitizeAlbumPhotoName(url.searchParams.get('name'));
        if (!parsed) {
          return json({ error: 'Upload a JPG, PNG, WebP, GIF, MP4, M4V, MOV, WebM or OGV file' }, 415);
        }

        const maxBytes = albumSizeLimit(parsed.contentType);
        const tooLarge = albumSizeLimitLabel(parsed.contentType);
        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > maxBytes) {
          return json({ error: tooLarge }, 413);
        }
        let declaredType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        // Some browsers and cameras report image/jpg for a .jpg file, and video
        // containers are often reported with a neighbouring MIME type.
        if (declaredType === 'image/jpg') declaredType = 'image/jpeg';
        const declaredFamily = declaredType.split('/')[0];
        const parsedFamily = parsed.contentType.split('/')[0];
        const typeMatches = !declaredType
          || declaredType === 'application/octet-stream'
          || declaredType === parsed.contentType
          || declaredFamily === parsedFamily;
        if (!typeMatches) {
          return json({ error: 'The file type does not match the file extension' }, 415);
        }

        const { filename, key } = await nextAlbumPhotoKey(env, albumId, parsed);

        const object = await env.ALBUM_BUCKET.put(key, request.body, {
          httpMetadata: { contentType: parsed.contentType }
        });
        if (Number(object.size) > maxBytes) {
          await env.ALBUM_BUCKET.delete(key);
          return json({ error: tooLarge }, 413);
        }

        const photoId = await insertAlbumPhoto(env, {
          albumId,
          key,
          filename,
          contentType: parsed.contentType,
          size: Number(object.size || 0),
          uploadedBy: adminEmail
        });

        return json({
          success: true,
          photo: {
            id: photoId,
            name: filename,
            contentType: parsed.contentType,
            url: await signPhoto(albumId, photoId)
          }
        }, 201);
      }

      // POST /api/admin/albums/:id/uploads { name } — start a chunked video upload
      // so files over the Workers 100 MB request-body limit can still be stored.
      if (parts.length === 5 && parts[4] === 'uploads' && method === 'POST') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const parsed = sanitizeAlbumPhotoName(body && body.name);
        if (!parsed) {
          return json({ error: 'Upload a JPG, PNG, WebP, GIF, MP4, M4V, MOV, WebM or OGV file' }, 415);
        }
        if (!albumIsVideo(parsed.contentType)) {
          return json({ error: 'Chunked uploads are for videos; photos are sent directly' }, 400);
        }

        const { filename, key } = await nextAlbumPhotoKey(env, albumId, parsed);
        const multipart = await env.ALBUM_BUCKET.createMultipartUpload(key, {
          httpMetadata: { contentType: parsed.contentType }
        });
        return json({
          success: true,
          uploadId: multipart.uploadId,
          r2Key: key,
          filename,
          contentType: parsed.contentType
        }, 201);
      }

      // PUT /api/admin/albums/:id/uploads/part?key=…&uploadId=…&partNumber=…
      if (parts.length === 6 && parts[4] === 'uploads' && parts[5] === 'part' && method === 'PUT') {
        const key = url.searchParams.get('key') || '';
        const uploadId = url.searchParams.get('uploadId') || '';
        const partNumber = Number.parseInt(url.searchParams.get('partNumber'), 10);
        if (!key.startsWith(`${ALBUM_KEY_PREFIX}${albumId}/`) || !uploadId || !Number.isInteger(partNumber) || partNumber < 1) {
          return json({ error: 'Missing or invalid key, uploadId, or partNumber' }, 400);
        }
        try {
          const multipart = env.ALBUM_BUCKET.resumeMultipartUpload(key, uploadId);
          const part = await multipart.uploadPart(partNumber, request.body);
          return json({ partNumber: part.partNumber, etag: part.etag });
        } catch (error) {
          return json({ error: error.message }, 500);
        }
      }

      // POST /api/admin/albums/:id/uploads/complete { key, uploadId, parts }
      if (parts.length === 6 && parts[4] === 'uploads' && parts[5] === 'complete' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const key = typeof body?.key === 'string' ? body.key : '';
        const uploadId = typeof body?.uploadId === 'string' ? body.uploadId : '';
        const parts = Array.isArray(body?.parts) ? body.parts : [];
        if (!key.startsWith(`${ALBUM_KEY_PREFIX}${albumId}/`) || !uploadId || !parts.length) {
          return json({ error: 'Missing key, uploadId, or parts' }, 400);
        }

        const normalizedParts = parts
          .map(part => ({ partNumber: Number(part.partNumber), etag: String(part.etag || '') }))
          .filter(part => Number.isInteger(part.partNumber) && part.partNumber > 0 && part.etag)
          .sort((a, b) => a.partNumber - b.partNumber);
        if (normalizedParts.length !== parts.length
          || normalizedParts.some((part, index) => index > 0 && part.partNumber === normalizedParts[index - 1].partNumber)) {
          return json({ error: 'Invalid or duplicate multipart parts' }, 400);
        }

        try {
          const multipart = env.ALBUM_BUCKET.resumeMultipartUpload(key, uploadId);
          await multipart.complete(normalizedParts);
          const head = await env.ALBUM_BUCKET.head(key);
          if (!head) return json({ error: 'Uploaded file not found' }, 500);
          if (Number(head.size) > ALBUM_MAX_VIDEO_BYTES) {
            await env.ALBUM_BUCKET.delete(key);
            return json({ error: albumSizeLimitLabel('video/mp4') }, 413);
          }

          const filename = key.split('/').pop();
          const parsed = sanitizeAlbumPhotoName(filename);
          const contentType = (parsed && parsed.contentType) || 'video/mp4';
          const photoId = await insertAlbumPhoto(env, {
            albumId,
            key,
            filename,
            contentType,
            size: Number(head.size || 0),
            uploadedBy: adminEmail
          });
          return json({
            success: true,
            photo: { id: photoId, name: filename, contentType, url: await signPhoto(albumId, photoId) }
          }, 201);
        } catch (error) {
          return json({ error: error.message }, 500);
        }
      }

      // PUT /api/admin/albums/:id/photos/:photoId/thumbnail — small JPEG preview made
      // in the browser at upload. Grids load these instead of the full original.
      if (parts.length === 7 && parts[4] === 'photos' && parts[6] === 'thumbnail' && method === 'PUT') {
        const photoId = decodePart(parts[5]);
        const photo = await env.DB.prepare(
          'SELECT id, r2_key, thumb_key FROM album_photos WHERE id = ? AND album_id = ?'
        ).bind(photoId, albumId).first();
        if (!photo) return json({ error: 'Photo not found' }, 404);

        const declaredType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        if (declaredType && declaredType !== 'image/jpeg') {
          return json({ error: 'Thumbnail must be a JPEG' }, 415);
        }
        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > ALBUM_THUMB_MAX_BYTES) {
          return json({ error: 'Thumbnail is too large' }, 413);
        }
        const bytes = await request.arrayBuffer();
        if (!bytes.byteLength || bytes.byteLength > ALBUM_THUMB_MAX_BYTES) {
          return json({ error: 'Thumbnail is empty or too large' }, 413);
        }

        const thumbKey = `${ALBUM_KEY_PREFIX}${albumId}/${ALBUM_THUMB_PREFIX}${photoId}.jpg`;
        await env.ALBUM_BUCKET.put(thumbKey, bytes, {
          httpMetadata: { contentType: 'image/jpeg' }
        });
        await env.DB.prepare(
          'UPDATE album_photos SET thumb_key = ? WHERE id = ? AND album_id = ?'
        ).bind(thumbKey, photoId, albumId).run();
        if (photo.thumb_key && photo.thumb_key !== thumbKey) {
          await env.ALBUM_BUCKET.delete(photo.thumb_key);
        }
        return json({ success: true, thumbUrl: await signPhoto(albumId, photoId, 'thumb') });
      }

      // POST /api/admin/albums/:id/uploads/abort { key, uploadId }
      if (parts.length === 6 && parts[4] === 'uploads' && parts[5] === 'abort' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (error) { return json({ error: 'Invalid JSON' }, 400); }
        const key = typeof body?.key === 'string' ? body.key : '';
        const uploadId = typeof body?.uploadId === 'string' ? body.uploadId : '';
        if (!key.startsWith(`${ALBUM_KEY_PREFIX}${albumId}/`) || !uploadId) {
          return json({ error: 'Missing key or uploadId' }, 400);
        }
        try {
          await env.ALBUM_BUCKET.resumeMultipartUpload(key, uploadId).abort();
          return json({ success: true });
        } catch (error) {
          return json({ error: error.message }, 500);
        }
      }

      // DELETE /api/admin/albums/:id/photos/:photoId
      if (parts.length === 6 && parts[4] === 'photos' && method === 'DELETE') {
        const photoId = decodePart(parts[5]);
        const photo = await env.DB.prepare(
          'SELECT id, r2_key, thumb_key FROM album_photos WHERE id = ? AND album_id = ?'
        ).bind(photoId, albumId).first();
        if (!photo) return json({ error: 'Photo not found' }, 404);

        await env.ALBUM_BUCKET.delete(photo.r2_key);
        if (photo.thumb_key) await env.ALBUM_BUCKET.delete(photo.thumb_key);
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('DELETE FROM album_photos WHERE id = ?').bind(photoId),
          env.DB.prepare('UPDATE albums SET cover_photo_id = NULL, updated_at = ? WHERE id = ? AND cover_photo_id = ?').bind(now, albumId, photoId),
          env.DB.prepare('UPDATE albums SET banner_photo_id = NULL, updated_at = ? WHERE id = ? AND banner_photo_id = ?').bind(now, albumId, photoId)
        ]);
        return json({ success: true });
      }

      // GET /api/admin/albums/:id/views
      if (parts.length === 5 && parts[4] === 'views' && method === 'GET') {
        const album = await getAlbumRow(env, albumId);
        if (!album) return json({ error: 'Album not found' }, 404);
        const { results } = await env.DB.prepare(
          `SELECT email, name, first_viewed_at, last_viewed_at, view_count
           FROM album_views WHERE album_id = ? ORDER BY last_viewed_at DESC`
        ).bind(albumId).all();
        return json({
          album: { id: album.id, title: album.title },
          viewers: (results || []).map(row => ({
            email: row.email,
            name: row.name || row.email,
            firstViewedAt: row.first_viewed_at,
            lastViewedAt: row.last_viewed_at,
            viewCount: Number(row.view_count || 0)
          }))
        });
      }

      return json({ error: 'Not found' }, 404);
    }

    // ============================================================
    // LIBRARY: media, metadata, admin, uploads
    // ============================================================

    // --- Route: GET /api/video-proxy?key=... ---
    // Serves files (videos/thumbnails) directly via the worker's binding.
    if (path === "/api/video-proxy" && (method === "GET" || method === "HEAD")) {
      const key = url.searchParams.get("key");
      if (!key) return new Response("Missing key", { status: 400, headers: corsHeaders });

      const range = request.headers.get("Range");
      let obj;
      try {
        // R2 understands the browser's Range header, including suffix ranges.
        obj = await env.NEW_VIDEO_BUCKET.get(key, range ? { range: request.headers } : undefined);
      } catch (error) {
        return jsonResponse({ error: "Unable to read media" }, 502);
      }
      if (!obj) return new Response("Not found", { status: 404, headers: corsHeaders });

      const headers = new Headers(corsHeaders);
      obj.writeHttpMetadata(headers);
      if (/^thumbnails\//i.test(key)) {
        headers.set("Content-Type", "image/jpeg");
      } else if (/\.mp4$/i.test(key)) {
        headers.set("Content-Type", "video/mp4");
      } else if (/\.mov$/i.test(key)) {
        headers.set("Content-Type", "video/quicktime");
      } else if (/\.(m4a|mp3)$/i.test(key)) {
        headers.set("Content-Type", "audio/mpeg");
      }
      headers.set("ETag", obj.httpEtag);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", "public, max-age=31536000, immutable");

      if (obj.range) {
        const rangeOffset = obj.range.offset ?? Math.max(0, obj.size - obj.range.length);
        const rangeLength = obj.range.length ?? obj.size;
        headers.set("Content-Range", `bytes ${rangeOffset}-${rangeOffset + rangeLength - 1}/${obj.size}`);
        headers.set("Content-Length", String(rangeLength));
      } else {
        headers.set("Content-Length", String(obj.size));
      }

      // HEAD must expose the same metadata as GET without consuming a body.
      return new Response(method === "HEAD" ? null : obj.body, {
        status: obj.range ? 206 : 200,
        headers
      });
    }

    // --- Route: GET /api/debug-r2 ---
    if (path === "/api/debug-r2" && method === "GET") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const objects = await listAllKeys();
      return jsonResponse({ objects });
    }

    // --- Route: POST /api/admin/refresh-thumbnails ---
    if (path === "/api/admin/refresh-thumbnails" && method === "POST") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const userEmail = await getIdentityEmail();
      if (!userEmail) return jsonResponse({ error: 'Google sign-in required' }, 401);
      try {
        const body = await request.json();
        const { key, thumbnail } = body || {};
        if (!key || !thumbnail || !/^data:image\/jpeg;base64,/.test(thumbnail)) {
          return jsonResponse({ error: "Missing video key or JPEG thumbnail" }, 400);
        }
        const base64 = thumbnail.substring("data:image/jpeg;base64,".length);
        const binary = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        const videoKey = key.replace(/^thumbnails\//i, '');
        if (/^thumbnails\//i.test(key) || !/\.(mp4|mov|m4v)$/i.test(videoKey)) {
          return jsonResponse({ error: "Expected a video object key" }, 400);
        }
        const thumbKey = `thumbnails/${videoKey.replace(/\.[^.]+$/, '.jpg')}`;
        await env.NEW_VIDEO_BUCKET.put(thumbKey, binary, { httpMetadata: { contentType: "image/jpeg" } });
        return jsonResponse({ success: true, key, thumbnailKey: thumbKey });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: POST /api/admin/cleanup-malformed-thumbnails ---
    if (path === "/api/admin/cleanup-malformed-thumbnails" && method === "POST") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const userEmail = await getIdentityEmail();
      if (!userEmail) return jsonResponse({ error: 'Google sign-in required' }, 401);
      const objects = await listAllKeys("thumbnails/");
      const malformed = objects.filter(object => /\.(mp4|mov|m4v)$/i.test(object.key));
      await Promise.all(malformed.map(object => env.NEW_VIDEO_BUCKET.delete(object.key)));
      return jsonResponse({ deleted: malformed.length });
    }

    // --- Route: POST|DELETE /api/session ---
    // POST trades a verified Google ID token for a longer-lived worker session; the
    // site uses that session so admin access does not lapse with the hourly Google token.
    if (path === "/api/session" && method === "POST") {
      const token = bearerToken(request);
      if (!token || token.startsWith(SESSION_PREFIX)) {
        return jsonResponse({ error: 'Google sign-in required' }, 401);
      }
      const claims = await verifyGoogleIdToken(
        token,
        env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID
      );
      if (!claims || !claims.email) {
        return jsonResponse({ error: 'Google sign-in required' }, 401);
      }
      try {
        const session = await createSession(claims, env);
        if (!session) return jsonResponse({ error: 'Session storage unavailable' }, 500);
        return jsonResponse({
          token: session.token,
          expiresAt: session.expiresAt,
          email: String(claims.email).toLowerCase()
        });
      } catch (error) {
        console.error('Unable to create session:', error);
        return jsonResponse({ error: 'Unable to create session' }, 500);
      }
    }

    // DELETE revokes the session that signed out, so the token cannot be replayed.
    if (path === "/api/session" && method === "DELETE") {
      const token = bearerToken(request);
      if (token && token.startsWith(SESSION_PREFIX)) {
        try {
          await revokeSession(token, env);
        } catch (error) {
          console.error('Unable to revoke session:', error);
        }
      }
      return jsonResponse({ success: true });
    }

    // --- Route: GET /api/admin/me ---
    // Lets the site decide which admin UI to show for the signed-in account.
    if (path === "/api/admin/me" && method === "GET") {
      const claims = await getIdentity();
      if (!claims || !claims.email) return jsonResponse({ error: 'Google sign-in required' }, 401);
      const email = String(claims.email).toLowerCase();
      return jsonResponse({
        admin: await isAdminEmail(email, env),
        email,
        name: claims.name || email,
        picture: claims.picture || ''
      });
    }

    // --- Route: GET /api/admin/shiurim ---
    if (path === "/api/admin/shiurim" && method === "GET") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      return handleAllShiurim();
    }

    // --- Route: PUT /api/admin/shiurim/:id ---
    // Edits are overrides on top of the R2/legacy metadata.
    if (path.startsWith("/api/admin/shiurim/") && method === "PUT") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      if (!env.DB) return jsonResponse({ error: 'DB is not bound' }, 500);
      const id = decodeURIComponent(path.split("/").pop());
      if (!id) return jsonResponse({ error: 'Missing shiur id' }, 400);

      let body;
      try { body = await request.json(); } catch (e) { return jsonResponse({ error: 'Invalid JSON' }, 400); }

      const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
      const title = text(body && body.title, 200);
      const rabbi = text(body && body.rabbi, 120);
      const date = text(body && body.date, 40);
      const description = text(body && body.description, 5000);
      const tags = Array.isArray(body && body.tags)
        ? body.tags.filter(tag => typeof tag === 'string').map(tag => tag.trim().slice(0, 50)).filter(Boolean).slice(0, 20)
        : [];

      if (!title) return jsonResponse({ error: 'A title is required' }, 400);
      if (!rabbi) return jsonResponse({ error: 'A speaker is required' }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return jsonResponse({ error: 'A valid date is required' }, 400);

      const email = await getIdentityEmail();
      try {
        await ensureAdminSchema(env);
        await env.DB.prepare(
          `INSERT INTO shiur_metadata (id, title, rabbi, date, description, tags, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             rabbi = excluded.rabbi,
             date = excluded.date,
             description = excluded.description,
             tags = excluded.tags,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        ).bind(id, title, rabbi, date, description, JSON.stringify(tags), email || '', new Date().toISOString()).run();
        return jsonResponse({ success: true, id });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: DELETE /api/admin/shiurim/:id ---
    if (path.startsWith("/api/admin/shiurim/") && method === "DELETE") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const id = decodeURIComponent(path.split("/").pop());

      // Drop the metadata override along with the shiur itself.
      try {
        await ensureAdminSchema(env);
        await env.DB.prepare('DELETE FROM shiur_metadata WHERE id = ?').bind(id).run();
      } catch (error) {
        console.error('Unable to delete shiur metadata:', error);
      }

      if (/\.(mp4|mov|m4a|mp3)$/i.test(id)) {
        // Delete from R2
        await env.NEW_VIDEO_BUCKET.delete(id);
        // Also try deleting thumbnail
        const thumbKey = `thumbnails/${id.replace(/\.[^.]+$/, '.jpg')}`;
        await env.NEW_VIDEO_BUCKET.delete(thumbKey);

        return jsonResponse({ success: true });
      }

      // Fallback
      return fetch(`${OLD_WORKER_URL}${path}`, {
        method: 'DELETE',
        headers: request.headers
      });
    }

    // --- Routes: admin team (list / appoint / remove) ---
    if (path === "/api/admin/admins" && (method === "GET" || method === "POST")) {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      if (!env.DB) return jsonResponse({ error: 'DB is not bound' }, 500);

      try {
        await ensureAdminSchema(env);

        if (method === "GET") {
          const { results } = await env.DB.prepare(
            'SELECT email, added_by, created_at FROM admins ORDER BY created_at ASC'
          ).all();
          const seen = new Set();
          const admins = [];
          getAdminEmails(env).forEach(email => {
            if (seen.has(email)) return;
            seen.add(email);
            admins.push({ email, source: 'config' });
          });
          (results || []).forEach(row => {
            const email = String(row.email || '').trim().toLowerCase();
            if (!email || seen.has(email)) return;
            seen.add(email);
            admins.push({
              email,
              source: 'appointed',
              addedBy: row.added_by || null,
              createdAt: row.created_at || null
            });
          });
          return jsonResponse({ admins });
        }

        let body;
        try { body = await request.json(); } catch (e) { return jsonResponse({ error: 'Invalid JSON' }, 400); }
        const email = typeof (body && body.email) === 'string' ? body.email.trim().toLowerCase() : '';
        if (!email || !isValidEmail(email)) {
          return jsonResponse({ error: 'Enter a valid email address' }, 400);
        }
        if (getAdminEmails(env).includes(email)) {
          return jsonResponse({ error: 'That address is already an admin' }, 409);
        }
        const existing = await env.DB.prepare('SELECT email FROM admins WHERE email = ?').bind(email).first();
        if (existing) return jsonResponse({ error: 'That address is already an admin' }, 409);

        const addedBy = await getIdentityEmail();
        await env.DB.prepare(
          'INSERT INTO admins (email, added_by, created_at) VALUES (?, ?, ?)'
        ).bind(email, addedBy || '', new Date().toISOString()).run();

        return jsonResponse({ success: true, email }, 201);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: DELETE /api/admin/admins/:email ---
    if (path.startsWith("/api/admin/admins/") && method === "DELETE") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      if (!env.DB) return jsonResponse({ error: 'DB is not bound' }, 500);
      const email = decodeURIComponent(path.split("/").pop()).trim().toLowerCase();
      if (!email) return jsonResponse({ error: 'Missing email' }, 400);
      if (getAdminEmails(env).includes(email)) {
        return jsonResponse({ error: 'Admins from ADMIN_EMAILS cannot be removed here' }, 400);
      }

      try {
        await ensureAdminSchema(env);
        const result = await env.DB.prepare('DELETE FROM admins WHERE email = ?').bind(email).run();
        return jsonResponse({ success: true, removed: (result.meta && result.meta.changes) > 0 });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: GET /api/all-shiurim ---
    async function handleAllShiurim() {
      try {
        // Admin edits are a single D1 read; start it alongside the network work.
        const overridesPromise = getShiurOverrides(env);

        // 1. Fetch from Old Worker (Parallel)
        const oldPromise = fetch(`${OLD_WORKER_URL}/api/all-shiurim`).then(r => r.ok ? r.json() : []);

        // 2. List from R2
        const objects = await listAllKeys();
        const r2Shiurim = objects
          .filter(obj => !/^thumbnails\//i.test(obj.key) && /\.(mp4|mov|m4a|mp3)$/i.test(obj.key))
          .map(obj => parseFilename(obj.key))
          .filter(s => s !== null);

        let oldShiurim = await oldPromise;

        // Safety: Ensure oldShiurim is an array
        if (oldShiurim && !Array.isArray(oldShiurim)) {
          oldShiurim = [oldShiurim];
        } else if (!oldShiurim) {
          oldShiurim = [];
        }

        // 3. Apply admin edits over the generated metadata
        const overrides = await overridesPromise;
        const merged = [...r2Shiurim, ...oldShiurim].map(shiur =>
          shiur && shiur.id ? mergeShiurOverride(shiur, overrides.get(String(shiur.id))) : shiur
        );

        // Sort by date descending
        merged.sort((a, b) => new Date(b.date) - new Date(a.date));

        return jsonResponse(merged);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (path === "/api/all-shiurim" && method === "GET") {
      return handleAllShiurim();
    }

    // --- Route: GET /api/shiurim/id/:id ---
    if (path.startsWith("/api/shiurim/id/") && method === "GET") {
      const id = decodeURIComponent(path.split("/").pop());

      // Check if it's an R2 file (ends with video extension)
      if (/\.(mp4|mov|m4a|mp3)$/i.test(id)) {
        const metadata = parseFilename(id);
        if (metadata) {
          const overrides = await getShiurOverrides(env, id);
          return jsonResponse(mergeShiurOverride(metadata, overrides.get(id)));
        }
      }

      // Fallback to Old Worker, with any admin edits applied to its response.
      const legacyResponse = await fetch(`${OLD_WORKER_URL}${path}`, {
        headers: { ...request.headers, "Access-Control-Allow-Origin": "*" }
      });
      if (!legacyResponse.ok) return legacyResponse;
      try {
        const legacy = await legacyResponse.clone().json();
        if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return legacyResponse;
        const overrides = await getShiurOverrides(env, legacy.id || id);
        return jsonResponse(mergeShiurOverride(legacy, overrides.get(String(legacy.id || id))));
      } catch (error) {
        return legacyResponse;
      }
    }

    // ============================================================
    // CHUNKED MULTIPART UPLOAD (Bypasses 100MB worker body limit)
    // Flow: prepare-upload -> upload-part (x N) -> complete-upload
    // ============================================================

    // --- Route: POST /api/admin/abort-upload ---
    // Releases a half-finished multipart upload instead of leaving orphaned parts.
    if (path === "/api/admin/abort-upload" && method === "POST") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      try {
        const { r2Key, uploadId } = await request.json();
        if (!r2Key || !uploadId) return jsonResponse({ error: 'Missing r2Key or uploadId' }, 400);
        const multipartUpload = env.NEW_VIDEO_BUCKET.resumeMultipartUpload(r2Key, uploadId);
        await multipartUpload.abort();
        return jsonResponse({ success: true });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: POST /api/admin/prepare-upload ---
    if (path === "/api/admin/prepare-upload" && method === "POST") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const claims = await getIdentity();
      const userEmail = claims && claims.email ? String(claims.email).toLowerCase() : null;
      if (!userEmail) return jsonResponse({ error: 'Google sign-in required' }, 401);
      try {
        const body = await request.json();
        const { title, rabbi, date, fileName } = body;

        if (!title || !rabbi || !date) {
          return new Response("Missing metadata", { status: 400, headers: corsHeaders });
        }

        const extension = fileName.split('.').pop();
        const cleanTitle = title.replace(/[\\/:*?"<>| ]/g, '_');
        const cleanRabbi = rabbi.replace(/ /g, '_');
        const r2Key = `${date}-${cleanRabbi}-${cleanTitle}.${extension}`;
        const thumbKey = `thumbnails/${date}-${cleanRabbi}-${cleanTitle}.jpg`;

        // Set content type based on extension
        const contentType = extension.toLowerCase() === 'mov' ? 'video/quicktime' :
          ['m4a', 'mp3'].includes(extension.toLowerCase()) ? 'audio/mpeg' :
          'video/mp4';

        // Start multipart upload for the video
        const multipartUpload = await env.NEW_VIDEO_BUCKET.createMultipartUpload(r2Key, {
          httpMetadata: { contentType: contentType }
        });

        // Log the upload
        const userName = request.headers.get('X-User-Name') || claims.name || userEmail;
        await logUpload(env, userEmail, userName, r2Key, 'prepare');

        return jsonResponse({
          r2Key: r2Key,
          thumbKey: thumbKey,
          uploadId: multipartUpload.uploadId,
          // Thumbnail goes through the simple proxy (small file)
          thumbnailUrl: `${url.origin}/api/upload-proxy?key=${encodeURIComponent(thumbKey)}`
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: PUT /api/admin/upload-part ---
    if (path === "/api/admin/upload-part" && method === "PUT") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      try {
        const r2Key = url.searchParams.get("key");
        const uploadId = url.searchParams.get("uploadId");
        const partNumber = Number.parseInt(url.searchParams.get("partNumber"), 10);

        if (!r2Key || !uploadId || !Number.isInteger(partNumber) || partNumber < 1) {
          return new Response("Missing or invalid key, uploadId, or partNumber", { status: 400, headers: corsHeaders });
        }

        const multipartUpload = env.NEW_VIDEO_BUCKET.resumeMultipartUpload(r2Key, uploadId);
        const part = await multipartUpload.uploadPart(partNumber, request.body);

        return jsonResponse({
          partNumber: part.partNumber,
          etag: part.etag
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: POST /api/admin/complete-upload ---
    if (path === "/api/admin/complete-upload" && method === "POST") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      try {
        const { r2Key, uploadId, parts } = await request.json();

        if (!r2Key || !uploadId || !Array.isArray(parts) || parts.length === 0) {
          return new Response("Missing r2Key, uploadId, or parts", { status: 400, headers: corsHeaders });
        }

        const normalizedParts = parts
          .map(part => ({
            partNumber: Number(part.partNumber),
            etag: part.etag
          }))
          .filter(part => Number.isInteger(part.partNumber) && part.partNumber > 0 && typeof part.etag === 'string' && part.etag.length > 0)
          .sort((a, b) => a.partNumber - b.partNumber);

        if (normalizedParts.length !== parts.length || normalizedParts.some((part, index) => index > 0 && part.partNumber === normalizedParts[index - 1].partNumber)) {
          return new Response("Invalid or duplicate multipart parts", { status: 400, headers: corsHeaders });
        }

        const multipartUpload = env.NEW_VIDEO_BUCKET.resumeMultipartUpload(r2Key, uploadId);
        await multipartUpload.complete(normalizedParts);

        return jsonResponse({ success: true, r2Key: r2Key });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Route: PUT /api/upload-proxy ---
    if (path === "/api/upload-proxy" && method === "PUT") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      const key = url.searchParams.get("key");
      if (!key) return new Response("Missing key", { status: 400, headers: corsHeaders });

      const contentType = key.endsWith(".jpg") ? "image/jpeg" :
                      key.endsWith(".mov") ? "video/quicktime" :
                      (request.headers.get("Content-Type") || "video/mp4");

      await env.NEW_VIDEO_BUCKET.put(key, request.body, {
        httpMetadata: { contentType: contentType }
      });

      return jsonResponse({ success: true });
    }

    // --- Route: GET /api/admin/upload-logs ---
    if (path === "/api/admin/upload-logs" && method === "GET") {
      if (!(await verifyAdminAccess(request))) return jsonResponse({ error: 'Unauthorized' }, 401);
      try {
        const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50') || 50, 1), 500);
        const list = await env.UPLOAD_LOGS_KV.list({ prefix: 'upload:', limit });
        // Read the entries concurrently. One get() after another made the dashboard wait
        // on a separate KV round trip for every log line.
        const values = await Promise.all(list.keys.map(key => env.UPLOAD_LOGS_KV.get(key.name)));
        const logs = [];
        for (const value of values) {
          if (!value) continue;
          try { logs.push(JSON.parse(value)); } catch (error) { /* skip a malformed log entry */ }
        }
        logs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        return jsonResponse(logs);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // --- Default: Proxy everything else to the old worker ---
    // Never forward credentials or identity headers to a third-party worker.
    const forwardedHeaders = new Headers(request.headers);
    ['authorization', 'x-upload-password', 'x-user-email', 'x-user-name', 'x-admin-key', 'cookie'].forEach(header => {
      forwardedHeaders.delete(header);
    });
    return fetch(`${OLD_WORKER_URL}${path}`, {
      method: method,
      headers: forwardedHeaders,
      body: request.body
    });
  }
}
