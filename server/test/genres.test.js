// Unit tests for the shared genre library: the client form pickers and the server's
// normalisation/recommendation matching both read client/src/genres.js, so these pins
// keep the two sides speaking exactly the same genre language.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENRE_GROUPS, ALL_GENRES, POPULAR_GENRES,
  foldGenreKey, normalizeGenre, isCanonicalGenre, genreGroupLabel, genreMatchNeedles,
} from '../../client/src/genres.js';

test('the library is massive and includes the genres that used to be forced into Other', () => {
  assert.ok(ALL_GENRES.length >= 300, `expected 300+ genres, got ${ALL_GENRES.length}`);
  for (const genre of [
    'Phonk', 'Drift Phonk', 'Brazilian Phonk', 'Amapiano', 'Drill', 'UK Drill', 'Grime',
    'Reggaeton', 'Dancehall', 'K-Pop', 'J-Pop', 'City Pop', 'Nu Metal', 'Techno',
    'Drum and Bass', 'House', 'Lo-Fi', 'Indie', 'Folk', 'Country', 'Jazz Fusion', 'Gospel',
    'Bollywood', 'Bhangra', 'Classical', 'Soundtrack', 'Vaporwave',
  ]) {
    assert.ok(ALL_GENRES.includes(genre), `library should include ${genre}`);
  }
  assert.ok(ALL_GENRES.some((g) => g.includes('Metal')), 'metal family should be represented');
  assert.ok(GENRE_GROUPS.length >= 12, 'genres should be grouped for a scannable picker');
  const phonkGroup = GENRE_GROUPS.find((g) => g.label === 'Phonk');
  assert.ok(phonkGroup, 'Phonk should be its own top-level category');
  for (const sub of ['Drift Phonk', 'Aggressive Phonk', 'Reverse Phonk', 'Velo Phonk', 'Brazilian Phonk', 'Memphis Phonk']) {
    assert.ok(phonkGroup.genres.includes(sub), `Phonk category should include ${sub}`);
  }
  const hipHopGroup = GENRE_GROUPS.find((g) => g.label === 'Hip-Hop & Rap');
  assert.ok(!hipHopGroup.genres.some((g) => g.toLowerCase().includes('phonk')), 'phonk no longer lives inside Hip-Hop & Rap');
  assert.equal(new Set(ALL_GENRES).size, ALL_GENRES.length, 'library must have no duplicate entries');
  for (const popular of POPULAR_GENRES) {
    assert.ok(ALL_GENRES.includes(popular), `popular pick ${popular} must exist in the library`);
  }
});

test('foldGenreKey ignores case, spacing, punctuation and accents', () => {
  assert.equal(foldGenreKey('Drum & Bass'), 'drumandbass');
  assert.equal(foldGenreKey('Drum-and-Bass'), 'drumandbass');
  assert.equal(foldGenreKey('R&B / Soul'), 'randbsoul');
  assert.equal(foldGenreKey('Beyoncé'), 'beyonce');
  assert.equal(foldGenreKey('  K-Pop  '), 'kpop');
});

test('normalizeGenre canonicalises known spellings and preserves custom genres', () => {
  assert.equal(normalizeGenre('PHONK'), 'Phonk');
  assert.equal(normalizeGenre('  phonk '), 'Phonk');
  assert.equal(normalizeGenre('hiphop'), 'Hip-Hop');
  assert.equal(normalizeGenre('R&B/Soul'), 'R&B / Soul');
  assert.equal(normalizeGenre('Drum & Bass'), 'Drum and Bass');
  assert.equal(normalizeGenre('kpop'), 'K-Pop');
  assert.equal(normalizeGenre('velo'), 'Velo Phonk');
  assert.equal(normalizeGenre('drift'), 'Drift Phonk');
  assert.equal(normalizeGenre('DnB'), 'Drum and Bass');
  assert.equal(normalizeGenre('  Wiggle   Room  '), 'Wiggle Room');
  assert.equal(normalizeGenre(''), '');
  assert.equal(normalizeGenre(null), '');
  assert.equal(isCanonicalGenre('phonk'), true);
  assert.equal(isCanonicalGenre('Wiggle Room'), false);
  assert.equal(genreGroupLabel('phonk'), 'Phonk');
  assert.equal(genreGroupLabel('Wiggle Room'), null);
});

test('genreMatchNeedles widens broad tastes and keeps specific picks specific', () => {
  assert.deepEqual(genreMatchNeedles('Pop'), { exact: [], contains: ['Pop'] });
  assert.ok(genreMatchNeedles('Rock').contains.includes('Metal'), 'Rock fans should get metal');
  assert.ok(genreMatchNeedles('EDM').exact.includes('Deep House'));
  const phonkNeedles = genreMatchNeedles('Phonk');
  assert.ok(phonkNeedles.contains.includes('Phonk'));
  assert.ok(phonkNeedles.exact.includes('Drift Phonk') && phonkNeedles.exact.includes('Velo Phonk') && phonkNeedles.exact.includes('Aggressive Phonk'));
  assert.deepEqual(genreMatchNeedles('Other').exact, [
    'Afrobeats', 'Afropop', 'Afro-fusion', 'Amapiano', 'R&B / Soul', 'Soul', 'Funk', 'Neo Soul', 'Gospel', 'Other',
  ], 'legacy Other favorites keep matching the sounds they used to mean');
  assert.deepEqual(genreMatchNeedles(''), { exact: [], contains: [] });
});
