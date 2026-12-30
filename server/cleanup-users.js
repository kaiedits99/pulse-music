// Shared logic for clearing non-admin accounts (see scripts/cleanup-users.mjs
// and the boot hook in server/index.js). Kept out of the script so the server
// can run the same operation on boot — Render's free tier gives no shell, so
// the only way to clean the deployed database is for the app to do it itself.
//
// What it keeps: admin accounts, every song, and artist profiles (owned by a
// removed account are unlinked, not deleted). What it removes with each
// account: playlists, favorites, podcast subscriptions and episode progress.
import fs from 'node:fs';

/**
 * Inspect (and optionally execute) the removal of every non-admin account.
 * @param {import('better-sqlite3').Database} db an open connection to pulse.db
 * @param {object} opts
 * @param {boolean} opts.execute false = dry run (print the plan, change nothing)
 * @param {(line: string) => void} [opts.log] output function (default console.log)
 * @param {string} [opts.dbPath] path to the database file, for the backup
 * @returns {object} summary of what the run did
 */
export function cleanupUsers(db, { execute, log = console.log, dbPath }) {
  db.pragma('foreign_keys = ON');

  const admins = db.prepare("SELECT id, username, email FROM users WHERE role = 'admin' ORDER BY id").all();
  const doomed = db.prepare("SELECT id, name, username, email, created_at FROM users WHERE role != 'admin' ORDER BY id").all();
  const songCount = db.prepare('SELECT COUNT(*) AS n FROM songs').get().n;

  log(`Admin accounts kept (${admins.length}):`);
  for (const a of admins) log(`  - #${a.id} ${a.email} (${a.username || 'no username'})`);
  if (admins.length === 0) {
    throw new Error('Refusing to run: there is no admin account to keep.');
  }

  // Cross-check: songs uploaded by accounts about to be deleted. These are
  // KEPT (uploaded_by falls back to NULL) — listed so the operator can see
  // exactly what will be orphaned.
  const orphaned = db.prepare(`
    SELECT s.id, s.title, ar.name AS artist_name, u.email AS uploaded_by_email
    FROM songs s
    JOIN users u ON u.id = s.uploaded_by
    JOIN artists ar ON ar.id = s.artist_id
    WHERE u.role != 'admin' ORDER BY s.id`).all();
  if (orphaned.length > 0) {
    log(`Songs uploaded by accounts being deleted (${orphaned.length} kept, uploaded_by set to NULL):`);
    for (const s of orphaned) log(`  - #${s.id} "${s.title}" by ${s.artist_name} (uploaded by ${s.uploaded_by_email})`);
  } else {
    log('Cross-check: no songs were uploaded by non-admin accounts. Nothing to orphan.');
  }

  const artistsLinked = db.prepare("SELECT COUNT(*) AS n FROM artists WHERE user_id IN (SELECT id FROM users WHERE role != 'admin')").get().n;

  log(`Accounts to delete: ${doomed.length}`);
  for (const u of doomed) {
    log(`  - #${u.id} ${u.email} (${u.username || 'no username'}, joined ${String(u.created_at).slice(0, 10)})`);
  }
  log('Their playlists, favorites, podcast subscriptions and episode progress are removed with them.');
  log(`Songs stay: ${songCount} before -> ${songCount} after.`);
  if (artistsLinked > 0) {
    log(`Artist profiles owned by these accounts (${artistsLinked}) are kept, unlinked from their account.`);
  }

  if (!execute) {
    log('\nDry run only. Nothing was changed.');
    return { removed: 0, executed: false, songsBefore: songCount, songsAfter: songCount, backupPath: null };
  }

  // Backup first: WAL mode means uncommitted frames live in the sidecars.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${dbPath}${suffix}`;
    if (fs.existsSync(from)) {
      const to = `${dbPath}.backup-${stamp}${suffix}`;
      fs.copyFileSync(from, to);
      backups.push(to);
    }
  }
  log(`Backup written: ${backups[0] || '(no file to back up)'}`);

  // artists.user_id has no ON DELETE clause, so an artist profile owned by a
  // removed account would block the delete. Unlink it instead — the profile and
  // its songs stay.
  db.prepare("UPDATE artists SET user_id = NULL WHERE user_id IN (SELECT id FROM users WHERE role != 'admin')").run();
  const removed = db.prepare("DELETE FROM users WHERE role != 'admin'").run().changes;
  db.pragma('wal_checkpoint(TRUNCATE)');

  const usersLeft = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const nonAdminLeft = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role != 'admin'").get().n;
  const songsAfter = db.prepare('SELECT COUNT(*) AS n FROM songs').get().n;
  log(`\nDeleted ${removed} account(s).`);
  log(`Users remaining: ${usersLeft} (all admins), non-admins left: ${nonAdminLeft}.`);
  log(`Songs: ${songCount} before -> ${songsAfter} after (unchanged).`);

  const ok =
    removed === doomed.length && usersLeft === admins.length &&
    nonAdminLeft === 0 && songsAfter === songCount;
  if (!ok) throw new Error('Verification mismatch — inspect the backup before trusting this result.');
  log('Cleanup complete and verified.');
  return { removed, executed: true, songsBefore: songCount, songsAfter, backupPath: backups[0] || null };
}
