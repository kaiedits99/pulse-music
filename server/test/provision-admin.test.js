// Provisioning must be idempotent: the deploy start script runs it on every
// boot, and re-provisioning an existing admin with the same password used to
// bump auth_version — invalidating every token and session cookie, which made
// all track edits fail with "Invalid or expired token" after each deploy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer, call, root } from './helpers.js';

const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-provision-'));

let fresh;
let api;

before(async () => {
  fresh = await startServer(freshDir);
  api = call(fresh);
});

after(() => {
  fresh?.stop();
  fs.rmSync(freshDir, { recursive: true, force: true });
});

function provision(password) {
  return spawnSync(process.execPath, ['scripts/provision-admin.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PULSE_DATA_DIR: freshDir,
      PULSE_ADMIN_EMAIL: 'admin@pulse.app',
      PULSE_ADMIN_NAME: 'Kelechi',
      PULSE_ADMIN_USERNAME: 'Kelechi',
      PULSE_ADMIN_PASSWORD: password
    }
  });
}

test('re-provisioning an existing admin keeps sessions alive; only a real password change rotates', async () => {
  const first = provision('secret123-admin');
  assert.equal(first.status, 0, `first provision failed: ${first.stderr}`);
  assert.match(String(first.stdout), /provisioned/i);

  const login1 = await api('POST', '/api/auth/login', { json: { email: 'admin@pulse.app', password: 'secret123-admin' } });
  assert.equal(login1.status, 200, JSON.stringify(login1.body));
  const token = login1.body.token;
  assert.equal((await api('GET', '/api/auth/me', { token })).status, 200);

  // The regression: running provisioning again with the same password must be a
  // no-op, not a fresh auth_version bump.
  const again = provision('secret123-admin');
  assert.equal(again.status, 0, `re-provision failed: ${again.stderr}`);
  assert.match(String(again.stdout), /already provisioned/i);
  const meAfter = await api('GET', '/api/auth/me', { token });
  assert.equal(meAfter.status, 200, 'the existing token survives an idempotent re-provision');

  // A genuine password change still rotates credentials and invalidates old tokens.
  const rotate = provision('a-different-password-1');
  assert.equal(rotate.status, 0, `rotation failed: ${rotate.stderr}`);
  const meAfterRotate = await api('GET', '/api/auth/me', { token });
  assert.equal(meAfterRotate.status, 401, 'a real password change invalidates the old token');
  const login2 = await api('POST', '/api/auth/login', { json: { email: 'admin@pulse.app', password: 'a-different-password-1' } });
  assert.equal(login2.status, 200, JSON.stringify(login2.body));
});
