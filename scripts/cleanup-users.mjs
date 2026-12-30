#!/usr/bin/env node
// Operator-only cleanup: remove every non-admin account, keeping admin accounts,
// all songs, and artist profiles (owned by a removed account are unlinked, not
// deleted). Deliberately not exposed over HTTP.
//
// Defaults to a dry run that prints exactly what would be removed. Pass --yes to
// execute. A timestamped backup of the database (including WAL sidecars) is
// written next to pulse.db before anything is deleted.
//
// The same logic also runs from the server at boot when PULSE_CLEANUP_USERS=1
// is set — that is the way to clean the database on Render, where the free
// tier gives no shell (see server/index.js).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupUsers } from '../server/cleanup-users.js';

const dataDir = process.env.PULSE_DATA_DIR ? path.resolve(process.env.PULSE_DATA_DIR) : path.resolve('data');
const dbPath = path.join(dataDir, 'pulse.db');
if (!fs.existsSync(dbPath)) {
  console.error(`Database not found at ${dbPath}. Start Pulse once before running this script.`);
  process.exit(2);
}
const execute = process.argv.includes('--yes');

const db = new Database(dbPath);
try {
  cleanupUsers(db, { execute, log: console.log, dbPath });
} finally {
  db.close();
}
