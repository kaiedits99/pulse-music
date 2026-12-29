import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseSong } from './playerSong.js';

test('normaliseSong keeps the expanded track-detail fields for Now Playing', () => {
  const song = normaliseSong({
    id: 7,
    title: 'Cold',
    artist_name: 'Maroon 5',
    genre: 'Pop',
    release_year: 2018,
    album_number: 3,
    producers: 'Kay Beats, Nox',
    featured: 'Future'
  });
  assert.equal(song.release_year, 2018);
  assert.equal(song.album_number, 3);
  assert.equal(song.producers, 'Kay Beats, Nox');
  assert.equal(song.featured, 'Future');
});

test('normaliseSong defaults the new fields instead of leaving them undefined', () => {
  const song = normaliseSong({ id: 1, title: 'No Details' });
  assert.equal(song.release_year, null);
  assert.equal(song.album_number, null);
  assert.equal(song.producers, '');
  assert.equal(song.featured, '');
});
