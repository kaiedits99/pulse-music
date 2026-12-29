/**
 * The song shape the player keeps in its queue and exposes as the current
 * track. It is a plain module (not a component) so it can be unit-tested in
 * Node without a DOM.
 *
 * Every field the UI renders for a playing track must survive normalisation —
 * including the expanded track details (release year, album number, producers,
 * featuring), which Now Playing displays.
 */
export function normaliseSong(song) {
  if (!song || typeof song !== 'object') return null;
  return {
    id: song.id ?? null,
    title: song.title || 'Unknown Track',
    artist_name: song.artist_name || 'Unknown Artist',
    artist_id: song.artist_id ?? null,
    album_title: song.album_title || '',
    album_cover: song.album_cover || null,
    cover_url: song.cover_url || null,
    genre: song.genre || '',
    duration_seconds: Number.isFinite(song.duration_seconds) ? song.duration_seconds : 0,
    file_path: song.file_path || null,
    source_url: song.source_url || null,
    provider: song.provider || null,
    external_id: song.external_id || null,
    is_favorite: song.is_favorite ? 1 : 0,
    plays: song.plays ?? 0,
    downloads: song.downloads ?? 0,
    // Podcast episodes travel through the same queue (see episodes.js).
    kind: song.kind === 'episode' ? 'episode' : song.kind === 'local' ? 'local' : 'song',
    local_id: song.local_id ?? (song.kind === 'local' ? song.id : null),
    offline_only: Boolean(song.offline_only),
    episode_id: song.episode_id ?? null,
    podcast_id: song.podcast_id ?? null,
    description: song.description || '',
    published_at: song.published_at || null,
    saved: song.saved ? 1 : 0,
    // Expanded track details: release year, album number, producers, featuring.
    release_year: song.release_year ?? null,
    album_number: song.album_number ?? null,
    producers: song.producers || '',
    featured: song.featured || '',
  };
}
