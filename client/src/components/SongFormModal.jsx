import { useState, useEffect } from 'react';
import Modal from './Modal.jsx';
import Icon from './Icon.jsx';
import { Spinner } from './ui.jsx';
import ArtistField from './ArtistField.jsx';
import LinkedTrackField from './LinkedTrackField.jsx';
import GenreSelect from './GenreSelect.jsx';
import NumberField from './NumberField.jsx';
import { api } from '../api.js';
import { useToast } from '../context/ToastContext.jsx';


export default function SongFormModal({ open, onClose, onSaved, song, artists, albums, defaultArtistId }) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  // A linked track plays through YouTube's player instead of a file we host.
  const [linked, setLinked] = useState(null);
  const [form, setForm] = useState({
    title: '', artist_id: '', album_id: '', artist_name: '', album_title: '', genre: '',
    release_year: '', album_number: '', producers: '', featured: '',
    audio: null, source_url: '', cover: null, is_public: 1
  });

  useEffect(() => {
    if (open) {
      setLinked(song?.provider === 'youtube' && song?.external_id
        ? { provider: 'youtube', external_id: song.external_id, title: song.title, artist: song.artist_name, cover_url: song.cover_url }
        : null);
      setForm({
        title: song?.title || '',
        artist_id: song?.artist_id || defaultArtistId || '',
        album_id: song?.album_id || '',
        artist_name: song?.artist_name || artists.find((a) => a.id === song?.artist_id)?.name || '',
        album_title: song?.album_title || albums.find((a) => a.id === song?.album_id)?.title || '',
        genre: song?.genre || '',
        release_year: song?.release_year ?? '',
        album_number: song?.album_number ?? '',
        producers: song?.producers ?? '',
        featured: song?.featured ?? '',
        audio: null,
        source_url: song?.source_url || '',
        cover: null,
        is_public: song?.is_public !== undefined ? (song.is_public ? 1 : 0) : 1
      });
    }
  }, [open, song, defaultArtistId]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async (e) => {
    e.preventDefault();
    if (!form.title.trim() && !linked) { toast('Title is required', 'error'); return; }
    if (!song && !form.audio && !form.source_url.trim() && !linked) {
      toast('Choose an audio file, link a YouTube track, or provide a licensed HTTPS playback URL', 'error');
      return;
    }

    const fd = new FormData();
    fd.append('title', (form.title.trim() || linked?.title || 'Untitled track'));
    if (linked) {
      fd.append('provider', linked.provider);
      fd.append('external_id', linked.external_id);
      if (linked.cover_url && !form.cover) fd.append('cover_url', linked.cover_url);
    }
    if (form.artist_id) fd.append('artist_id', form.artist_id);
    if (form.artist_name.trim()) fd.append('artist_name', form.artist_name.trim());
    if (form.album_id) fd.append('album_id', form.album_id);
    if (form.album_title.trim()) fd.append('album_title', form.album_title.trim());
    if (form.genre) fd.append('genre', form.genre);
    if (form.release_year) fd.append('release_year', form.release_year);
    if (form.album_number) fd.append('album_number', form.album_number);
    if (form.producers.trim()) fd.append('producers', form.producers.trim());
    if (form.featured.trim()) fd.append('featured', form.featured.trim());
    if (form.audio) fd.append('audio', form.audio);
    if (form.source_url.trim()) fd.append('source_url', form.source_url.trim());
    if (form.cover) fd.append('cover', form.cover);
    fd.append('is_public', form.is_public ? '1' : '0');

    setSaving(true);
    try {
      const saved = song
        ? await api.uploadPut(`/api/songs/${song.id}`, fd)
        : await api.upload('/api/songs', fd);
      toast(
        song
          ? form.is_public ? 'Track updated (Public) 🌐' : 'Track updated (Private) 🔒'
          : form.is_public ? 'Track published publicly 🌐' : 'Track saved privately 🔒'
      );
      onSaved(saved);
      onClose();
    } catch (err) {
      toast(err.message || 'Failed to save track', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={song ? 'Edit Track' : 'Upload New Track'} width={560}>
      <form onSubmit={submit} className="form">
        <label className="field">
          <span>Title *</span>
          <input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="e.g. Midnight Drive" autoFocus />
        </label>

        <div className="field-row">
          <label className="field">
            <span>Artist</span>
            <ArtistField value={form.artist_name} onChange={(v) => setForm((f) => ({ ...f, artist_name: v, artist_id: '' }))} artists={artists} listId="song-artist-options" />
          </label>
          <label className="field">
            <span>Album (optional)</span>
            <input list="album-options" value={form.album_title} onChange={(e) => { const a = albums.find((x) => x.title === e.target.value); setForm((f) => ({ ...f, album_title: e.target.value, album_id: a?.id || '' })); }} placeholder="Type an album title" />
            <datalist id="album-options">{albums.map((a) => <option key={a.id} value={a.title} />)}</datalist>
          </label>
        </div>

        <label className="field">
          <span>Genre</span>
          <GenreSelect value={form.genre} onChange={(v) => set('genre', v)} />
        </label>

        <div className="field-row">
          <label className="field">
            <span>Release year (optional)</span>
            <input type="number" min="1900" max="2100" value={form.release_year} onChange={(e) => set('release_year', e.target.value)} placeholder="e.g. 2024" />
          </label>
          <label className="field">
            <span>Album number</span>
            <NumberField value={form.album_number} onChange={(v) => set('album_number', v)} listId="song-album-number" />
          </label>
        </div>

        <div className="field-row">
          <label className="field">
            <span>Producers (optional)</span>
            <ArtistField value={form.producers} onChange={(v) => set('producers', v)} artists={artists} listId="song-producer-options" label="Producers" />
            <small className="muted">One name per person, separated by commas — every name gets its own artist profile and is credited on the track.</small>
          </label>
          <label className="field">
            <span>Featuring (optional)</span>
            <ArtistField value={form.featured} onChange={(v) => set('featured', v)} artists={artists} listId="song-featured-options" label="Featuring" />
            <small className="muted">Featured artists, one name per comma — each gets its own profile and the song shows in their library.</small>
          </label>
        </div>

        <div className="field">
          <span>Link a YouTube track</span>
          <LinkedTrackField
            linked={linked}
            onClear={() => setLinked(null)}
            onResolved={(preview) => {
              setLinked(preview);
              // Fill in what YouTube knows so the track is playable straight away.
              setForm((f) => ({
                ...f,
                title: f.title || preview.title || '',
                artist_name: f.artist_name || preview.artist || ''
              }));
              toast('Link added — it will play through YouTube 🎥', 'success');
            }}
          />
        </div>

        <label className="field">
          <span>Licensed playback URL (optional)</span>
          <input type="url" value={form.source_url} onChange={(e) => set('source_url', e.target.value)} placeholder="https://licensed-provider.example/track" />
          <small className="muted">Use an HTTPS audio URL supplied by a provider that authorizes playback. Pulse plays it directly and never copies or proxies it.</small>
        </label>

        <div className="field-row">
          <label className="field file-field">
            <span>{song ? 'Replace audio (optional)' : linked ? 'Audio file (optional — a link is set)' : 'Audio file *'}</span>
            <input type="file" accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac,.aac" onChange={(e) => set('audio', e.target.files[0])} />
            {form.audio && <em className="file-note">{form.audio.name}</em>}
          </label>
          <label className="field file-field">
            <span>Cover image (optional)</span>
            <input type="file" accept="image/jpeg,image/png,image/webp,.png,.jpg,.jpeg,.webp" onChange={(e) => set('cover', e.target.files[0])} />
            {form.cover && <em className="file-note">{form.cover.name}</em>}
          </label>
        </div>

        <div className="field">
          <span>Privacy &amp; Visibility</span>
          <div className="vis-toggle-wrap">
            <button
              type="button"
              className={`vis-toggle-btn ${form.is_public ? 'active' : ''}`}
              onClick={() => set('is_public', 1)}
            >
              <Icon name="globe" size={16} /> Public (Visible to everyone)
            </button>
            <button
              type="button"
              className={`vis-toggle-btn ${!form.is_public ? 'active' : ''}`}
              onClick={() => set('is_public', 0)}
            >
              <Icon name="lock" size={16} /> Private (Only for me)
            </button>
          </div>
          <small className="muted">
            {form.is_public
              ? 'Published for everyone to stream, search, and discover on Pulse.'
              : 'Kept private in your personal library. Only you can see and play it.'}
          </small>
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? <Spinner size={16} /> : song ? 'Save changes' : 'Upload track'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
