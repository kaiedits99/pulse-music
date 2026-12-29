import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatArtistWithFeaturing } from './format.js';

test('formatArtistWithFeaturing appends featured names in brackets', () => {
  assert.equal(formatArtistWithFeaturing('Maroon 5', 'Future'), 'Maroon 5 (feat. Future)');
  assert.equal(
    formatArtistWithFeaturing('Kay Beats', 'Velo, Nox'),
    'Kay Beats (feat. Velo, Nox)'
  );
});

test('formatArtistWithFeaturing leaves a bare artist untouched', () => {
  assert.equal(formatArtistWithFeaturing('Maroon 5', ''), 'Maroon 5');
  assert.equal(formatArtistWithFeaturing('Maroon 5', null), 'Maroon 5');
  assert.equal(formatArtistWithFeaturing('Maroon 5', undefined), 'Maroon 5');
});

test('formatArtistWithFeaturing tolerates missing names and stray separators', () => {
  assert.equal(formatArtistWithFeaturing(null, 'Future'), 'Unknown artist (feat. Future)');
  assert.equal(formatArtistWithFeaturing('Maroon 5', ' , '), 'Maroon 5');
});
