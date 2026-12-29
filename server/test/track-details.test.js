// Track details: release year, editable album title (auto-created), album
// number (capped at 90), and producer / featuring credits. Boots the real
// server against a temporary data folder and drives it over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, wavBytes, call } from './helpers.js';

const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-track-details-'));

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

async function register(name, username) {
  const res = await api('POST', '/api/auth/register', {
    json: { name, username, email: `${username}@example.test`, password: 'secret123', artistName: name, favoriteGenres: ['Pop'] }
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.token;
}

async function upload(token, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append('audio', new Blob([wavBytes()], { type: 'audio/wav' }), 'track.wav');
  return api('POST', '/api/songs', { token, form });
}

test('a typed album title creates the album and the expanded details are stored', async () => {
  const token = await register('Detail Artist', 'detail_artist');
  const res = await upload(token, {
    title: 'Night Drive',
    artist_name: 'Detail Artist',
    album_title: 'Velo Sessions',
    release_year: '2024',
    album_number: '3',
    producers: 'Kay Beats, Nox',
    featured: 'Velo'
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const song = res.body;
  assert.equal(song.release_year, 2024);
  assert.equal(song.album_number, 3);
  assert.equal(song.producers, 'Kay Beats, Nox');
  assert.equal(song.featured, 'Velo');
  assert.ok(song.album_id, 'a typed album title links to (or creates) an album');
  assert.equal(song.album_title, 'Velo Sessions');

  // The album really exists with the year we typed.
  const albums = await api('GET', '/api/albums', { token });
  const album = albums.body.find((a) => a.id === song.album_id);
  assert.ok(album, 'the album is listed');
  assert.equal(album.release_year, 2024);
});

test('the same album title links to the same album, not a duplicate', async () => {
  const token = await register('Detail Artist 2', 'detail_artist_2');
  const first = await upload(token, { title: 'One', artist_name: 'Detail Artist 2', album_title: 'Collab Tape' });
  const second = await upload(token, { title: 'Two', artist_name: 'Detail Artist 2', album_title: 'collab tape' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.ok(first.body.album_id, 'first track got an album');
  assert.equal(second.body.album_id, first.body.album_id, 'case-insensitive title reuses the album');
});

test('album number stops at 90 and rejects non-numbers; credits de-duplicate', async () => {
  const token = await register('Detail Artist 3', 'detail_artist_3');
  const big = await upload(token, { title: 'High Number', artist_name: 'Detail Artist 3', album_number: '150' });
  assert.equal(big.status, 201, JSON.stringify(big.body));
  assert.equal(big.body.album_number, 90, 'numbers above 90 are capped at 90');

  const garbage = await upload(token, { title: 'No Number', artist_name: 'Detail Artist 3', album_number: 'abc' });
  assert.equal(garbage.status, 201, JSON.stringify(garbage.body));
  assert.equal(garbage.body.album_number, null, 'garbage numbers are dropped');

  const dupes = await upload(token, {
    title: 'Dup Credits', artist_name: 'Detail Artist 3',
    producers: 'Kay Beats, kay beats, Nox', featured: 'Velo, Nox'
  });
  assert.equal(dupes.status, 201, JSON.stringify(dupes.body));
  assert.equal(dupes.body.producers, 'Kay Beats, Nox', 'credit names de-duplicate case-insensitively');
  assert.equal(dupes.body.featured, 'Velo, Nox');
});

test('track details can be edited, and cleared, through PUT /songs/:id', async () => {
  const token = await register('Detail Artist 4', 'detail_artist_4');
  const created = await upload(token, {
    title: 'Editable', artist_name: 'Detail Artist 4', album_title: 'Edit Album',
    release_year: '2019', album_number: '2', producers: 'Old Producer', featured: 'Old Feature'
  });
  const id = created.body.id;
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const res = await api('PUT', `/api/songs/${id}`, {
    token,
    form: (() => {
      const form = new FormData();
      form.append('release_year', '2021');
      form.append('album_number', '5');
      form.append('producers', 'New Producer');
      form.append('featured', 'New Feature');
      return form;
    })()
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.release_year, 2021);
  assert.equal(res.body.album_number, 5);
  assert.equal(res.body.producers, 'New Producer');
  assert.equal(res.body.featured, 'New Feature');
  assert.equal(res.body.title, 'Editable', 'untouched fields survive the update');

  // Clearing a field is allowed.
  const cleared = await api('PUT', `/api/songs/${id}`, {
    token,
    form: (() => {
      const form = new FormData();
      form.append('album_number', '');
      form.append('featured', '');
      return form;
    })()
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.album_number, null);
  assert.equal(cleared.body.featured, '');
});

test('producers and featured artists are searchable so artists group together', async () => {
  const token = await register('Detail Artist 5', 'detail_artist_5');
  const created = await upload(token, {
    title: 'Grouped Track', artist_name: 'Detail Artist 5',
    producers: 'Kay Beats', featured: 'Velo'
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  for (const q of ['Kay Beats', 'kay beats', 'velo']) {
    const res = await api('GET', `/api/songs?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200);
    const found = (Array.isArray(res.body) ? res.body : []).some((s) => s.id === created.body.id);
    assert.ok(found, `searching "${q}" finds the track by its credits`);
  }
});

test('admin edits can set the expanded track details too', async () => {
  const userToken = await register('Detail Artist 6', 'detail_artist_6');
  const created = await upload(userToken, { title: 'Admin Edit', artist_name: 'Detail Artist 6' });
  const id = created.body.id;
  assert.equal(created.status, 201, JSON.stringify(created.body));

  // Provision a real admin with the operator script, then sign in as them.
  // The script creates the account already verified, so login works directly.
  const { spawnSync } = await import('node:child_process');
  const provision = spawnSync(process.execPath, ['scripts/provision-admin.mjs'], {
    cwd: new URL('../..', import.meta.url).pathname,
    env: {
      ...process.env,
      PULSE_DATA_DIR: freshDir,
      PULSE_ADMIN_EMAIL: 'admin_six@example.test',
      PULSE_ADMIN_NAME: 'Admin Six',
      PULSE_ADMIN_USERNAME: 'admin_six',
      PULSE_ADMIN_PASSWORD: 'secret123-admin'
    }
  });
  assert.equal(provision.status, 0, `provision-admin failed: ${provision.stderr}`);
  const login = await api('POST', '/api/auth/login', { json: { email: 'admin_six@example.test', password: 'secret123-admin' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const res = await api('PUT', `/api/admin/songs/${id}`, {
    token: login.body.token,
    json: { release_year: 2018, album_number: 7, producers: 'Admin Producer', featured: 'Admin Feature' }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.song.release_year, 2018);
  assert.equal(res.body.song.album_number, 7);
  assert.equal(res.body.song.producers, 'Admin Producer');
  assert.equal(res.body.song.featured, 'Admin Feature');
});

async function artistByName(name) {
  const res = await api('GET', '/api/artists');
  assert.equal(res.status, 200);
  return (res.body || []).find((a) => a.name === name);
}

async function artistLibrarySongIds(artistId) {
  const res = await api('GET', `/api/artists/${artistId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.songs || []).map((s) => s.id);
}

test('a comma in the artist field makes each name a separate artist with a profile', async () => {
  const token = await register('Crew Lead', 'crew_lead');
  const res = await upload(token, { title: 'Crew Track', artist_name: 'Kay Beats, Nox, Velo' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  // The first name owns the track; the rest are separate profiles, not one blob.
  assert.equal(res.body.artist_name, 'Kay Beats');

  const kay = await artistByName('Kay Beats');
  const nox = await artistByName('Nox');
  const velo = await artistByName('Velo');
  assert.ok(kay && nox && velo, 'each comma-separated name got its own artist profile');
  assert.equal(kay.id, res.body.artist_id);
  assert.notEqual(nox.id, kay.id);
  assert.notEqual(velo.id, kay.id);

  // The song shows up in every artist's library, not just the owner's.
  const songId = res.body.id;
  for (const artist of [kay, nox, velo]) {
    const library = await artistLibrarySongIds(artist.id);
    assert.ok(library.includes(songId), `${artist.name}'s library includes the track`);
  }
});

test('producer and featured artists also get the song in their library', async () => {
  const token = await register('Credit Host', 'credit_host');
  const res = await upload(token, {
    title: 'Credited Track', artist_name: 'Credit Host',
    producers: 'Beat Lord, Sample Kid', featured: 'Guest Voice'
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const songId = res.body.id;

  for (const name of ['Beat Lord', 'Sample Kid', 'Guest Voice']) {
    const artist = await artistByName(name);
    assert.ok(artist, `${name} has a profile`);
    const library = await artistLibrarySongIds(artist.id);
    assert.ok(library.includes(songId), `${name}'s library includes the track`);
  }

  // The main artist still sees it too, listed exactly once.
  const host = await artistByName('Credit Host');
  const library = await artistLibrarySongIds(host.id);
  assert.equal(library.filter((id) => id === songId).length, 1, 'no duplicate rows in the library');
});

test('editing credits replaces them, so old artists lose the track from their library', async () => {
  const token = await register('Relink Host', 'relink_host');
  const created = await upload(token, {
    title: 'Relink Track', artist_name: 'Relink Host', producers: 'Old Producer'
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const songId = created.body.id;

  const oldProducer = await artistByName('Old Producer');
  assert.ok(oldProducer, 'Old Producer was created');
  assert.ok((await artistLibrarySongIds(oldProducer.id)).includes(songId));

  const res = await api('PUT', `/api/songs/${songId}`, {
    token,
    form: (() => {
      const form = new FormData();
      form.append('producers', 'New Producer');
      return form;
    })()
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.producers, 'New Producer');

  // Old credit replaced: the old producer no longer owns the track in their library.
  assert.ok(!(await artistLibrarySongIds(oldProducer.id)).includes(songId));
  const newProducer = await artistByName('New Producer');
  assert.ok(newProducer, 'New Producer got a profile');
  assert.ok((await artistLibrarySongIds(newProducer.id)).includes(songId));
});
