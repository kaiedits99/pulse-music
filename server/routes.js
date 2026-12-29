import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import db, { uploadsDir } from './db.js';
import { searchClause } from './search.js';
import { hashPassword, verifyPassword, signToken, publicUser, parseGenres, authMiddleware, optionalAuth } from './auth.js';
import { isEmailConfigured, sendPasswordResetEmail, sendVerificationEmail } from './email.js';
import { storage, keepUploads, sendDownload, releaseMedia } from './media.js';
import { describeLink, readLinkedFields, unsupportedProvider, parseYouTubeId, badRequest } from './youtube.js';
import { dataSafety } from './persistence.js';
import { normalizeGenre, genreMatchNeedles, escapeLikePattern } from '../client/src/genres.js';

const router = express.Router();

// Express 4 does not catch rejected promises, so async handlers are wrapped to reach the error handler.
const wrap = (handler) => (req, res, next) => { Promise.resolve(handler(req, res, next)).catch(next); };

/** Canonicalise any incoming genre against the shared library (custom genres pass through). */
function cleanGenre(value) {
  const genre = normalizeGenre(value);
  return genre ? genre.slice(0, 100) : null;
}

/** Normalise + dedupe a favorite-genre list, preserving pick order. */
function normalizeFavoriteGenres(list) {
  const seen = new Set();
  const out = [];
  for (const entry of list || []) {
    const genre = cleanGenre(entry);
    if (genre && !seen.has(genre)) {
      seen.add(genre);
      out.push(genre);
    }
  }
  return out;
}

/**
 * SQL filter matching a user's favorite genres: each favorite expands via
 * genreMatchNeedles (broad tastes pull in subgenres, specific picks catch their
 * variants). Every needle is a bound parameter with LIKE wildcards escaped, so a
 * favorite can never widen the query or inject syntax.
 */
function favoriteGenreFilter(favorites) {
  const clauses = [];
  const params = [];
  for (const favorite of normalizeFavoriteGenres(favorites)) {
    const { exact, contains } = genreMatchNeedles(favorite);
    const needles = [...new Set([...exact, ...contains].filter(Boolean))];
    if (!needles.length) continue;
    const parts = [];
    for (const needle of needles) {
      params.push(`%${escapeLikePattern(needle.toLowerCase())}%`);
      parts.push("LOWER(s.genre) LIKE ? ESCAPE '\\'");
    }
    clauses.push(`(${parts.join(' OR ')})`);
  }
  return clauses.length
    ? { sql: `(${clauses.join(' OR ')})`, params }
    : { sql: '1=1', params: [] };
}

// Lightweight in-memory rate limiter (no extra dependency). Resets on restart,
// which is fine for a single-instance host. For multi-instance use a shared
// store (Redis) — documented in DEPLOY.md.
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 30, message = 'Too many requests, try again later', keyFor } = {}) {
  const hits = new Map(); // key → { count, resetAt }
  const resolveKey = keyFor || ((req) => req.ip || 'unknown');
  const middleware = (req, res, next) => {
    const key = resolveKey(req);
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || now > entry.resetAt) entry = { count: 0, resetAt: now + windowMs };
    entry.count += 1;
    hits.set(key, entry);
    // Lazy cleanup every 100 requests
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
    }
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: message });
    }
    next();
  };
  // Exposed for tests
  middleware._hits = hits;
  return middleware;
}
const authRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30, message: 'Too many requests, try again in 15 minutes' });
const loginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 1000 : 10,
  message: 'Too many sign-in attempts, try again in 15 minutes',
  keyFor: (req) => req.ip || 'unknown'
});
const emailRequestIpLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30, message: 'Too many requests, try again later' });
const emailRequestAddressLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many requests, try again later',
  keyFor: (req) => crypto.createHash('sha256').update(String(req.body?.email || '').trim().toLowerCase()).digest('hex')
});
const emailTokenRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: process.env.NODE_ENV === 'test' ? 1000 : 20, message: 'Too many requests, try again later' });
const linkPreviewRateLimit = createRateLimiter({ windowMs: 60 * 1000, max: 20, message: 'Too many previews, slow down' });
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

function requestUsesSecureCookie(req) {
  return String(process.env.NODE_ENV).toLowerCase() === 'production'
    || req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(req, res, token) {
  const secure = requestUsesSecureCookie(req);
  const attributes = [
    `pulse_session=${encodeURIComponent(token)}`,
    'Path=/api', 'HttpOnly', 'SameSite=' + (secure ? 'None' : 'Lax'),
    'Max-Age=604800'
  ];
  if (secure) attributes.push('Secure');
  res.append('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(req, res) {
  const secure = requestUsesSecureCookie(req);
  res.append('Set-Cookie', `pulse_session=; Path=/api; HttpOnly; SameSite=${secure ? 'None' : 'Lax'}; Max-Age=0${secure ? '; Secure' : ''}`);
}

// ---------- Multer for uploads ----------
const diskStorage = multer.diskStorage({
  destination(req, file, cb) {
    cb(null, uploadsDir);
  },
  filename(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext);
  }
});
const upload = multer({
  storage: diskStorage,
  limits: { fileSize: 60 * 1024 * 1024, files: 10, fields: 40, parts: 50, fieldSize: 200 * 1024 },
  fileFilter(req, file, cb) {
    if (file.fieldname === 'audio') {
      const ok = /\.(wav|mp3|m4a|ogg|flac|aac)$/i.test(file.originalname);
      return ok ? cb(null, true) : cb(Object.assign(new Error('Unsupported audio format'), { status: 400 }));
    }
    if (file.fieldname === 'cover') {
      const ok = /\.(jpg|jpeg|png|webp)$/i.test(file.originalname);
      return ok ? cb(null, true) : cb(Object.assign(new Error('Unsupported image format'), { status: 400 }));
    }
    cb(Object.assign(new Error('Unexpected upload field'), { status: 400 }));
  }
});

function wavDuration(filePath) {
  try {
    if (!/\.wav$/i.test(filePath)) return null;
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(44);
    fs.readSync(fd, header, 0, 44, 0);
    fs.closeSync(fd);
    const sampleRate = header.readUInt32LE(24);
    const dataSize = header.readUInt32LE(40);
    if (!sampleRate) return null;
    return Math.round((dataSize / (sampleRate * 2)) * 100) / 100;
  } catch { return null; }
}

// ---------- Helpers ----------
function sanitizeSourceUrl(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw badRequest('Playback URL must be a valid HTTPS URL from a licensed provider');
  }

  // A streaming-service page is not a media file: the browser would "play" an HTML
  // document and fail silently. Say so at save time instead of storing a dead track.
  const provider = unsupportedProvider(url.toString());
  if (provider) {
    throw badRequest(
      `${provider} links cannot be played or converted by Pulse. Link a YouTube video instead, ` +
      'or upload an audio file you own.'
    );
  }
  if (parseYouTubeId(url.toString())) {
    throw badRequest(
      'That is a YouTube page, not an audio file. Use the “Link a YouTube track” field to add it as an embeddable track.'
    );
  }

  if (url.protocol !== 'https:') throw badRequest('Only HTTPS sources are permitted');
  return url.toString();
}

function artistForUser(userId) {
  return db.prepare('SELECT * FROM artists WHERE user_id = ?').get(userId);
}

/** Cover art that lives on a provider's CDN (e.g. a YouTube thumbnail). Never proxied. */
function sanitizeRemoteImage(value) {
  try {
    const url = new URL(String(value).trim());
    if (url.protocol !== 'https:') throw new Error('bad protocol');
    return url.toString();
  } catch {
    throw badRequest('Cover image must be a valid HTTPS URL');
  }
}

function songOwnerIs(req, song) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  // the uploader keeps rights over their upload even when it is attributed
  // to a typed artist profile that isn't their own
  if (song.uploaded_by === req.user.id) return true;
  const artist = artistForUser(req.user.id);
  return artist && artist.id === song.artist_id;
}

function canAccessSong(req, song) {
  if (!song) return false;
  if (song.is_public === 1 || song.is_public === '1' || song.is_public === true) return true;
  return songOwnerIs(req, song);
}

function albumOwnerIs(req, album) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  if (album.uploaded_by === req.user.id) return true;
  const artist = artistForUser(req.user.id);
  return artist && artist.id === album.artist_id;
}

function artistOwnerIs(req, artistId) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  const artist = artistForUser(req.user.id);
  return artist && artist.id === artistId;
}

function normaliseArtistName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 120);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Case-insensitive lookup by name; creates the artist profile when new. */
function findOrCreateArtist(name) {
  const clean = normaliseArtistName(name);
  const existing = db.prepare('SELECT * FROM artists WHERE LOWER(name) = LOWER(?) ORDER BY id LIMIT 1').get(clean);
  if (existing) return existing;
  const info = db.prepare('INSERT INTO artists (name) VALUES (?)').run(clean);
  return db.prepare('SELECT * FROM artists WHERE id = ?').get(info.lastInsertRowid);
}

// ---------------------------------------------------------- track details ----
const YEAR_MIN = 1900;
const YEAR_MAX = 2100;

/** A plain release year inside the sane range, or null when the input is garbage. */
function cleanReleaseYear(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= YEAR_MIN && n <= YEAR_MAX ? n : null;
}

/** Album track number: positive, capped at 90 — the number stops at 90. */
function cleanAlbumNumber(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(90, n);
}

/**
 * Split a comma- or semicolon-separated credit string into individual artist
 * names. A comma always means "another artist" — never one hyphenated blob.
 */
function splitArtistNames(value) {
  const names = [];
  const seen = new Set();
  for (const part of String(value || '').split(/[,;]/)) {
    const name = normaliseArtistName(part);
    const key = name.toLowerCase();
    if (name && !seen.has(key)) { seen.add(key); names.push(name); }
  }
  return names;
}

/** Producer / featuring credits: comma-separated, trimmed, de-duplicated, capped at ten. */
function cleanArtistList(value) {
  return splitArtistNames(value).slice(0, 10).join(', ');
}

/** Resolve comma-separated names to artist profiles, creating any that are new. */
function resolveArtistNames(value) {
  return splitArtistNames(value).map((name) => findOrCreateArtist(name));
}

/**
 * Replace the song_credits rows for a song's roles with the names currently
 * supplied. Every comma-separated name gets its own artist profile (created
 * when new) and a credit row, so a track credits its full crew instead of one
 * lumped artist. Roles omitted from `lists` keep their existing rows.
 */
function relinkSongCredits(songId, lists) {
  if (!lists.length) return;
  const roles = lists.map(([role]) => role);
  db.transaction(() => {
    db.prepare(`DELETE FROM song_credits WHERE song_id = ? AND role IN (${roles.map(() => '?').join(', ')})`)
      .run(songId, ...roles);
    const insert = db.prepare('INSERT OR IGNORE INTO song_credits (song_id, artist_id, role, position) VALUES (?,?,?,?)');
    for (const [role, raw] of lists) {
      let position = 0;
      for (const name of splitArtistNames(raw)) {
        insert.run(songId, findOrCreateArtist(name).id, role, position);
        position += 1;
      }
    }
  })();
}

/**
 * Resolve the album a track belongs to. An explicit album_id wins; otherwise a
 * typed album title links to the artist's existing release (case-insensitive)
 * or creates it — the same find-or-create pattern used for artist names, so an
 * editable album field on the track form always persists.
 */
function resolveUploadAlbum(artistId, body, userId) {
  if (body.album_id) {
    const byId = parseInt(body.album_id, 10);
    if (Number.isInteger(byId)) {
      const al = db.prepare('SELECT id FROM albums WHERE id = ?').get(byId);
      if (al) return al.id;
    }
  }
  const title = String(body.album_title || '').trim().slice(0, 200);
  if (!title) return null;
  const existing = db.prepare('SELECT id FROM albums WHERE artist_id = ? AND LOWER(title) = LOWER(?) ORDER BY id LIMIT 1').get(artistId, title);
  if (existing) return existing.id;
  const info = db.prepare('INSERT INTO albums (title, artist_id, release_year, uploaded_by) VALUES (?,?,?,?)')
    .run(title, artistId, cleanReleaseYear(body.release_year) || new Date().getFullYear(), userId || null);
  return info.lastInsertRowid;
}

/**
 * Resolve the owner of an uploaded song. A typed artist name always wins:
 * it links to an existing profile with the same name (case-insensitive) or
 * creates a brand-new artist, so uploaders are never limited to a fixed list.
 */
function resolveUploadArtist(req, body) {
  const names = splitArtistNames(body.artist_name);
  if (names.length) return findOrCreateArtist(names[0]).id;

  let artistId = parseInt(body.artist_id, 10) || null;
  if (!artistId) {
    const own = artistForUser(req.user.id);
    if (own) artistId = own.id;
  }
  if (!artistId) throw httpError(400, 'Artist is required');
  if (!artistOwnerIs(req, artistId)) throw httpError(403, 'You can only upload for your own artist profile');
  return artistId;
}

// ============================== HEALTH ==============================
// Unauthenticated liveness probe used as the Render health check path
// (see render.yaml). It deliberately does no database work: on a host that
// restarts with a wiped filesystem we want "process is up and serving" to be
// distinguishable from "data is ready", and boot-time maintenance should never
// be able to make the instance look dead to the platform.
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    // Where *uploads* go. Kept as a short word for existing checks; `data` below is the complete
    // answer, because the database is kept by a different mechanism and can fail on its own.
    storage: storage.remote ? 'bucket' : 'local',
    // Can this instance lose its data? A host with a temporary disk (Render's free plan) wipes the
    // database and uploads on every deploy or restart unless they live in a bucket or on a mounted
    // disk. The app shows this to admins so a wipe is never a surprise.
    data: dataSafety({ remote: storage.remote }),
    // Which build is this? Render sets RENDER_GIT_COMMIT to the commit it deployed, so a check can
    // tell a live deployment from an old one. Absent on a machine that isn't a Render build.
    commit: process.env.RENDER_GIT_COMMIT ? process.env.RENDER_GIT_COMMIT.slice(0, 7) : undefined,
    node: process.version,
    uptime: Math.round(process.uptime()),
    time: new Date().toISOString()
  });
});

// ============================== AUTH ==============================
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const authTokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function issueEmailAction(user, purpose) {
  db.prepare('DELETE FROM auth_tokens WHERE expires_at <= ?').run(new Date().toISOString());
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = authTokenHash(token);
  const expiresAt = new Date(Date.now() + (purpose === 'verify-email' ? VERIFICATION_TTL_MS : PASSWORD_RESET_TTL_MS)).toISOString();
  const info = db.prepare('INSERT INTO auth_tokens (user_id, token_hash, purpose, expires_at) VALUES (?,?,?,?)')
    .run(user.id, tokenHash, purpose, expiresAt);
  try {
    if (purpose === 'verify-email') await sendVerificationEmail({ to: user.email, token });
    else await sendPasswordResetEmail({ to: user.email, token });
  } catch (error) {
    db.prepare('DELETE FROM auth_tokens WHERE id = ?').run(info.lastInsertRowid);
    throw error;
  }
  // A newly delivered action link replaces previous links for the same purpose.
  db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ? AND id != ?')
    .run(user.id, purpose, info.lastInsertRowid);
  return token;
}

async function dispatchEmailAction(user, purpose) {
  if (process.env.NODE_ENV === 'test') return issueEmailAction(user, purpose);
  // Do not make password recovery or verification-resend response time reveal whether an address exists.
  void issueEmailAction(user, purpose).catch(() => console.error('[pulse] account email delivery failed'));
}

const verifyEmailToken = db.transaction((tokenHash) => {
  const action = db.prepare("SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = 'verify-email'").get(tokenHash);
  if (!action) return false;
  db.prepare('DELETE FROM auth_tokens WHERE id = ?').run(action.id);
  if (Date.parse(action.expires_at) <= Date.now()) return false;
  db.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
    .run(new Date().toISOString(), action.user_id);
  db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = 'verify-email'").run(action.user_id);
  return true;
});

const normalizeActionToken = (raw) => {
  const token = String(raw || '').trim();
  return /^[a-f0-9]{64}$/i.test(token) ? token.toLowerCase() : null;
};

router.get('/auth/check-username', authRateLimit, (req, res) => {
  const raw = String(req.query.username || '').trim();
  if (!raw) return res.json({ available: false, reason: 'Username cannot be empty' });
  if (raw.length < 3) return res.json({ available: false, reason: 'Username must be at least 3 characters' });
  if (raw.length > 30) return res.json({ available: false, reason: 'Username cannot exceed 30 characters' });
  if (!/^[a-zA-Z0-9_]+$/.test(raw)) return res.json({ available: false, reason: 'Only letters, numbers, and underscores allowed' });

  const existing = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(raw);
  if (existing) {
    return res.json({ available: false, username: raw, reason: 'This username is already taken' });
  }
  res.json({ available: true, username: raw });
});

router.post('/auth/verify-email', emailTokenRateLimit, (req, res) => {
  const token = normalizeActionToken(req.body?.token);
  if (!token || !verifyEmailToken(authTokenHash(token))) {
    return res.status(400).json({ error: 'This verification link is invalid or expired. Request a new one and try again.' });
  }
  res.json({ ok: true, message: 'Email verified. You can now sign in.' });
});

router.post('/auth/verification/resend', emailRequestIpLimit, emailRequestAddressLimit, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254) {
    const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email);
    if (user && !user.email_verified_at) {
      try { await dispatchEmailAction(user, 'verify-email'); }
      catch (error) { console.error('[pulse] verification email delivery failed'); }
    }
  }
  res.status(202).json({ message: 'If an account needs verification at that address, an email with next steps will arrive shortly.' });
}));

router.post('/auth/password-reset/request', emailRequestIpLimit, emailRequestAddressLimit, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254) {
    const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email);
    if (user) {
      try { await dispatchEmailAction(user, 'password-reset'); }
      catch (error) { console.error('[pulse] password reset email delivery failed'); }
    }
  }
  res.status(202).json({ message: 'If an account exists for that address, password reset instructions will arrive shortly.' });
}));

router.post('/auth/password-reset/confirm', emailTokenRateLimit, wrap(async (req, res) => {
  const token = normalizeActionToken(req.body?.token);
  const password = req.body?.password;
  if (!token || typeof password !== 'string' || password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'This reset link is invalid or expired, or the password does not meet the requirements.' });
  }
  const passwordHash = await hashPassword(password);
  const tokenHash = authTokenHash(token);
  const reset = db.transaction(() => {
    const action = db.prepare("SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = 'password-reset'").get(tokenHash);
    if (!action) return false;
    db.prepare('DELETE FROM auth_tokens WHERE id = ?').run(action.id);
    if (Date.parse(action.expires_at) <= Date.now()) return false;
    const changed = db.prepare(`UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?),
      auth_version = auth_version + 1 WHERE id = ?`).run(passwordHash, new Date().toISOString(), action.user_id);
    db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(action.user_id);
    return changed.changes === 1;
  });
  if (!reset()) return res.status(400).json({ error: 'This reset link is invalid or expired. Request a new one and try again.' });
  clearSessionCookie(req, res);
  res.json({ ok: true, message: 'Password changed. Sign in with your new password.' });
}));

router.post('/auth/register', authRateLimit, wrap(async (req, res) => {
  let { name, username, email, password, artistName, favoriteGenres, consentTerms, consentAge, consentCookie } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanUsername = String(username || '').trim();

  if (!cleanName || !cleanEmail || !password) {
    return res.status(400).json({ error: 'Name, email and password are required' });
  }
  if (cleanName.length > 80 || cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Enter a valid name and email address' });
  }
  if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'Password must be no more than 72 UTF-8 bytes' });
  }
  if (!cleanUsername) {
    return res.status(400).json({ error: 'Username is required' });
  }
  if (cleanUsername.length < 3 || cleanUsername.length > 30) {
    return res.status(400).json({ error: 'Username must be between 3 and 30 characters' });
  }
  if (!/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
    return res.status(400).json({ error: 'Username can only contain letters, numbers, and underscores' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  // Backwards-compat for existing API clients / test suite that pre-date the consent gate.
  // In production the browser form always sends these two fields, so missing values are treated as rejection.
  const isProd = String(process.env.NODE_ENV).toLowerCase() === 'production';
  const hasConsentFields = consentTerms !== undefined || consentAge !== undefined;
  if (!hasConsentFields && !isProd) {
    consentTerms = true; consentAge = true;
  } else {
    if (consentTerms !== true && consentTerms !== 'true' && consentTerms !== 1) {
      return res.status(400).json({ error: 'You must agree to the Terms of Service and Privacy Policy to create an account' });
    }
    if (consentAge !== true && consentAge !== 'true' && consentAge !== 1) {
      return res.status(400).json({ error: 'You must confirm you are at least 13 years old to use Pulse' });
    }
  }

  // Hash before touching the database: the uniqueness checks below and the insert must run back to
  // back, with nothing awaited in between, so two sign-ups can never both claim the same name.
  const passwordHash = await hashPassword(password);

  const emailExists = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(cleanEmail);
  const usernameExists = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(cleanUsername);
  if (emailExists || usernameExists) {
    return res.status(400).json({ error: 'Unable to create an account with those details. Check the email and username, then try again.' });
  }

  if (!Array.isArray(favoriteGenres) || favoriteGenres.length === 0) {
    return res.status(400).json({ error: 'Please select at least 1 favorite genre' });
  }
  if (favoriteGenres.length > 3) {
    return res.status(400).json({ error: 'You can select at most 3 favorite genres' });
  }
  if (favoriteGenres.some((genre) => typeof genre !== 'string')) {
    return res.status(400).json({ error: 'Favorite genres must be text values' });
  }

  const validGenres = normalizeFavoriteGenres(favoriteGenres);
  if (!validGenres.length) {
    return res.status(400).json({ error: 'Choose between 1 and 3 valid favorite genres' });
  }
  const genresJson = JSON.stringify(validGenres);
  const nowIso = new Date().toISOString();
  const consentTermsAt = (consentTerms === true || consentTerms === 'true' || consentTerms === 1) ? nowIso : null;
  const consentAgeAt = (consentAge === true || consentAge === 'true' || consentAge === 1) ? nowIso : null;
  const consentCookieAt = (consentCookie === true || consentCookie === 'true' || consentCookie === 1) ? nowIso : null;

  const info = db.prepare(
    'INSERT INTO users (name, username, email, password_hash, role, favorite_genres, consent_terms_at, consent_age_at, consent_cookie_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(cleanName, cleanUsername, cleanEmail, passwordHash, 'artist', genresJson, consentTermsAt, consentAgeAt, consentCookieAt);
  const userId = info.lastInsertRowid;

  // create artist profile
  const aName = String(artistName || cleanName).trim().slice(0, 120) || cleanName;
  db.prepare('INSERT INTO artists (name, user_id) VALUES (?,?)').run(aName, userId);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!isEmailConfigured()) {
    db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(nowIso, userId);
    const verifiedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const token = signToken(verifiedUser);
    setSessionCookie(req, res, token);
    return res.status(201).json({ token, user: publicUser(verifiedUser) });
  }
  try {
    await issueEmailAction(user, 'verify-email');
  } catch (error) {
    console.error('[pulse] verification email delivery failed');
    return res.status(503).json({ error: 'Your account was created, but the verification email could not be sent. Try requesting it again shortly.' });
  }
  res.status(201).json({ requiresVerification: true, email: cleanEmail, message: 'Check your email for a verification link before signing in.' });
}));

// Admins use the same database-backed password login as every other account.
// Never create or elevate an account from a public login request: admin role is
// provisioned out-of-band by an operator with database access.
router.post('/auth/login', loginRateLimit, wrap(async (req, res) => {
  const { email, identifier, password } = req.body || {};
  const queryId = String(identifier || email || '').trim();
  if (!queryId || !password) {
    return res.status(400).json({ error: 'Username/email and password are required' });
  }

  // Support login via email or username
  let user = null;
  if (queryId.includes('@')) {
    user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(queryId);
  } else {
    user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(queryId);
    if (!user) {
      user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(queryId);
    }
  }

  // Previous builds shipped shared admin/demo credentials. Refuse them even if
  // an older database still contains their hashes; provision a new password
  // through the operator-only admin command before signing in.
  if (user?.role === 'admin' && ['kai99', 'demo123'].includes(String(password))) {
    return res.status(401).json({ error: 'Invalid username/email or password' });
  }
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return res.status(401).json({ error: 'Invalid username/email or password' });
  }
  if (!user.email_verified_at && isEmailConfigured()) {
    return res.status(403).json({ error: 'Verify your email address before signing in.', code: 'EMAIL_NOT_VERIFIED' });
  }
  const token = signToken(user);
  setSessionCookie(req, res, token);
  res.json({ token, user: publicUser(user) });
}));

// ---------- Google sign-in (ID token / "credential" flow) ----------
// The browser obtains a Google-signed ID token via Google Identity Services and
// POSTs it here. We verify it with Google's tokeninfo endpoint, check the
// audience matches our client ID, then find-or-create the user and return the
// SAME { token, user } shape as POST /auth/login. No OAuth client secret is
// involved. Configure with the PUBLIC client ID env var:
//   GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

// Lets the client decide whether to show the "Continue with Google" button
// (also covers the Android app, which can't read a build-time VITE_ var).
router.get('/auth/google/status', (req, res) => {
  res.json({ enabled: Boolean(GOOGLE_CLIENT_ID), clientId: GOOGLE_CLIENT_ID || null });
});

router.post('/auth/google', authRateLimit, wrap(async (req, res) => {
  if (!GOOGLE_CLIENT_ID) {
    return res.status(503).json({ error: 'Google sign-in is not configured on this server' });
  }
  const credential = String((req.body || {}).credential || '');
  if (!credential) return res.status(400).json({ error: 'Google credential is required' });

  // Verify the ID token with Google itself (no client secret needed).
  // https://developers.google.com/identity/sign-in/web/backend-auth
  let payload;
  try {
    const r = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
    if (!r.ok) return res.status(401).json({ error: 'Invalid or expired Google credential' });
    payload = await r.json();
  } catch {
    return res.status(502).json({ error: 'Could not verify Google credential right now' });
  }
  const issuerOk = payload.iss === 'accounts.google.com' || payload.iss === 'https://accounts.google.com';
  if (!issuerOk || payload.aud !== GOOGLE_CLIENT_ID) {
    return res.status(401).json({ error: 'Google credential was not issued for this app' });
  }
  if (payload.exp && Number(payload.exp) * 1000 < Date.now()) {
    return res.status(401).json({ error: 'Google credential has expired' });
  }
  const verified = payload.email_verified === true || payload.email_verified === 'true';
  const email = String(payload.email || '').trim().toLowerCase();
  if (!verified || !email || email.includes('@placeholder')) {
    return res.status(401).json({ error: 'Google account email is not verified' });
  }

  // Sign in existing users by email; otherwise create the account on the fly
  // (same shape as /auth/register: artist role + auto-created artist profile).
  // Passwordless Google-only accounts get a random hash so they can never be
  // signed into via the password form.
  let user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email);
  let randomHash = null;
  if (!user) {
    randomHash = await hashPassword(crypto.randomBytes(32).toString('hex'));
    // Another sign-in may have created the account while we were hashing; nothing is awaited from here on.
    user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email);
  }
  if (!user) {
    const now = new Date().toISOString();
    const cleanName = String(payload.name || email.split('@')[0]).trim().slice(0, 60) || 'New Artist';
    const base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 16) || 'artist';
    let username = base;
    const taken = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)');
    for (let i = 2; taken.get(username); i++) username = `${base.slice(0, 24)}_${i}`;
    const info = db.prepare(
      'INSERT INTO users (name, username, email, password_hash, role, avatar_url, favorite_genres, email_verified_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(cleanName, username, email, randomHash, 'artist', String(payload.picture || '') || null, '[]', now, now);
    const userId = info.lastInsertRowid;
    db.prepare('INSERT INTO artists (name, user_id, created_at) VALUES (?,?,?)').run(cleanName, userId, now);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  }
  if (!user.email_verified_at) {
    db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(new Date().toISOString(), user.id);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  }
  const token = signToken(user);
  setSessionCookie(req, res, token);
  res.json({ token, user: publicUser(user) });
}));

router.post('/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

router.put('/auth/preferences', authMiddleware, (req, res) => {
  const { favoriteGenres, username } = req.body || {};
  const user = req.user;

  if (username !== undefined) {
    const cleanUsername = String(username).trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 30 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
      return res.status(400).json({ error: 'Username must be 3-30 characters with letters, numbers, and underscores only' });
    }
    const taken = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id != ?').get(cleanUsername, user.id);
    if (taken) return res.status(400).json({ error: 'This username is already taken' });
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(cleanUsername, user.id);
  }

  if (favoriteGenres !== undefined) {
    if (!Array.isArray(favoriteGenres) || favoriteGenres.length === 0) {
      return res.status(400).json({ error: 'Please select at least 1 favorite genre' });
    }
    if (favoriteGenres.length > 3) {
      return res.status(400).json({ error: 'You can select at most 3 favorite genres' });
    }
    const valid = normalizeFavoriteGenres(favoriteGenres);
    db.prepare('UPDATE users SET favorite_genres = ? WHERE id = ?').run(JSON.stringify(valid), user.id);
  }

  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  res.json({ user: publicUser(updated) });
});

router.get('/auth/me', authMiddleware, (req, res) => {
  const artist = artistForUser(req.user.id);
  res.json({ user: publicUser(req.user), artist });
});

// ============================== DATA RIGHTS: EXPORT & ERASURE ==============================
const accountRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, message: 'Too many account requests, try again later' });

router.get('/account/export', authMiddleware, (req, res) => {
  const id = req.user.id;
  const user = publicUser(req.user);
  const artist = artistForUser(id);
  const songs = db.prepare('SELECT id, title, artist_name, genre, file_path, source_url, provider, external_id, is_public, plays, downloads, created_at FROM songs WHERE uploaded_by = ?').all(id);
  const albums = db.prepare('SELECT id, title, release_year, genre, cover_url FROM albums WHERE uploaded_by = ?').all(id);
  const playlists = db.prepare('SELECT id, name, description, created_at FROM playlists WHERE user_id = ?').all(id);
  const favorites = db.prepare('SELECT song_id, created_at FROM favorites WHERE user_id = ?').all(id);
  const podcastSubs = db.prepare('SELECT podcast_id, created_at FROM podcast_subscriptions WHERE user_id = ?').all(id);
  const savedEpisodes = db.prepare('SELECT episode_id, created_at FROM saved_episodes WHERE user_id = ?').all(id);
  const playlistSongs = playlists.length
    ? db.prepare(`SELECT playlist_id, song_id, position FROM playlist_songs WHERE playlist_id IN (${playlists.map(() => '?').join(',')})`).all(...playlists.map((p) => p.id))
    : [];
  const consent = {
    terms_at: req.user.consent_terms_at || null,
    age_at: req.user.consent_age_at || null,
    cookie_at: req.user.consent_cookie_at || null
  };
  res.json({
    exported_at: new Date().toISOString(),
    user,
    artist,
    consent,
    counts: { songs: songs.length, albums: albums.length, playlists: playlists.length },
    songs,
    albums,
    playlists,
    playlist_songs: playlistSongs,
    favorites,
    podcast_subscriptions: podcastSubs,
    saved_episodes: savedEpisodes
  });
});

router.delete('/account', authMiddleware, accountRateLimit, wrap(async (req, res) => {
  const id = req.user.id;
  const { password, confirm } = req.body || {};
  // Require explicit confirmation: either password verification or typed handle
  if (confirm !== 'DELETE' && confirm !== req.user.username) {
    if (!password) return res.status(400).json({ error: 'Please type DELETE or provide your password to confirm deletion' });
    const ok = await verifyPassword(String(password), req.user.password_hash);
    if (!ok) return res.status(403).json({ error: 'Password is incorrect — account not deleted' });
  }

  // Collect file names before deleting rows so we can remove from storage
  const songFiles = db.prepare('SELECT file_path, cover_url FROM songs WHERE uploaded_by = ?').all(id);
  const albumCovers = db.prepare('SELECT cover_url FROM albums WHERE uploaded_by = ?').all(id);
  const playlistCovers = db.prepare('SELECT cover_url FROM playlists WHERE user_id = ?').all(id);
  const artistCovers = db.prepare('SELECT cover_url FROM artists WHERE user_id = ?').all(id);

  const namesToRemove = [];
  for (const r of [...songFiles, ...albumCovers, ...playlistCovers, ...artistCovers]) {
    for (const key of ['file_path', 'cover_url']) {
      const v = r[key];
      if (!v || typeof v !== 'string') continue;
      const m = /^\/media\/uploads\/([^/?#]+)$/.exec(v);
      if (m) namesToRemove.push(m[1]);
    }
  }

  db.transaction(() => {
    // User content
    db.prepare('DELETE FROM favorites WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM saved_episodes WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM podcast_subscriptions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM episode_progress WHERE user_id = ?').run(id);
    // Remove user from playlist members, delete owned playlists and their links
    const owned = db.prepare('SELECT id FROM playlists WHERE user_id = ?').all(id).map((r) => r.id);
    if (owned.length) {
      db.prepare(`DELETE FROM playlist_songs WHERE playlist_id IN (${owned.map(() => '?').join(',')})`).run(...owned);
      db.prepare('DELETE FROM playlists WHERE user_id = ?').run(id);
    }
    db.prepare('DELETE FROM playlist_songs WHERE playlist_id IN (SELECT id FROM playlists WHERE user_id = ?)').run(id);
    // Songs / albums (uploaded_by is nullable; set to NULL where not hard-deleting would orphan — delete them instead)
    db.prepare('DELETE FROM songs WHERE uploaded_by = ?').run(id);
    db.prepare('DELETE FROM albums WHERE uploaded_by = ?').run(id);
    db.prepare('DELETE FROM artists WHERE user_id = ?').run(id);
    // Finally the user
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  })();

  // Best-effort bucket/local file cleanup (do not fail the request if it flakes)
  for (const name of [...new Set(namesToRemove)]) {
    try { await storage.remove(name); } catch {}
    try { releaseMedia(name); } catch {}
  }

  // Also attempt to remove any lyrics/song meta left by foreign keys (no-op if FK cascaded)
  res.json({ deleted: true, removed_files: namesToRemove.length });
}));

// ============================== ADMIN ==============================
// All /admin routes require an admin JWT. The analytics overview powers the
// admin dashboard's "Analysis" tab; the technical endpoints power the
// "Technical" tab (edit/ban any track, manage users).

router.get('/admin/overview', authMiddleware, requireAdmin, (req, res) => {
  const users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  const artists = db.prepare('SELECT COUNT(*) c FROM artists').get().c;
  const songs = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
  const publicSongs = db.prepare('SELECT COUNT(*) c FROM songs WHERE is_public = 1').get().c;
  const privateSongs = songs - publicSongs;
  const bannedOrDeleted = 0; // placeholder for future soft-ban flag
  const plays = db.prepare('SELECT COALESCE(SUM(plays),0) v FROM songs').get().v;
  const downloads = db.prepare('SELECT COALESCE(SUM(downloads),0) v FROM songs').get().v;
  const albums = db.prepare('SELECT COUNT(*) c FROM albums').get().c;
  const playlists = db.prepare('SELECT COUNT(*) c FROM playlists').get().c;
  const podcasts = db.prepare('SELECT COUNT(*) c FROM podcasts').get().c;
  const episodes = db.prepare('SELECT COUNT(*) c FROM episodes').get().c;
  const favorites = db.prepare('SELECT COUNT(*) c FROM favorites').get().c;

  // Recent sign-ups (last 7 days) and recent uploads
  const recentUsers = db.prepare("SELECT id, name, username, email, role, created_at FROM users ORDER BY datetime(created_at) DESC LIMIT 10").all();
  const recentSongs = db.prepare('SELECT s.id, s.title, s.genre, s.is_public, s.plays, s.created_at, a.name artist_name, u.username uploaded_by_username FROM songs s LEFT JOIN artists a ON a.id = s.artist_id LEFT JOIN users u ON u.id = s.uploaded_by ORDER BY datetime(s.created_at) DESC LIMIT 10').all();

  // Top genres
  const topGenres = db.prepare('SELECT genre, COUNT(*) c FROM songs WHERE genre IS NOT NULL AND genre != "" GROUP BY genre ORDER BY c DESC LIMIT 6').all();

  // Site health / storage
  const safety = dataSafety({ remote: storage.remote });
  let storageInfo = { ...safety, describe: storage.describe() };
  let uploadsOnDisk = 0;
  try { uploadsOnDisk = fs.readdirSync(uploadsDir).length; } catch {}

  // Quick counts for “people on site” – total users is the closest we have without live presence.
  // We also report how many have been active via recent uploads/plays.
  res.json({
    counts: { users, artists, songs, publicSongs, privateSongs, bannedOrDeleted, plays, downloads, albums, playlists, podcasts, episodes, favorites, uploadsOnDisk },
    recentUsers: recentUsers.map(u => publicUser(u)),
    recentSongs,
    topGenres,
    storage: storageInfo,
    generated_at: new Date().toISOString()
  });
});

router.get('/admin/users', authMiddleware, requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  let where = '';
  let params = [];
  if (q) {
    where = 'WHERE LOWER(name) LIKE ? OR LOWER(username) LIKE ? OR LOWER(email) LIKE ?';
    const like = `%${q.toLowerCase()}%`;
    params = [like, like, like];
  }
  const rows = db.prepare(`SELECT id, name, username, email, role, avatar_url, favorite_genres, consent_terms_at, consent_age_at, created_at FROM users ${where} ORDER BY datetime(created_at) DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) c FROM users ${where}`).get(...params).c;
  res.json({ users: rows.map(u => ({ ...publicUser(u), consent_terms_at: u.consent_terms_at, consent_age_at: u.consent_age_at, created_at: u.created_at })), total, limit, offset });
});

router.delete('/admin/users/:id', authMiddleware, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own admin account' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role === 'admin') return res.status(403).json({ error: 'Cannot delete another admin' });
  // Reuse the account deletion logic but for any user (without password check)
  const songFiles = db.prepare('SELECT file_path, cover_url FROM songs WHERE uploaded_by = ?').all(id);
  const namesToRemove = [];
  for (const r of songFiles) {
    for (const k of ['file_path', 'cover_url']) {
      const v = r[k]; if (!v) continue; const m = /^\/media\/uploads\/([^/?#]+)$/.exec(v); if (m) namesToRemove.push(m[1]);
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM favorites WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM saved_episodes WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM podcast_subscriptions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM episode_progress WHERE user_id = ?').run(id);
    const owned = db.prepare('SELECT id FROM playlists WHERE user_id = ?').all(id).map(r=>r.id);
    if (owned.length) {
      db.prepare(`DELETE FROM playlist_songs WHERE playlist_id IN (${owned.map(()=>'?').join(',')})`).run(...owned);
      db.prepare('DELETE FROM playlists WHERE user_id = ?').run(id);
    }
    db.prepare('DELETE FROM songs WHERE uploaded_by = ?').run(id);
    db.prepare('DELETE FROM albums WHERE uploaded_by = ?').run(id);
    db.prepare('DELETE FROM artists WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  })();
  for (const name of [...new Set(namesToRemove)]) { try{ storage.remove(name);}catch{} try{ releaseMedia(name);}catch{} }
  res.json({ deleted: true, id });
});

router.get('/admin/songs', authMiddleware, requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const visibility = String(req.query.visibility || '').trim(); // all | public | private
  let where = [];
  let params = [];
  if (q) {
    const { sql, params: p } = searchClause(['s.title', 'a.name', 's.genre', 's.producers', 's.featured'], q);
    if (sql) { where.push(`(${sql})`); params.push(...p); }
  }
  if (visibility === 'public') where.push('s.is_public = 1');
  else if (visibility === 'private') where.push('s.is_public = 0');
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title, u.username uploaded_by_username, u.name uploaded_by_name
    FROM songs s
    LEFT JOIN artists a ON a.id = s.artist_id
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN users u ON u.id = s.uploaded_by
    ${whereSql}
    ORDER BY datetime(s.created_at) DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
  const total = db.prepare(`
    SELECT COUNT(*) c FROM songs s LEFT JOIN artists a ON a.id = s.artist_id ${whereSql}
  `).get(...params).c;
  res.json({ songs: rows, total, limit, offset });
});

router.put('/admin/songs/:id', authMiddleware, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid song id' });
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Song not found' });
  const { title, genre, is_public, artist_name, release_year, album_number, producers, featured } = req.body || {};
  const updates = [];
  const vals = [];
  if (title !== undefined) {
    const t = String(title).trim().slice(0, 200);
    if (!t) return res.status(400).json({ error: 'Title cannot be empty' });
    updates.push('title = ?'); vals.push(t);
  }
  if (genre !== undefined) {
    updates.push('genre = ?'); vals.push(cleanGenre(genre));
  }
  if (is_public !== undefined) {
    const v = is_public === true || is_public === 1 || is_public === '1' || String(is_public).toLowerCase() === 'public' ? 1 : 0;
    updates.push('is_public = ?'); vals.push(v);
  }
  if (artist_name !== undefined) {
    const an = String(artist_name).trim().slice(0, 120);
    if (an) {
      // Update the linked artist's name if there is one, otherwise create/link is out of scope.
      if (song.artist_id) db.prepare('UPDATE artists SET name = ? WHERE id = ?').run(an, song.artist_id);
    }
  }
  if (release_year !== undefined) {
    updates.push('release_year = ?'); vals.push(cleanReleaseYear(release_year));
  }
  if (album_number !== undefined) {
    updates.push('album_number = ?'); vals.push(cleanAlbumNumber(album_number));
  }
  if (producers !== undefined) {
    updates.push('producers = ?'); vals.push(cleanArtistList(producers));
  }
  if (featured !== undefined) {
    updates.push('featured = ?'); vals.push(cleanArtistList(featured));
  }
  if (!updates.length) return res.status(400).json({ error: 'No changes supplied' });
  vals.push(id);
  db.prepare(`UPDATE songs SET ${updates.join(', ')} WHERE id = ?`).run(...vals);
  relinkSongCredits(id, [
    ...(producers !== undefined ? [['producer', producers]] : []),
    ...(featured !== undefined ? [['featured', featured]] : [])
  ]);
  const updated = db.prepare('SELECT s.*, a.name artist_name FROM songs s LEFT JOIN artists a ON a.id = s.artist_id WHERE s.id = ?').get(id);
  res.json({ song: updated });
});

router.delete('/admin/songs/:id', authMiddleware, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid song id' });
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Song not found' });
  const names = [];
  for (const k of ['file_path', 'cover_url']) {
    const v = song[k]; if (!v) continue; const m = /^\/media\/uploads\/([^/?#]+)$/.exec(v); if (m) names.push(m[1]);
  }
  db.prepare('DELETE FROM songs WHERE id = ?').run(id);
  // Playlist links cascade via FK, but clean up manually as well
  db.prepare('DELETE FROM playlist_songs WHERE song_id = ?').run(id);
  db.prepare('DELETE FROM favorites WHERE song_id = ?').run(id);
  for (const n of names) { try{ storage.remove(n);}catch{} try{ releaseMedia(n);}catch{} }
  res.json({ deleted: true, id });
});

router.post('/admin/songs/:id/ban', authMiddleware, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid song id' });
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Song not found' });
  const banned = db.prepare('UPDATE songs SET is_public = 0 WHERE id = ?').run(id).changes;
  res.json({ banned: !!banned, id, is_public: 0 });
});

router.post('/admin/songs/:id/unban', authMiddleware, requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid song id' });
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Song not found' });
  db.prepare('UPDATE songs SET is_public = 1 WHERE id = ?').run(id);
  res.json({ unbanned: true, id, is_public: 1 });
});

// ============================== STATS & RECOMMENDATIONS ==============================
router.get('/stats', optionalAuth, (req, res) => {
  const own = req.user ? artistForUser(req.user.id) : null;
  const ownArtistId = own ? own.id : -1;

  let songVisibilityWhere = 'WHERE s.is_public = 1';
  let songCountWhere = 'WHERE is_public = 1';
  const songParams = [];
  const countParams = [];

  if (req.user) {
    if (req.user.role === 'admin') {
      songVisibilityWhere = '';
      songCountWhere = '';
    } else {
      songVisibilityWhere = 'WHERE (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ?)';
      songParams.push(req.user.id, ownArtistId);
      songCountWhere = 'WHERE (is_public = 1 OR uploaded_by = ? OR artist_id = ?)';
      countParams.push(req.user.id, ownArtistId);
    }
  }

  const songs = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(plays),0) plays, COALESCE(SUM(downloads),0) downloads FROM songs ${songCountWhere}`).get(...countParams);
  // Artists that actually have music the caller can see (profiles are created at sign-up).
  const artists = db.prepare(`SELECT COUNT(DISTINCT artist_id) c FROM songs ${songCountWhere}`).get(...countParams).c;
  const albums = db.prepare('SELECT COUNT(*) c FROM albums').get().c;
  const playlists = db.prepare('SELECT COUNT(*) c FROM playlists').get().c;
  const podcasts = db.prepare('SELECT COUNT(*) c FROM podcasts').get().c;
  const episodes = db.prepare('SELECT COUNT(*) c FROM episodes').get().c;

  const top = db.prepare(
    `SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
     FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
     ${songVisibilityWhere}
     ORDER BY s.plays DESC LIMIT 6`
  ).all(...songParams);

  const recent = db.prepare(
    `SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
     FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
     ${songVisibilityWhere}
     ORDER BY s.created_at DESC, s.id DESC LIMIT 8`
  ).all(...songParams);

  // Recent public uploads (published for everyone)
  const communityUploads = db.prepare(
    `SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover, u.name uploader_name, u.username uploader_username
     FROM songs s
     JOIN artists a ON a.id = s.artist_id
     LEFT JOIN albums al ON al.id = s.album_id
     LEFT JOIN users u ON u.id = s.uploaded_by
     WHERE s.is_public = 1 AND (s.uploaded_by IS NOT NULL OR s.file_path LIKE '/media/uploads/%')
     ORDER BY s.created_at DESC, s.id DESC LIMIT 10`
  ).all();

  // Current user's own uploads (both public and private)
  let myUploads = [];
  if (req.user) {
    myUploads = db.prepare(
      `SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
       FROM songs s
       JOIN artists a ON a.id = s.artist_id
       LEFT JOIN albums al ON al.id = s.album_id
       WHERE (s.uploaded_by = ? OR s.artist_id = ?)
       ORDER BY s.created_at DESC, s.id DESC LIMIT 10`
    ).all(req.user.id, ownArtistId);
  }

  const genreRows = db.prepare(
    `SELECT genre, COUNT(*) c FROM songs ${songCountWhere ? songCountWhere + ' AND genre IS NOT NULL' : 'WHERE genre IS NOT NULL'} GROUP BY genre ORDER BY c DESC`
  ).all(...countParams);

  let favs = new Set();
  if (req.user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(req.user.id);
    favs = new Set(f.map(r => r.song_id));
  }
  const topWithFav = top.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));
  const recentWithFav = recent.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));
  const communityWithFav = communityUploads.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));
  const myWithFav = myUploads.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));

  const userGenres = req.user && req.user.favorite_genres ? parseGenres(req.user.favorite_genres) : [];
  let recommended = [];

  if (userGenres.length > 0) {
    const genreFilter = favoriteGenreFilter(userGenres);
    const recWhere = songVisibilityWhere ? `${songVisibilityWhere} AND ${genreFilter.sql}` : `WHERE ${genreFilter.sql}`;
    recommended = db.prepare(`
      SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
      FROM songs s
      JOIN artists a ON a.id = s.artist_id
      LEFT JOIN albums al ON al.id = s.album_id
      ${recWhere}
      ORDER BY s.plays DESC, s.created_at DESC
      LIMIT 10
    `).all(...songParams, ...genreFilter.params);
  }

  // Fallback if not enough matching tracks
  if (recommended.length < 4) {
    const existing = new Set(recommended.map(s => s.id));
    const popular = db.prepare(`
      SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
      FROM songs s
      JOIN artists a ON a.id = s.artist_id
      LEFT JOIN albums al ON al.id = s.album_id
      ${songVisibilityWhere}
      ORDER BY s.plays DESC LIMIT 8
    `).all(...songParams);
    for (const p of popular) {
      if (!existing.has(p.id) && recommended.length < 8) {
        recommended.push(p);
        existing.add(p.id);
      }
    }
  }
  const recWithFav = recommended.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));

  res.json({
    songs: songs.c, plays: songs.plays, downloads: songs.downloads,
    artists, albums, playlists, podcasts, episodes,
    top: topWithFav, recent: recentWithFav,
    community_uploads: communityWithFav, my_uploads: myWithFav,
    recommended: recWithFav, user_genres: userGenres, genres: genreRows
  });
});

router.get('/songs/recommended', optionalAuth, (req, res) => {
  const user = req.user;
  const genres = (user && user.favorite_genres) ? parseGenres(user.favorite_genres) : [];
  const own = user ? artistForUser(user.id) : null;
  const ownArtistId = own ? own.id : -1;

  let songVisibilityWhere = 'WHERE s.is_public = 1';
  const songParams = [];
  if (user) {
    if (user.role === 'admin') {
      songVisibilityWhere = '';
    } else {
      songVisibilityWhere = 'WHERE (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ?)';
      songParams.push(user.id, ownArtistId);
    }
  }

  let favs = new Set();
  if (user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(user.id);
    favs = new Set(f.map(r => r.song_id));
  }

  let songs = [];
  if (genres.length > 0) {
    const genreFilter = favoriteGenreFilter(genres);
    const where = songVisibilityWhere ? `${songVisibilityWhere} AND ${genreFilter.sql}` : `WHERE ${genreFilter.sql}`;
    songs = db.prepare(`
      SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
      FROM songs s
      JOIN artists a ON a.id = s.artist_id
      LEFT JOIN albums al ON al.id = s.album_id
      ${where}
      ORDER BY s.plays DESC, s.created_at DESC
      LIMIT 20
    `).all(...songParams, ...genreFilter.params);
  }

  if (songs.length < 5) {
    const existingIds = new Set(songs.map(s => s.id));
    const fallback = db.prepare(`
      SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
      FROM songs s
      JOIN artists a ON a.id = s.artist_id
      LEFT JOIN albums al ON al.id = s.album_id
      ${songVisibilityWhere}
      ORDER BY s.plays DESC, s.created_at DESC
      LIMIT 15
    `).all(...songParams);
    for (const s of fallback) {
      if (!existingIds.has(s.id) && songs.length < 15) {
        songs.push(s);
        existingIds.add(s.id);
      }
    }
  }

  res.json({
    recommendations: songs.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 })),
    count: songs.length,
    user_genres: genres
  });
});

// ============================== SONGS ==============================
router.get('/songs', optionalAuth, (req, res) => {
  const { q, artist_id, album_id, genre, sort, visibility } = req.query;
  const where = [];
  const params = [];

  const own = req.user ? artistForUser(req.user.id) : null;
  const ownArtistId = own ? own.id : -1;

  if (req.query.mine === '1') {
    if (!req.user) {
      return res.json([]);
    }
    where.push('(s.uploaded_by = ? OR s.artist_id = ?)');
    params.push(req.user.id, ownArtistId);
    if (visibility === 'public' || req.query.public === '1') {
      where.push('s.is_public = 1');
    } else if (visibility === 'private' || req.query.private === '1') {
      where.push('s.is_public = 0');
    }
  } else {
    if (visibility === 'public' || req.query.public === '1') {
      where.push('s.is_public = 1');
    } else if (visibility === 'private' || req.query.private === '1') {
      if (!req.user) {
        return res.json([]);
      }
      where.push('s.is_public = 0');
      if (req.user.role !== 'admin') {
        where.push('(s.uploaded_by = ? OR s.artist_id = ?)');
        params.push(req.user.id, ownArtistId);
      }
    } else {
      if (!req.user) {
        where.push('s.is_public = 1');
      } else if (req.user.role !== 'admin') {
        where.push('(s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ?)');
        params.push(req.user.id, ownArtistId);
      }
    }
  }

  if (req.query.uploaded === '1') {
    where.push('(s.uploaded_by IS NOT NULL OR s.file_path LIKE \'/media/uploads/%\')');
  }

  // Free-text search: every word must match the track title, the artist or the genre.
  const search = searchClause(['s.title', 'a.name', 's.genre', 's.producers', 's.featured'], q);
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  if (artist_id) { where.push('s.artist_id = ?'); params.push(artist_id); }
  if (album_id) { where.push('s.album_id = ?'); params.push(album_id); }
  if (genre) { where.push('s.genre = ?'); params.push(genre); }

  // created_at only has one-second resolution (a bulk import shares it), so every
  // order falls back to the id to keep "newest first" truly newest first.
  let order = 's.created_at DESC';
  if (sort === 'plays') order = 's.plays DESC, s.created_at DESC';
  if (sort === 'downloads') order = 's.downloads DESC, s.created_at DESC';
  if (sort === 'title') order = 's.title ASC';
  order += ', s.id DESC';

  const rows = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title, al.cover_url album_cover
    FROM songs s
    JOIN artists a ON a.id = s.artist_id
    LEFT JOIN albums al ON al.id = s.album_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${order}
  `).all(...params);

  let favs = new Set();
  if (req.user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(req.user.id);
    favs = new Set(f.map(r => r.song_id));
  }
  const result = rows.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 }));
  res.json(result);
});

router.get('/songs/:id', optionalAuth, (req, res) => {
  const s = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title
    FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
    WHERE s.id = ?
  `).get(req.params.id);
  if (!s || !canAccessSong(req, s)) return res.status(404).json({ error: 'Song not found' });
  let isFavorite = 0;
  if (req.user) {
    const fav = db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND song_id = ?').get(req.user.id, s.id);
    isFavorite = fav ? 1 : 0;
  }
  res.json({ ...s, is_favorite: isFavorite });
});

// Resolve a pasted track link before it is saved: recognises embeddable YouTube videos
// (and fills in title / channel / artwork from YouTube's keyless oEmbed endpoint) and
// explains why Spotify, Apple Music and friends cannot be added.
router.post('/link-preview', authMiddleware, linkPreviewRateLimit, wrap(async (req, res) => {
  const url = (req.body && req.body.url) || '';
  if (!String(url).trim()) return res.status(400).json({ error: 'Paste a track link first' });
  const preview = await describeLink(url);
  res.json(preview);
}));

// Bulk import is intentionally limited to ten files per request. Audio stays in Pulse storage;
// only upload music you own or are authorized to make available.
router.post('/songs/import', authMiddleware, upload.array('audio', 10), keepUploads, (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Choose at least one audio file' });
  const artistId = resolveUploadArtist(req, req.body);
  const albumId = resolveUploadAlbum(artistId, req.body, req.user.id);
  const genre = cleanGenre(req.body.genre);

  let defaultIsPublic = 1;
  if (req.body.is_public !== undefined) {
    const val = String(req.body.is_public).toLowerCase();
    defaultIsPublic = (val === '0' || val === 'false' || val === 'private') ? 0 : 1;
  }

  let metadata = [];
  try {
    metadata = req.body.metadata ? JSON.parse(req.body.metadata) : [];
    if (!Array.isArray(metadata)) throw new Error('Metadata must be a list');
  } catch {
    return res.status(400).json({ error: 'Track metadata is invalid' });
  }
  const insert = db.prepare(`INSERT INTO songs (title, artist_id, album_id, genre, duration_seconds, file_path, uploaded_by, is_public, release_year, album_number, producers, featured)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const getSong = db.prepare(`SELECT s.*, a.name artist_name, al.title album_title FROM songs s
    JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id WHERE s.id = ?`);
  const imported = db.transaction(() => files.map((file, index) => {
    const meta = metadata[index] || {};
    const fallbackTitle = path.basename(file.originalname, path.extname(file.originalname)).replace(/[-_]+/g, ' ').trim();
    const title = String(meta.title || fallbackTitle || 'Untitled track').trim().slice(0, 250) || 'Untitled track';
    const trackGenre = cleanGenre(meta.genre || genre);
    const trackYear = cleanReleaseYear(meta.release_year ?? req.body.release_year);
    const trackNumber = cleanAlbumNumber(meta.album_number ?? req.body.album_number);
    const trackProducers = cleanArtistList(meta.producers ?? req.body.producers);
    const trackFeatured = cleanArtistList(meta.featured ?? req.body.featured);
    let trackIsPublic = defaultIsPublic;
    if (meta.is_public !== undefined) {
      const v = String(meta.is_public).toLowerCase();
      trackIsPublic = (v === '0' || v === 'false' || v === 'private') ? 0 : 1;
    }
    const duration = wavDuration(file.path) || 0;
    const id = insert.run(title, artistId, albumId, trackGenre, duration, '/media/uploads/' + file.filename, req.user.id, trackIsPublic, trackYear, trackNumber, trackProducers, trackFeatured).lastInsertRowid;
    relinkSongCredits(id, [
      ['artist', meta.artist_name || req.body.artist_name],
      ['producer', meta.producers || req.body.producers],
      ['featured', meta.featured || req.body.featured]
    ]);
    return getSong.get(id);
  }))();
  res.status(201).json({ imported, count: imported.length });
});

router.post('/songs', authMiddleware, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), keepUploads, (req, res) => {
  const body = req.body;
  const title = (body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Title is required' });

  // resolve artist — a typed name can be brand-new or belong to another profile
  const artistId = resolveUploadArtist(req, body);

  const audioFile = req.files && req.files.audio && req.files.audio[0];
  const coverFile = req.files && req.files.cover && req.files.cover[0];
  let filePath = null;
  if (audioFile) filePath = '/media/uploads/' + audioFile.filename;
  let sourceUrl = sanitizeSourceUrl(body.source_url);
  const linked = readLinkedFields(body);
  if (!filePath && !sourceUrl && !linked) {
    return res.status(400).json({ error: 'Choose an audio file, link a YouTube track, or provide an approved HTTPS playback URL' });
  }
  // A linked track owns no media: it plays through the provider's embed player.
  if (linked) { filePath = null; sourceUrl = null; }

  const duration = wavDuration(audioFile ? audioFile.path : '') || parseFloat(body.duration) || 0;
  const albumId = resolveUploadAlbum(artistId, body, req.user.id);

  let coverUrl = null;
  if (coverFile) coverUrl = '/media/uploads/' + coverFile.filename;
  else if (body.cover_url) coverUrl = sanitizeRemoteImage(body.cover_url);
  else if (albumId) {
    const own = db.prepare('SELECT cover_url FROM albums WHERE id = ?').get(albumId);
    coverUrl = (own && own.cover_url) || null;
  }

  let isPublic = 1;
  if (body.is_public !== undefined) {
    const val = String(body.is_public).toLowerCase();
    isPublic = (val === '0' || val === 'false' || val === 'private') ? 0 : 1;
  }

  const info = db.prepare(
    `INSERT INTO songs (title, artist_id, album_id, genre, duration_seconds, file_path, source_url, provider, external_id, cover_url, uploaded_by, is_public, release_year, album_number, producers, featured)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    title, artistId, albumId, cleanGenre(body.genre), duration, filePath, sourceUrl,
    linked ? linked.provider : null, linked ? linked.external_id : null,
    coverUrl, req.user.id, isPublic,
    cleanReleaseYear(body.release_year), cleanAlbumNumber(body.album_number),
    cleanArtistList(body.producers), cleanArtistList(body.featured)
  );
  // Every comma-separated name — the main artist's extras, producers, featuring —
  // gets its own profile and a credit row, so all of them own the track in their libraries.
  relinkSongCredits(info.lastInsertRowid, [
    ['artist', body.artist_name],
    ['producer', body.producers],
    ['featured', body.featured]
  ]);

  const s = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title
    FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id WHERE s.id = ?
  `).get(info.lastInsertRowid);
  res.status(201).json(s);
});

router.patch('/songs/:id/visibility', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Song not found' });
  if (!songOwnerIs(req, existing)) return res.status(403).json({ error: 'Not allowed' });

  let isPublic;
  if (req.body && req.body.is_public !== undefined) {
    const val = String(req.body.is_public).toLowerCase();
    isPublic = (val === '0' || val === 'false' || val === 'private') ? 0 : 1;
  } else {
    isPublic = existing.is_public ? 0 : 1;
  }

  db.prepare('UPDATE songs SET is_public = ? WHERE id = ?').run(isPublic, existing.id);
  const updated = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title
    FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id WHERE s.id = ?
  `).get(existing.id);
  res.json(updated);
});

router.put('/songs/:id', authMiddleware, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), keepUploads, (req, res) => {
  const existing = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Song not found' });
  if (!songOwnerIs(req, existing)) return res.status(403).json({ error: 'Not allowed' });

  const body = req.body;
  const title = body.title != null ? (body.title || '').trim() : existing.title;
  let artistId;
  const typedArtistNames = splitArtistNames(body.artist_name);
  if (typedArtistNames.length) {
    // re-typing the owner links to the existing profile or creates a new one;
    // the first name owns the track, the rest become extra artist credits
    artistId = findOrCreateArtist(typedArtistNames[0]).id;
  } else if (body.artist_id) {
    // explicitly changing the attributed artist requires owning that profile
    artistId = parseInt(body.artist_id, 10) || existing.artist_id;
    if (!artistOwnerIs(req, artistId)) return res.status(403).json({ error: 'Not allowed' });
  } else {
    // artist untouched - keep the attributed profile
    artistId = existing.artist_id;
  }

  const albumId = body.album_id !== undefined
    ? (body.album_id ? parseInt(body.album_id, 10) : null)
    : (body.album_title !== undefined ? resolveUploadAlbum(artistId, body, req.user.id) : existing.album_id);
  const audioFile = req.files && req.files.audio && req.files.audio[0];
  const coverFile = req.files && req.files.cover && req.files.cover[0];

  let filePath = existing.file_path;
  if (audioFile) filePath = '/media/uploads/' + audioFile.filename;
  let sourceUrl = body.source_url !== undefined ? sanitizeSourceUrl(body.source_url) : existing.source_url;

  // A track plays from exactly one place: an uploaded file, a linked embed, or a
  // direct licensed URL. Giving it a file or a link clears the others.
  let linked = existing.provider && existing.external_id
    ? { provider: existing.provider, external_id: existing.external_id }
    : null;
  if (body.provider !== undefined) linked = readLinkedFields(body); // an empty value clears the link
  if (audioFile) linked = null;
  if (linked) {
    filePath = null;
    if (body.provider !== undefined) sourceUrl = sanitizeSourceUrl(body.source_url);
  }
  if (!filePath && !sourceUrl && !linked) return res.status(400).json({ error: 'A playable audio source is required' });
  let duration = existing.duration_seconds;
  if (audioFile) duration = wavDuration(audioFile.path) || parseFloat(body.duration) || duration;

  let coverUrl = existing.cover_url;
  if (coverFile) coverUrl = '/media/uploads/' + coverFile.filename;
  else if (body.cover_url !== undefined && body.cover_url) coverUrl = sanitizeRemoteImage(body.cover_url);

  let isPublic = existing.is_public ?? 1;
  if (body.is_public !== undefined) {
    const val = String(body.is_public).toLowerCase();
    isPublic = (val === '0' || val === 'false' || val === 'private') ? 0 : 1;
  }

  db.prepare(
    `UPDATE songs SET title=?, artist_id=?, album_id=?, genre=?, duration_seconds=?, file_path=?, source_url=?, provider=?, external_id=?, cover_url=?, is_public=?, release_year=?, album_number=?, producers=?, featured=? WHERE id=?`
  ).run(
    title, artistId, albumId, body.genre !== undefined ? cleanGenre(body.genre) : existing.genre, duration,
    filePath, sourceUrl, linked ? linked.provider : null, linked ? linked.external_id : null,
    coverUrl, isPublic,
    body.release_year !== undefined ? cleanReleaseYear(body.release_year) : existing.release_year,
    body.album_number !== undefined ? cleanAlbumNumber(body.album_number) : existing.album_number,
    body.producers !== undefined ? cleanArtistList(body.producers) : existing.producers,
    body.featured !== undefined ? cleanArtistList(body.featured) : existing.featured,
    existing.id
  );
  relinkSongCredits(existing.id, [
    ...(body.artist_name !== undefined ? [['artist', body.artist_name]] : []),
    ...(body.producers !== undefined ? [['producer', body.producers]] : []),
    ...(body.featured !== undefined ? [['featured', body.featured]] : [])
  ]);
  // Files that this edit replaced: the audio only when it was swapped for a link, the cover when replaced.
  releaseMedia([
    (audioFile || linked) && existing.file_path !== filePath ? existing.file_path : null,
    coverFile && existing.cover_url !== coverUrl ? existing.cover_url : null
  ]);

  const s = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title
    FROM songs s JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id WHERE s.id = ?
  `).get(existing.id);
  res.json(s);
});

router.delete('/songs/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Song not found' });
  if (!songOwnerIs(req, existing)) return res.status(403).json({ error: 'Not allowed' });
  db.prepare('DELETE FROM songs WHERE id = ?').run(existing.id);
  releaseMedia([existing.file_path, existing.cover_url]);
  res.json({ ok: true });
});

// play + download counters
router.post('/songs/:id/play', (req, res) => {
  db.prepare('UPDATE songs SET plays = plays + 1 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Saving for offline listening is what people normally mean by "download", and it stays inside
// Pulse (the browser or app keeps its own copy). Handing out the bare audio file is a different
// thing: it leaves the platform as a plain mp3, so it is limited to the artist who uploaded the
// track (and admins), who already own that file.
router.post('/songs/:id/saved', optionalAuth, (req, res) => {
  const s = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!s || !canAccessSong(req, s)) return res.status(404).json({ error: 'No audio available' });
  db.prepare('UPDATE songs SET downloads = downloads + 1 WHERE id = ?').run(s.id);
  const row = db.prepare('SELECT downloads FROM songs WHERE id = ?').get(s.id);
  res.json({ ok: true, downloads: row.downloads });
});

router.get('/songs/:id/download', optionalAuth, (req, res, next) => {
  const s = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!s || !s.file_path) return res.status(404).json({ error: 'No audio available' });
  if (!canAccessSong(req, s)) return res.status(404).json({ error: 'No audio available' });
  if (!songOwnerIs(req, s)) {
    return res.status(403).json({
      error: 'Only the artist who uploaded this track can export the file. Save it to Pulse to listen offline.',
      code: 'save_to_pulse'
    });
  }
  db.prepare('UPDATE songs SET downloads = downloads + 1 WHERE id = ?').run(s.id);
  sendDownload(res, next, s.file_path, path.basename(s.file_path));
});

// ============================== FAVORITES ==============================
router.get('/favorites', authMiddleware, (req, res) => {
  const own = artistForUser(req.user.id);
  const ownArtistId = own ? own.id : -1;
  const where = req.user.role === 'admin'
    ? 'WHERE f.user_id = ?'
    : 'WHERE f.user_id = ? AND (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ?)';
  const params = req.user.role === 'admin' ? [req.user.id] : [req.user.id, req.user.id, ownArtistId];

  const rows = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title
    FROM favorites f JOIN songs s ON s.id = f.song_id
    JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
    ${where} ORDER BY f.created_at DESC
  `).all(...params);
  res.json(rows.map(r => ({ ...r, is_favorite: 1 })));
});

// A route id must be a plain positive integer ("12"), never "12abc", "1e3" or "-4".
const parseSongId = (raw) => (/^[1-9]\d{0,14}$/.test(String(raw)) ? Number(raw) : null);

// Liking is idempotent. A song can only be liked by someone who is allowed to see it, and the
// answer for "does not exist" and "not yours to see" is the same 404, so ids can't be probed.
router.post('/favorites/:songId', authMiddleware, (req, res) => {
  const songId = parseSongId(req.params.songId);
  if (!songId) return res.status(400).json({ error: 'Invalid song id' });
  const song = db.prepare('SELECT id, is_public, uploaded_by, artist_id FROM songs WHERE id = ?').get(songId);
  if (!canAccessSong(req, song)) return res.status(404).json({ error: 'Song not found' });
  db.prepare('INSERT OR IGNORE INTO favorites (user_id, song_id) VALUES (?,?)').run(req.user.id, song.id);
  res.json({ is_favorite: 1 });
});

// Un-liking only ever touches the caller's own row, so it needs no visibility check
// (and still works for a track that has since been made private or deleted).
router.delete('/favorites/:songId', authMiddleware, (req, res) => {
  const songId = parseSongId(req.params.songId);
  if (!songId) return res.status(400).json({ error: 'Invalid song id' });
  db.prepare('DELETE FROM favorites WHERE user_id = ? AND song_id = ?').run(req.user.id, songId);
  res.json({ is_favorite: 0 });
});

// ============================== ALBUMS ==============================
router.get('/albums', optionalAuth, (req, res) => {
  const { q, artist_id } = req.query;
  const where = [];
  const params = [];

  const own = req.user ? artistForUser(req.user.id) : null;
  const ownArtistId = own ? own.id : -1;

  const search = searchClause(['al.title', 'a.name', 'al.genre'], q);
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  if (artist_id) { where.push('al.artist_id = ?'); params.push(artist_id); }

  let countWhere = 'WHERE s.album_id = al.id AND s.is_public = 1';
  let countParams = [];
  if (req.user) {
    if (req.user.role === 'admin') {
      countWhere = 'WHERE s.album_id = al.id';
    } else {
      countWhere = 'WHERE s.album_id = al.id AND (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ? OR al.uploaded_by = ?)';
      countParams = [req.user.id, ownArtistId, req.user.id];
    }
  }

  const rows = db.prepare(`
    SELECT al.*, a.name artist_name, (SELECT COUNT(*) FROM songs s ${countWhere}) track_count
    FROM albums al JOIN artists a ON a.id = al.artist_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY al.release_year DESC, al.title ASC
  `).all(...countParams, ...params);
  res.json(rows);
});

router.get('/albums/:id', optionalAuth, (req, res) => {
  const al = db.prepare(`
    SELECT al.*, a.name artist_name FROM albums al JOIN artists a ON a.id = al.artist_id WHERE al.id = ?
  `).get(req.params.id);
  if (!al) return res.status(404).json({ error: 'Album not found' });

  let where = 's.album_id = ? AND s.is_public = 1';
  const params = [al.id];
  if (req.user) {
    if (req.user.role === 'admin') {
      where = 's.album_id = ?';
    } else {
      const own = artistForUser(req.user.id);
      const ownArtistId = own ? own.id : -1;
      // Named for the alias used by the songs query below (the album is joined as al2 there).
      where = 's.album_id = ? AND (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ? OR al2.uploaded_by = ?)';
      params.push(req.user.id, ownArtistId, req.user.id);
    }
  }

  const songs = db.prepare(`
    SELECT s.*, a.name artist_name, al2.title album_title FROM songs s
    JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al2 ON al2.id = s.album_id
    WHERE ${where} ORDER BY s.created_at ASC
  `).all(...params);

  let favs = new Set();
  if (req.user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(req.user.id);
    favs = new Set(f.map(r => r.song_id));
  }

  res.json({ ...al, songs: songs.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 })) });
});

router.post('/albums', authMiddleware, (req, res) => {
  const { title, release_year, genre } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Title is required' });
  // typed artist name wins: links to an existing profile or creates a new one
  const aId = resolveUploadArtist(req, req.body || {});
  const info = db.prepare('INSERT INTO albums (title, artist_id, release_year, genre, uploaded_by) VALUES (?,?,?,?,?)')
    .run(title, aId, release_year || new Date().getFullYear(), cleanGenre(genre), req.user.id);
  const al = db.prepare('SELECT * FROM albums WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json(al);
});

router.put('/albums/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Album not found' });
  if (!albumOwnerIs(req, existing)) return res.status(403).json({ error: 'Not allowed' });
  const b = req.body || {};
  let artistId = existing.artist_id;
  const typedArtist = normaliseArtistName(b.artist_name);
  if (typedArtist) artistId = findOrCreateArtist(typedArtist).id;
  else if (b.artist_id) artistId = parseInt(b.artist_id, 10) || existing.artist_id;
  db.prepare('UPDATE albums SET title=?, artist_id=?, release_year=?, genre=? WHERE id=?')
    .run(b.title || existing.title, artistId, b.release_year || existing.release_year, b.genre !== undefined ? (cleanGenre(b.genre) || existing.genre) : existing.genre, existing.id);
  res.json(db.prepare('SELECT * FROM albums WHERE id = ?').get(existing.id));
});

router.delete('/albums/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Album not found' });
  if (!albumOwnerIs(req, existing)) return res.status(403).json({ error: 'Not allowed' });
  db.prepare('DELETE FROM albums WHERE id = ?').run(existing.id);
  releaseMedia([existing.cover_url]);
  res.json({ ok: true });
});

// ============================== ARTISTS ==============================
router.get('/artists', optionalAuth, (req, res) => {
  const { q } = req.query;
  const search = searchClause(['a.name', 'a.genre'], q);
  const where = search.sql ? `WHERE ${search.sql}` : '';
  const params = search.params;

  const own = req.user ? artistForUser(req.user.id) : null;
  const ownArtistId = own ? own.id : -1;

  let songCountWhere = 'WHERE (s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)) AND s.is_public = 1';
  let songCountParams = [];
  if (req.user) {
    if (req.user.role === 'admin') {
      songCountWhere = 'WHERE s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)';
    } else {
      songCountWhere = 'WHERE (s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)) AND (s.is_public = 1 OR s.uploaded_by = ? OR a.user_id = ?)';
      songCountParams = [req.user.id, req.user.id];
    }
  }

  // song_count only counts tracks the caller may see, so clients can tell a profile that has
  // music (worth listing on browse pages) from one that was only created at sign-up.
  const rows = db.prepare(`
    SELECT a.*, (SELECT COUNT(*) FROM songs s ${songCountWhere}) song_count,
           (SELECT COUNT(*) FROM albums al WHERE al.artist_id = a.id) album_count
    FROM artists a ${where} ORDER BY a.followers DESC, song_count DESC, a.id ASC
  `).all(...songCountParams, ...params);
  res.json(rows);
});

router.get('/artists/:id', optionalAuth, (req, res) => {
  const own = req.user ? artistForUser(req.user.id) : null;
  const ownArtistId = own ? own.id : -1;

  let songCountWhere = 'WHERE (s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)) AND s.is_public = 1';
  let songCountParams = [];
  if (req.user) {
    if (req.user.role === 'admin') {
      songCountWhere = 'WHERE s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)';
    } else {
      songCountWhere = 'WHERE (s.artist_id = a.id OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = a.id)) AND (s.is_public = 1 OR s.uploaded_by = ? OR a.user_id = ?)';
      songCountParams = [req.user.id, req.user.id];
    }
  }

  const a = db.prepare(`
    SELECT a.*, (SELECT COUNT(*) FROM songs s ${songCountWhere}) song_count
    FROM artists a WHERE a.id = ?
  `).get(...songCountParams, req.params.id);
  if (!a) return res.status(404).json({ error: 'Artist not found' });

  // The artist's library is every track they appear on: as the main artist, a
  // producer, or a featuring artist. EXISTS keeps each track listed once.
  let where = '(s.artist_id = ? OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = ?)) AND s.is_public = 1';
  const params = [a.id, a.id];
  if (req.user) {
    if (req.user.role === 'admin') {
      where = 's.artist_id = ? OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = ?)';
    } else {
      // Named for the alias used by the songs query below (the artist is joined as a2 there).
      where = '(s.artist_id = ? OR EXISTS (SELECT 1 FROM song_credits sc WHERE sc.song_id = s.id AND sc.artist_id = ?)) AND (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ? OR a2.user_id = ?)';
      params.push(req.user.id, ownArtistId, req.user.id);
    }
  }

  const songs = db.prepare(`
    SELECT s.*, a2.name artist_name, al.title album_title FROM songs s
    JOIN artists a2 ON a2.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
    WHERE ${where} ORDER BY s.plays DESC
  `).all(...params);

  let favs = new Set();
  if (req.user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(req.user.id);
    favs = new Set(f.map(r => r.song_id));
  }

  const albums = db.prepare('SELECT * FROM albums WHERE artist_id = ? ORDER BY release_year DESC').all(a.id);
  res.json({ ...a, songs: songs.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 })), albums });
});

router.post('/artists', authMiddleware, (req, res) => {
  const { name, bio, genre, country } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const info = db.prepare('INSERT INTO artists (name, bio, genre, country) VALUES (?,?,?,?)')
    .run(name, bio || null, cleanGenre(genre), country || null);
  res.status(201).json(db.prepare('SELECT * FROM artists WHERE id = ?').get(info.lastInsertRowid));
});

router.put('/artists/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM artists WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Artist not found' });
  if (!artistOwnerIs(req, existing.id)) return res.status(403).json({ error: 'Not allowed' });
  const b = req.body || {};
  db.prepare('UPDATE artists SET name=?, bio=?, genre=?, country=? WHERE id=?')
    .run(b.name || existing.name, b.bio != null ? b.bio : existing.bio, b.genre != null ? (cleanGenre(b.genre) || existing.genre) : existing.genre, b.country != null ? b.country : existing.country, existing.id);
  res.json(db.prepare('SELECT * FROM artists WHERE id = ?').get(existing.id));
});

router.delete('/artists/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM artists WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Artist not found' });
  if (!artistOwnerIs(req, existing.id)) return res.status(403).json({ error: 'Not allowed' });
  // Removing an artist also removes their tracks and albums, so note their files before the rows go.
  const artistMedia = [
    existing.avatar_url,
    ...db.prepare('SELECT file_path, cover_url FROM songs WHERE artist_id = ?').all(existing.id).flatMap((song) => [song.file_path, song.cover_url]),
    ...db.prepare('SELECT cover_url FROM albums WHERE artist_id = ?').all(existing.id).map((album) => album.cover_url)
  ];
  db.prepare('DELETE FROM artists WHERE id = ?').run(existing.id);
  releaseMedia(artistMedia);
  res.json({ ok: true });
});

// ============================== PLAYLISTS ==============================
router.get('/playlists', authMiddleware, (req, res) => {
  const mine = req.query.mine === '1';
  const rows = db.prepare(`
    SELECT p.*, u.name creator_name,
      (SELECT COUNT(*) FROM playlist_songs ps WHERE ps.playlist_id = p.id) track_count
    FROM playlists p LEFT JOIN users u ON u.id = p.user_id
    ${mine ? 'WHERE p.user_id = ?' : ''}
    ORDER BY p.created_at DESC
  `).all(...(mine ? [req.user.id] : []));
  if (req.query.with_songs === '1') {
    const ids = db.prepare('SELECT playlist_id, song_id FROM playlist_songs');
    const map = new Map(rows.map((r) => [r.id, []]));
    for (const r of ids.all()) if (map.has(r.playlist_id)) map.get(r.playlist_id).push(r.song_id);
    return res.json(rows.map((r) => ({ ...r, song_ids: map.get(r.id) || [] })));
  }
  res.json(rows);
});

// Playlists are personal spaces (like Spotify): only the creator or an admin
// may edit, delete, or change their contents. Viewing stays open to all users.
function canManagePlaylist(req, playlist) {
  return req.user.role === 'admin' || playlist.user_id === req.user.id;
}

router.get('/playlists/:id', optionalAuth, (req, res) => {
  const p = db.prepare('SELECT p.*, u.name creator_name FROM playlists p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Playlist not found' });

  let where = 'ps.playlist_id = ? AND s.is_public = 1';
  const params = [p.id];
  if (req.user) {
    if (req.user.role === 'admin') {
      where = 'ps.playlist_id = ?';
    } else {
      const own = artistForUser(req.user.id);
      const ownArtistId = own ? own.id : -1;
      // The songs query below joins no playlists row, so the owner is looked up from the
      // playlist id rather than from an alias that is not in scope.
      where = 'ps.playlist_id = ? AND (s.is_public = 1 OR s.uploaded_by = ? OR s.artist_id = ?'
        + ' OR EXISTS (SELECT 1 FROM playlists p WHERE p.id = ps.playlist_id AND p.user_id = ?))';
      params.push(req.user.id, ownArtistId, req.user.id);
    }
  }

  const songs = db.prepare(`
    SELECT s.*, a.name artist_name, al.title album_title, ps.position
    FROM playlist_songs ps JOIN songs s ON s.id = ps.song_id
    JOIN artists a ON a.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
    WHERE ${where} ORDER BY ps.position ASC
  `).all(...params);

  let favs = new Set();
  if (req.user) {
    const f = db.prepare('SELECT song_id FROM favorites WHERE user_id = ?').all(req.user.id);
    favs = new Set(f.map(r => r.song_id));
  }

  res.json({ ...p, songs: songs.map(r => ({ ...r, is_favorite: favs.has(r.id) ? 1 : 0 })) });
});

router.post('/playlists', authMiddleware, (req, res) => {
  const { name, description } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const info = db.prepare('INSERT INTO playlists (name, description, user_id) VALUES (?,?,?)')
    .run(name, description || null, req.user.id);
  res.status(201).json(db.prepare('SELECT * FROM playlists WHERE id = ?').get(info.lastInsertRowid));
});

router.put('/playlists/:id', authMiddleware, (req, res) => {
  const p = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Playlist not found' });
  if (!canManagePlaylist(req, p)) return res.status(403).json({ error: 'Only the owner can edit this playlist' });
  const b = req.body || {};
  db.prepare('UPDATE playlists SET name=?, description=? WHERE id=?')
    .run(b.name || p.name, b.description != null ? b.description : p.description, p.id);
  res.json(db.prepare('SELECT * FROM playlists WHERE id = ?').get(p.id));
});

router.delete('/playlists/:id', authMiddleware, (req, res) => {
  const p = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Playlist not found' });
  if (!canManagePlaylist(req, p)) return res.status(403).json({ error: 'Only the owner can delete this playlist' });
  db.prepare('DELETE FROM playlists WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

router.post('/playlists/:id/songs', authMiddleware, (req, res) => {
  const p = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Playlist not found' });
  if (!canManagePlaylist(req, p)) return res.status(403).json({ error: 'Only the owner can add songs to this playlist' });
  const song = db.prepare('SELECT id FROM songs WHERE id = ?').get(req.body?.song_id);
  if (!song) return res.status(404).json({ error: 'Song not found' });
  const { song_id } = req.body || {};
  if (!song_id) return res.status(400).json({ error: 'song_id required' });
  const max = db.prepare('SELECT COALESCE(MAX(position), -1) m FROM playlist_songs WHERE playlist_id = ?').get(p.id).m;
  db.prepare('INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) VALUES (?,?,?)').run(p.id, song_id, max + 1);
  res.json({ ok: true });
});

router.delete('/playlists/:id/songs/:songId', authMiddleware, (req, res) => {
  const p = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Playlist not found' });
  if (!canManagePlaylist(req, p)) return res.status(403).json({ error: 'Only the owner can remove songs from this playlist' });
  db.prepare('DELETE FROM playlist_songs WHERE playlist_id = ? AND song_id = ?').run(req.params.id, req.params.songId);
  res.json({ ok: true });
});

// ============================== PODCASTS ==============================
// Shows and episodes are a separate section of the app, not songs: they have a
// publisher, seasons, episode numbers, subscriptions, a save-for-later list and
// per-user resume positions. Everything below is scoped to those tables.

const SHOW_COLUMNS = `
  p.*,
  (SELECT COUNT(*) FROM episodes e WHERE e.podcast_id = p.id) AS episode_count,
  (SELECT MAX(e.published_at) FROM episodes e WHERE e.podcast_id = p.id) AS latest_published_at,
  (SELECT COALESCE(SUM(e.duration_seconds), 0) FROM episodes e WHERE e.podcast_id = p.id) AS total_duration,
  (SELECT COALESCE(SUM(e.plays), 0) FROM episodes e WHERE e.podcast_id = p.id) AS plays,
  (SELECT COUNT(*) FROM podcast_subscriptions s WHERE s.podcast_id = p.id) AS subscribers,
  EXISTS(SELECT 1 FROM podcast_subscriptions s WHERE s.podcast_id = p.id AND s.user_id = @uid) AS subscribed
`;

function shapeShow(row) {
  if (!row) return row;
  return { ...row, subscribed: !!row.subscribed, episode_count: row.episode_count || 0 };
}

function shapeEpisode(row) {
  if (!row) return row;
  return {
    ...row,
    saved: !!row.saved,
    completed: !!row.completed,
    position_seconds: row.position_seconds || 0
  };
}

function canManagePodcast(req, show) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  return show.user_id === req.user.id;
}

const EPISODE_COLUMNS = `
  e.*,
  p.title AS podcast_title,
  p.publisher AS publisher,
  p.category AS category,
  COALESCE(e.cover_url, p.cover_url) AS cover_url,
  EXISTS(SELECT 1 FROM saved_episodes se WHERE se.episode_id = e.id AND se.user_id = @uid) AS saved,
  COALESCE((SELECT ep.position_seconds FROM episode_progress ep WHERE ep.episode_id = e.id AND ep.user_id = @uid), 0) AS position_seconds,
  COALESCE((SELECT ep.completed FROM episode_progress ep WHERE ep.episode_id = e.id AND ep.user_id = @uid), 0) AS completed
`;

// ---------- shows ----------
router.get('/podcasts', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : -1;
  const q = (req.query.q || '').trim();
  const category = (req.query.category || '').trim();
  const where = [];
  const params = { uid };
  if (q) {
    where.push('(p.title LIKE @q OR p.publisher LIKE @q OR p.description LIKE @q OR p.category LIKE @q)');
    params.q = `%${q}%`;
  }
  if (category && category.toLowerCase() !== 'all') {
    where.push('LOWER(p.category) = LOWER(@category)');
    params.category = category;
  }
  if (req.query.subscribed === '1' || req.query.subscribed === 'true') {
    where.push('EXISTS(SELECT 1 FROM podcast_subscriptions s WHERE s.podcast_id = p.id AND s.user_id = @uid)');
  }
  if (req.query.mine === '1' && req.user) {
    where.push('p.user_id = @uid');
  }
  const order = {
    title: 'p.title COLLATE NOCASE ASC',
    episodes: 'episode_count DESC, p.title COLLATE NOCASE ASC',
    popular: 'subscribers DESC, plays DESC',
    newest: 'latest_published_at DESC'
  }[req.query.sort] || 'latest_published_at DESC, p.title COLLATE NOCASE ASC';

  const rows = db.prepare(`
    SELECT ${SHOW_COLUMNS} FROM podcasts p
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${order}
  `).all(params);

  const categories = db.prepare(
    "SELECT category, COUNT(*) AS count FROM podcasts WHERE category IS NOT NULL AND category != '' GROUP BY category ORDER BY count DESC, category ASC"
  ).all();

  res.json({ podcasts: rows.map(shapeShow), categories });
});

router.get('/podcasts/:id', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : -1;
  const show = db.prepare(`SELECT ${SHOW_COLUMNS} FROM podcasts p WHERE p.id = @id`).get({ uid, id: req.params.id });
  if (!show) return res.status(404).json({ error: 'Podcast not found' });
  const order = req.query.order === 'oldest'
    ? 'e.published_at ASC, e.episode_number ASC'
    : 'e.published_at DESC, e.episode_number DESC';
  const episodes = db.prepare(`
    SELECT ${EPISODE_COLUMNS} FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    WHERE e.podcast_id = @id ORDER BY ${order}
  `).all({ uid, id: show.id });
  res.json({ ...shapeShow(show), can_manage: canManagePodcast(req, show), episodes: episodes.map(shapeEpisode) });
});

router.post('/podcasts', authMiddleware, upload.fields([{ name: 'cover', maxCount: 1 }]), keepUploads, (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Show title is required' });
  const coverFile = req.files && req.files.cover && req.files.cover[0];
  const info = db.prepare(
    'INSERT INTO podcasts (title, publisher, description, category, cover_url, user_id) VALUES (?,?,?,?,?,?)'
  ).run(
    title.slice(0, 250),
    (req.body.publisher || req.user.username || req.user.name || '').trim().slice(0, 150) || null,
    (req.body.description || '').trim() || null,
    (req.body.category || '').trim() || null,
    coverFile ? '/media/uploads/' + coverFile.filename : null,
    req.user.id
  );
  const show = db.prepare(`SELECT ${SHOW_COLUMNS} FROM podcasts p WHERE p.id = @id`)
    .get({ uid: req.user.id, id: info.lastInsertRowid });
  res.status(201).json(shapeShow(show));
});

router.put('/podcasts/:id', authMiddleware, upload.fields([{ name: 'cover', maxCount: 1 }]), keepUploads, (req, res) => {
  const existing = db.prepare('SELECT * FROM podcasts WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Podcast not found' });
  if (!canManagePodcast(req, existing)) return res.status(403).json({ error: 'Not allowed' });
  const coverFile = req.files && req.files.cover && req.files.cover[0];
  const pick = (key, fallback) => (req.body[key] !== undefined ? (req.body[key] || '').trim() || null : fallback);
  db.prepare('UPDATE podcasts SET title=?, publisher=?, description=?, category=?, cover_url=? WHERE id=?').run(
    pick('title', existing.title) || existing.title,
    pick('publisher', existing.publisher),
    pick('description', existing.description),
    pick('category', existing.category),
    coverFile ? '/media/uploads/' + coverFile.filename : existing.cover_url,
    existing.id
  );
  if (coverFile) releaseMedia([existing.cover_url]);
  const show = db.prepare(`SELECT ${SHOW_COLUMNS} FROM podcasts p WHERE p.id = @id`).get({ uid: req.user.id, id: existing.id });
  res.json(shapeShow(show));
});

router.delete('/podcasts/:id', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT * FROM podcasts WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Podcast not found' });
  if (!canManagePodcast(req, existing)) return res.status(403).json({ error: 'Not allowed' });
  const episodeMedia = db.prepare('SELECT file_path, cover_url FROM episodes WHERE podcast_id = ?').all(existing.id)
    .flatMap((episode) => [episode.file_path, episode.cover_url]);
  db.prepare('DELETE FROM podcasts WHERE id = ?').run(existing.id);
  releaseMedia([existing.cover_url, ...episodeMedia]);
  res.json({ ok: true });
});

// ---------- subscriptions ----------
router.post('/podcasts/:id/subscribe', authMiddleware, (req, res) => {
  const show = db.prepare('SELECT id FROM podcasts WHERE id = ?').get(req.params.id);
  if (!show) return res.status(404).json({ error: 'Podcast not found' });
  db.prepare('INSERT OR IGNORE INTO podcast_subscriptions (user_id, podcast_id) VALUES (?,?)').run(req.user.id, show.id);
  res.json({ ok: true, subscribed: true });
});

router.delete('/podcasts/:id/subscribe', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM podcast_subscriptions WHERE user_id = ? AND podcast_id = ?').run(req.user.id, req.params.id);
  res.json({ ok: true, subscribed: false });
});

// ---------- episodes ----------
router.post('/podcasts/:id/episodes', authMiddleware, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), keepUploads, (req, res) => {
  const show = db.prepare('SELECT * FROM podcasts WHERE id = ?').get(req.params.id);
  if (!show) return res.status(404).json({ error: 'Podcast not found' });
  if (!canManagePodcast(req, show)) return res.status(403).json({ error: 'Not allowed' });
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Episode title is required' });
  const audioFile = req.files && req.files.audio && req.files.audio[0];
  if (!audioFile) return res.status(400).json({ error: 'Choose an audio file for this episode' });
  const coverFile = req.files && req.files.cover && req.files.cover[0];
  const nextNumber = db.prepare('SELECT COALESCE(MAX(episode_number), 0) + 1 AS n FROM episodes WHERE podcast_id = ?').get(show.id).n;
  const duration = wavDuration(audioFile.path) || parseFloat(req.body.duration) || 0;
  const info = db.prepare(`INSERT INTO episodes
      (podcast_id, title, description, episode_number, season, duration_seconds, file_path, cover_url)
      VALUES (?,?,?,?,?,?,?,?)`).run(
    show.id,
    title.slice(0, 250),
    (req.body.description || '').trim() || null,
    parseInt(req.body.episode_number, 10) || nextNumber,
    parseInt(req.body.season, 10) || 1,
    duration,
    '/media/uploads/' + audioFile.filename,
    coverFile ? '/media/uploads/' + coverFile.filename : show.cover_url
  );
  const episode = db.prepare(`SELECT ${EPISODE_COLUMNS} FROM episodes e JOIN podcasts p ON p.id = e.podcast_id WHERE e.id = @id`)
    .get({ uid: req.user.id, id: info.lastInsertRowid });
  res.status(201).json(shapeEpisode(episode));
});

router.get('/episodes', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : -1;
  const where = [];
  const params = { uid };
  if (req.query.podcast_id) {
    where.push('e.podcast_id = @podcastId');
    params.podcastId = parseInt(req.query.podcast_id, 10) || 0;
  }
  if (req.query.q) {
    where.push('(e.title LIKE @q OR e.description LIKE @q OR p.title LIKE @q)');
    params.q = `%${String(req.query.q).trim()}%`;
  }
  if (req.query.saved === '1') where.push('EXISTS(SELECT 1 FROM saved_episodes se WHERE se.episode_id = e.id AND se.user_id = @uid)');
  if (req.query.subscribed === '1') where.push('EXISTS(SELECT 1 FROM podcast_subscriptions s WHERE s.podcast_id = e.podcast_id AND s.user_id = @uid)');
  if (req.query.continue === '1') {
    where.push('EXISTS(SELECT 1 FROM episode_progress ep WHERE ep.episode_id = e.id AND ep.user_id = @uid AND ep.completed = 0 AND ep.position_seconds > 2)');
  }
  const order = req.query.sort === 'oldest' ? 'e.published_at ASC' : 'e.published_at DESC';
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 200);
  const rows = db.prepare(`
    SELECT ${EPISODE_COLUMNS} FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${order} LIMIT ${limit}
  `).all(params);
  res.json(rows.map(shapeEpisode));
});

router.get('/episodes/:id', optionalAuth, (req, res) => {
  const uid = req.user ? req.user.id : -1;
  const row = db.prepare(`SELECT ${EPISODE_COLUMNS} FROM episodes e JOIN podcasts p ON p.id = e.podcast_id WHERE e.id = @id`)
    .get({ uid, id: req.params.id });
  if (!row) return res.status(404).json({ error: 'Episode not found' });
  res.json(shapeEpisode(row));
});

router.delete('/episodes/:id', authMiddleware, (req, res) => {
  const row = db.prepare('SELECT e.*, p.user_id AS show_owner FROM episodes e JOIN podcasts p ON p.id = e.podcast_id WHERE e.id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Episode not found' });
  if (!canManagePodcast(req, { user_id: row.show_owner })) return res.status(403).json({ error: 'Not allowed' });
  db.prepare('DELETE FROM episodes WHERE id = ?').run(row.id);
  releaseMedia([row.file_path, row.cover_url]);
  res.json({ ok: true });
});

router.post('/episodes/:id/play', (req, res) => {
  const info = db.prepare('UPDATE episodes SET plays = plays + 1 WHERE id = ?').run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Episode not found' });
  res.json({ ok: true });
});

router.post('/episodes/:id/save', authMiddleware, (req, res) => {
  const row = db.prepare('SELECT id FROM episodes WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Episode not found' });
  db.prepare('INSERT OR IGNORE INTO saved_episodes (user_id, episode_id) VALUES (?,?)').run(req.user.id, row.id);
  res.json({ ok: true, saved: true });
});

router.delete('/episodes/:id/save', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM saved_episodes WHERE user_id = ? AND episode_id = ?').run(req.user.id, req.params.id);
  res.json({ ok: true, saved: false });
});

// Resume positions: the player pushes these while an episode is playing.
router.put('/episodes/:id/progress', authMiddleware, (req, res) => {
  const row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Episode not found' });
  const position = Math.max(0, parseFloat(req.body?.position_seconds) || 0);
  const duration = row.duration_seconds || 0;
  const completed = req.body?.completed != null
    ? (req.body.completed ? 1 : 0)
    : (duration > 0 && position >= duration - 3 ? 1 : 0);
  db.prepare(`INSERT INTO episode_progress (user_id, episode_id, position_seconds, completed, updated_at)
    VALUES (?,?,?,?, datetime('now'))
    ON CONFLICT(user_id, episode_id) DO UPDATE SET
      position_seconds = excluded.position_seconds,
      completed = excluded.completed,
      updated_at = excluded.updated_at`).run(req.user.id, row.id, completed ? 0 : position, completed);
  res.json({ ok: true, position_seconds: completed ? 0 : position, completed: !!completed });
});

router.post('/episodes/:id/saved', (req, res) => {
  const row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Episode not found' });
  db.prepare('UPDATE episodes SET downloads = downloads + 1 WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

router.get('/episodes/:id/download', optionalAuth, (req, res, next) => {
  // The show's owner is the episode's owner: an episode belongs to its podcast, and the podcast
  // records who published it.
  const row = db.prepare(`
    SELECT e.*, p.user_id AS show_owner FROM episodes e
    JOIN podcasts p ON p.id = e.podcast_id WHERE e.id = ?
  `).get(req.params.id);
  if (!row || !row.file_path) return res.status(404).json({ error: 'No audio available' });
  const owns = req.user && (req.user.role === 'admin' || row.show_owner === req.user.id);
  if (!owns) {
    return res.status(403).json({
      error: 'Save the episode to Pulse to listen offline; the file itself is not offered for export.',
      code: 'save_to_pulse'
    });
  }
  db.prepare('UPDATE episodes SET downloads = downloads + 1 WHERE id = ?').run(row.id);
  sendDownload(res, next, row.file_path, path.basename(row.file_path));
});

export default router;
