import { useId, useMemo, useState } from 'react';
import Icon from './Icon.jsx';
import {
  GENRE_GROUPS, ALL_GENRES, POPULAR_GENRES,
  normalizeGenre, isCanonicalGenre, foldGenreKey, genreGroupLabel,
} from '../genres.js';

const CUSTOM_VALUE = '__custom__';

/**
 * Grouped genre <select> backed by the canonical library in genres.js, with an optional
 * "Custom genre…" escape hatch — a revealed text input — so anything the library doesn't
 * cover yet can still be tagged precisely instead of being dumped into "Other".
 * `value`/`onChange` work with plain genre strings, exactly like the selects and inputs
 * this replaces; unknown current values are offered back as a "(current)" option.
 */
export default function GenreSelect({
  value = '',
  onChange,
  placeholder = '— Select genre —',
  allowCustom = true,
  id,
  ariaLabel,
}) {
  const autoId = useId();
  const inputId = `${autoId}-custom`;
  const canonical = value ? normalizeGenre(value) : '';
  const known = !value || isCanonicalGenre(value);
  const [customOpen, setCustomOpen] = useState(() => !!value && !isCanonicalGenre(value));
  const showCustom = allowCustom && (!known || customOpen);
  const selectValue = showCustom ? CUSTOM_VALUE : canonical;

  const handleSelect = (e) => {
    const next = e.target.value;
    if (next === CUSTOM_VALUE) {
      setCustomOpen(true);
      onChange('');
    } else {
      setCustomOpen(false);
      onChange(next);
    }
  };

  return (
    <>
      <select
        id={id}
        aria-label={ariaLabel}
        value={selectValue}
        onChange={handleSelect}
      >
        <option value="">{placeholder}</option>
        {!known && <option value={value}>{value} (current)</option>}
        {GENRE_GROUPS.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.genres.map((genre) => (
              <option key={genre} value={genre}>{genre}</option>
            ))}
          </optgroup>
        ))}
        {allowCustom && <option value={CUSTOM_VALUE}>Custom genre…</option>}
      </select>
      {showCustom && (
        <input
          id={inputId}
          aria-label="Custom genre"
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Type a custom genre — e.g. Phonk, Amapiano, Drift Phonk"
          maxLength={100}
          style={{ marginTop: 8 }}
        />
      )}
    </>
  );
}

/**
 * Favorite-genre picker for registration/settings: pick up to `max` (default 3) genres to
 * personalise recommendations. With no search text it shows the popular picks; typing
 * searches the whole library by name or group ("phonk", "drill", "african" all work).
 */
export function FavoriteGenrePicker({ value = [], onChange, max = 3, onLimitReached }) {
  const [query, setQuery] = useState('');

  const selected = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const genre of value || []) {
      const canonical = normalizeGenre(genre);
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  }, [value]);

  const results = useMemo(() => {
    const terms = query.trim().split(/\s+/).map(foldGenreKey).filter(Boolean);
    if (!terms.length) return POPULAR_GENRES;
    return ALL_GENRES
      .filter((genre) => {
        const haystack = foldGenreKey(`${genre} ${genreGroupLabel(genre) || ''}`);
        return terms.every((term) => haystack.includes(term));
      })
      .slice(0, 80);
  }, [query]);

  const toggle = (genre) => {
    const canonical = normalizeGenre(genre);
    if (selected.includes(canonical)) {
      onChange(selected.filter((g) => g !== canonical));
    } else if (selected.length >= max) {
      if (onLimitReached) onLimitReached();
    } else {
      onChange([...selected, canonical]);
    }
  };

  return (
    <div>
      {selected.length > 0 && (
        <div className="genre-pick-row" style={{ marginBottom: 10 }} aria-label="Selected favorite genres">
          {selected.map((genre) => (
            <button
              key={genre}
              type="button"
              className="genre-pick on"
              onClick={() => toggle(genre)}
              title={`Remove ${genre}`}
            >
              {genre} <Icon name="close" size={12} />
            </button>
          ))}
        </div>
      )}
      <label className="field">
        <span>Search genres</span>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${ALL_GENRES.length} genres — try phonk, amapiano, drill, jazz…`}
        />
      </label>
      <p className="field-hint" style={{ marginTop: 8 }}>
        {query.trim()
          ? `${results.length} matching genre${results.length === 1 ? '' : 's'} — tap to add or remove (max ${max}).`
          : 'Popular picks — search above for anything else in the library.'}
      </p>
      <div className="genre-pick-row" style={{ marginTop: 10 }}>
        {results.map((genre) => {
          const isSelected = selected.includes(genre);
          const dimmed = !isSelected && selected.length >= max;
          return (
            <button
              key={genre}
              type="button"
              aria-pressed={isSelected}
              title={genreGroupLabel(genre) || ''}
              className={`genre-pick ${isSelected ? 'on' : ''}`}
              style={dimmed ? { opacity: 0.45 } : undefined}
              onClick={() => toggle(genre)}
            >
              {genre}
            </button>
          );
        })}
        {query.trim() && results.length === 0 && (
          <span className="muted">No library genre matches “{query.trim()}” — clear the search to browse popular picks.</span>
        )}
      </div>
    </div>
  );
}
