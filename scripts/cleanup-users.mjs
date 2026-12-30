#!/usr/bin/env node
// Operator-only cleanup: remove every non-admin account, keeping admin accounts
// and all songs (including any a removed account uploaded — those are kept with
// uploaded_by set to NULL). Deliberately not exposed over HTTP.
//
// Defaults to a dry run that prints exactly what would be removed. Pass --yes to
// execute. A timestamped backup of the database (including WAL sidecars) is
// written next to pulse.db before anything is deleted.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const dataDir = process.env.PULSE_DATA_DIR ? path.resolve(process.env.PULSE_DATA_DIR) : path.resolve('data');
const dbPath = path.join(dataDir, 'pulse.db');
if (!fs.existsSync(dbPath)) {
  console.error(`Database not found at ${dbPath}. Start Pulse once before running this script.`);
  process.exit(2);
}
const execute = process.argv.includes('--yes');

const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
try {
  const admins = db.prepare("SELECT id, username, email, role FROM users WHERE role = 'admin' ORDER BY id").all();
  const doomed = db.prepare("SELECT id, name, username, email, role, created_at FROM users WHERE role != 'admin' ORDER BY id").all();
  const songCount = db.prepare('SELECT COUNT(*) AS n FROM songs').get().n;

  console.log(`Database: ${dbPath}`);
  console.log(`Admin accounts kept (${admins.length}):`);
  for (const a of admins) console.log(`  - #${a.id} ${a.email} (${a.username || 'no username'})`);
  if (admins.length === 0) {
    console.error('Refusing to run: there is no admin account to keep. Nothing was changed.');
    process.exit(2);
  }

  // Cross-check: songs uploaded by accounts that are about to be deleted.
  // These are KEPT (uploaded_by falls back to NULL); listed here so the
  // operator can see exactly what will be orphaned.
  const orphaned = db.prepare(`
    SELECT s.id, s.title, ar.name AS artist_name, u.email AS uploaded_by_email
    FROM songs s
    JOIN users u ON u.id = s.uploaded_by
    JOIN artists ar ON ar.id = s.artist_id
    WHERE u.role != 'admin' ORDER BY s.id`).all();
  if (orphaned.length > 0) {
    console.log(`\nSongs uploaded by accounts being deleted (${orphaned.length} kept, uploaded_by set to NULL):`);
    for (const s of orphaned) console.log(`  - #${s.id} "${s.title}" by ${s.artist_name} (uploaded by ${s.uploaded_by_email})`);
  } else {
    console.log('\nCross-check: no songs were uploaded by non-admin accounts. Nothing to orphan.');
  }

  console.log(`\nAccounts to delete: ${doomed.length}`);
  for (const u of doomed) {
    console.log(`  - #${u.id} ${u.email} (${u.username || 'no username'}, joined ${u.created_at.slice(0, 10)})`);
  }
  console.log(`\nTheir playlists, favorites, podcast subscriptions and episode progress are removed with them.`);
  console.log(`Songs stay: ${songCount} before -> ${songCount} after.`);
  const artistsLinked = db.prepare("SELECT COUNT(*) AS n FROM artists WHERE user_id IN (SELECT id FROM users WHERE role != 'admin')").get().n;
  if (artistsLinked > 0) {
    console.log(`Artist profiles owned by these accounts (${artistsLinked}) are kept, unlinked from their account.`);
  }

  if (!execute) {
    console.log('\nDry run only. Re-run with --yes to actually delete these accounts.');
    db.close();
    process.exit(0);
  }

  // Backup first: WAL mode means uncommitted frames live in the sidecars.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${dbPath}${suffix}`;
    if (fs.existsSync(from)) fs.copyFileSync(from, `${dbPath}.backup-${stamp}${suffix}`);
  }
  console.log(`\nBackup written: ${dbPath}.backup-${stamp}`);

  // artists.user_id has no ON DELETE clause, so an artist profile owned by a
  // removed account would block the delete. Unlink it instead — the profile and
  // its songs stay.
  db.prepare("UPDATE artists SET user_id = NULL WHERE user_id IN (SELECT id FROM users WHERE role != 'admin')").run();
  const removed = db.prepare("DELETE FROM users WHERE role != 'admin'").run().changes;
  db.pragma('wal_checkpoint(TRUNCATE)');

  const after = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const songsAfter = db.prepare('SELECT COUNT(*) AS n FROM songs').get().n;
  const stillDoomed = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role != 'admin'").get().n;
  console.log(`\nDeleted ${removed} account(s).`);
  console.log(`Users remaining: ${after} (all admins), non-admins left: ${stillDoomed}.`);
  console.log(`Songs: ${songCount} before -> ${songsAfter} after (unchanged).`);
  if (removed !== doomed.length || after !== admins.length || songsAfter !== songCount || stillDoomed !== 0) {
    console.error('Verification mismatch — inspect the backup before trusting this result.');
    process.exit(1);
  }
  console.log('Cleanup complete and verified.');
} finally {
  db.close();
}
