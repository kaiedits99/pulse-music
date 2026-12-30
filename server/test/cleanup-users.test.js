// cleanup-users: the shared operation behind scripts/cleanup-users.mjs and the
// PULSE_CLEANUP_USERS boot hook. Non-admin accounts are removed; admins, songs
// and artist profiles are kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { cleanupUsers } from '../cleanup-users.js';

const root = path.resolve(import.meta.dirname, '..', '..');
let dataDir;
let dbPath;
let db;

function bootServer(extraEnv = {}) {
  return spawnSync('node', ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '8793',
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret',
      // Tests never build the web app (see server/test/helpers.js).
      PULSE_SKIP_CLIENT_BUILD: 'true',
      ...extraEnv,
      ...(extraEnv.PULSE_DATA_DIR ? {} : { PULSE_DATA_DIR: dataDir }),
    },
    timeout: 15000,
    encoding: 'utf8',
  });
}

function seed() {
  db.prepare(`INSERT INTO users (name, username, email, password_hash, role, email_verified_at)
    VALUES ('Kelechi', 'Kelechi', 'kelechi@pulse.app', 'x', 'admin', datetime('now'))`).run();
  db.prepare(`INSERT INTO users (name, username, email, password_hash, role, email_verified_at)
    VALUES ('Test One', 'testone', 'testone@example.test', 'x', 'artist', datetime('now'))`).run();
  db.prepare(`INSERT INTO users (name, username, email, password_hash, role, email_verified_at)
    VALUES ('Test Two', 'testtwo', 'testtwo@example.test', 'x', 'artist', datetime('now'))`).run();
  const test1 = db.prepare("SELECT id FROM users WHERE email = 'testone@example.test'").get().id;
  const artist = db.prepare(`INSERT INTO artists (name, user_id) VALUES ('Test One', ?)`).run(test1);
  db.prepare(`INSERT INTO songs (title, artist_id, uploaded_by, duration_seconds)
    VALUES ('Uploaded by Test One', ?, ?, 180)`).run(artist.lastInsertRowid, test1);
  db.prepare('INSERT INTO favorites (user_id, song_id) SELECT ?, id FROM songs').run(test1);
  db.prepare('INSERT INTO playlists (user_id, name) VALUES (?, ?)').run(test1, 'Test Playlist');
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-cleanup-test-'));
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  // Boot the real server once to create the schema, then stop it.
  const boot = bootServer();
  assert.equal(boot.status, 0, boot.stderr);
  dbPath = path.join(dataDir, 'pulse.db');
  db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  seed();
});

after(() => {
  db?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('dry run reports the accounts and cross-check without changing anything', () => {
  const lines = [];
  const summary = cleanupUsers(db, { execute: false, log: (l) => lines.push(l), dbPath });
  const out = lines.join('\n');
  assert.match(out, /Accounts to delete: 2/);
  assert.match(out, /testone@example\.test/);
  assert.match(out, /testtwo@example\.test/);
  assert.match(out, /Uploaded by Test One/);
  assert.equal(summary.executed, false);
  // Nothing was removed.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 3);
});

test('execute removes non-admin accounts, keeps admin, songs and artist profiles', () => {
  const summary = cleanupUsers(db, { execute: true, log: () => {}, dbPath });
  assert.equal(summary.executed, true);
  assert.equal(summary.removed, 2);

  const users = db.prepare('SELECT id, email, role FROM users ORDER BY id').all();
  assert.deepEqual(users, [{ id: 1, email: 'kelechi@pulse.app', role: 'admin' }]);

  const song = db.prepare('SELECT id, title, uploaded_by FROM songs').get();
  assert.equal(song.title, 'Uploaded by Test One');
  assert.equal(song.uploaded_by, null);

  // Artist profile survived, unlinked from its removed owner.
  const artist = db.prepare('SELECT id, name, user_id FROM artists').get();
  assert.equal(artist.name, 'Test One');
  assert.equal(artist.user_id, null);

  // Cascades removed the account's favorites and playlists.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorites').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playlists').get().n, 0);

  // Backup written next to the database.
  assert.ok(fs.existsSync(summary.backupPath), 'backup file missing');
});

test('refuses to run with no admin account present', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-cleanup-empty-'));
  const boot = bootServer({ PULSE_DATA_DIR: emptyDir });
  assert.equal(boot.status, 0, boot.stderr);
  const emptyDb = new Database(path.join(emptyDir, 'pulse.db'));
  // Seed one non-admin directly into the fresh schema.
  emptyDb.prepare("INSERT INTO users (name, email, password_hash, role) VALUES ('Nobody', 'nobody@example.test', 'x', 'artist')").run();
  assert.throws(() => cleanupUsers(emptyDb, { execute: true, log: () => {}, dbPath: path.join(emptyDir, 'pulse.db') }),
    /no admin account/i);
  emptyDb.close();
  fs.rmSync(emptyDir, { recursive: true, force: true });
});

test('PULSE_CLEANUP_USERS=1 clears non-admins at boot', () => {
  // Fresh data dir, seeded with users, then boot with the flag set.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-cleanup-boot-'));
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  assert.equal(bootServer({ PULSE_DATA_DIR: dir }).status, 0);
  const seeded = new Database(path.join(dir, 'pulse.db'));
  seeded.prepare(`INSERT INTO users (name, email, password_hash, role)
    VALUES ('Kelechi', 'kelechi@pulse.app', 'x', 'admin')`).run();
  seeded.prepare(`INSERT INTO users (name, email, password_hash, role)
    VALUES ('Ghost', 'ghost@example.test', 'x', 'artist')`).run();
  seeded.close();

  const boot = bootServer({ PULSE_DATA_DIR: dir, PULSE_CLEANUP_USERS: '1' });
  assert.equal(boot.status, 0, boot.stderr);
  assert.match(boot.stdout, /Cleanup complete and verified/);
  assert.match(boot.stdout, /ghost@example\.test/);

  const after = new Database(path.join(dir, 'pulse.db'));
  const users = after.prepare('SELECT email, role FROM users').all();
  after.close();
  assert.deepEqual(users, [{ email: 'kelechi@pulse.app', role: 'admin' }]);
  fs.rmSync(dir, { recursive: true, force: true });
});
