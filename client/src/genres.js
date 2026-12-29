// The canonical genre library — the single source of truth for every genre picker in the
// app (song upload/edit, admin retagging, album/artist forms, favorite-genre pickers) and
// for server-side normalisation, so a genre picked in the browser is stored exactly as the
// server expects it. Kept dependency-free (plain data + pure functions) so server/routes.js
// and server/db.js can import the same module from Node.
//
// Why grouped: the old flat list had 15 entries, which pushed everything else — most
// phonks included — into "Other" or onto a wrong flat tag. Grouped optgroups stay scannable
// in a native select even at a few hundred entries, and custom genres are still allowed
// (see GenreSelect) so the library never becomes a hard ceiling again.

export const GENRE_GROUPS = [
  {
    label: 'African & Diaspora',
    genres: [
      'Afrobeats', 'Afropop', 'Afro-fusion', 'Afrobeat', 'Amapiano', 'Afropiano', '3 Step',
      'Afro Soul', 'Afro Jazz', 'Afro Rock', 'Afro Swing', 'Alté', 'Street Pop', 'Highlife',
      'Palm-Wine', 'Fuji', 'Juju', 'Apala', 'Sakara', 'Waka', 'Makossa', 'Soukous',
      'Congolese Rumba', 'Bikutsi', 'Maskandi', 'Isicathamiya', 'Marabi', 'Cape Jazz',
      'Gqom', 'Kwaito', 'Shangaan Electro',
    ],
  },
  {
    label: 'Hip-Hop & Rap',
    genres: [
      'Hip-Hop', 'Rap', 'Trap', 'Boom Bap',
      'Old School Hip-Hop', 'East Coast Hip-Hop', 'West Coast Hip-Hop', 'Southern Hip-Hop',
      'Midwest Hip-Hop', 'Dirty South', 'Crunk', 'Hyphy', 'G-Funk', 'Gangsta Rap',
      'Conscious Hip-Hop', 'Alternative Hip-Hop', 'Jazz Rap', 'Horrorcore', 'Hardcore Hip-Hop',
      'Melodic Rap', 'Emo Rap', 'Trap Soul', 'UK Hip-Hop', 'UK Drill', 'Drill', 'Chicago Drill',
      'New York Drill', 'Afro Drill', 'Grime', 'Plugg', 'Rage Rap', 'Miami Bass',
    ],
  },
  {
    label: 'Phonk',
    genres: [
      'Phonk', 'Drift Phonk', 'Aggressive Phonk', 'Brazilian Phonk', 'Memphis Phonk',
      'House Phonk', 'Trap Phonk', 'Dark Phonk', 'Melodic Phonk', 'Night Drive Phonk',
      'Epic Phonk', 'Chill Phonk', 'Lo-Fi Phonk', 'Horror Phonk', 'Vapor Phonk',
      'Japanese Phonk', 'Slowed Phonk', 'Sped Up Phonk', 'Reverse Phonk', 'Velo Phonk',
    ],
  },
  {
    label: 'R&B, Soul & Funk',
    genres: [
      'R&B / Soul', 'Soul', 'Neo Soul', 'Contemporary R&B', 'Alternative R&B', 'Quiet Storm',
      'Motown', 'Funk', 'P-Funk', 'Disco', 'Boogie', 'New Jack Swing', 'Blue-Eyed Soul',
      'Northern Soul',
    ],
  },
  {
    label: 'Pop',
    genres: [
      'Pop', 'Dance-Pop', 'Electropop', 'Synthpop', 'Alt Pop', 'Indie Pop', 'Hyperpop',
      'Art Pop', 'Bubblegum Pop', 'Teen Pop', 'Chamber Pop', 'Disco-Pop', 'Funk Pop',
      'Glitch Pop', 'Noise Pop',
    ],
  },
  {
    label: 'Rock, Metal & Punk',
    genres: [
      'Rock', 'Alternative Rock', 'Indie Rock', 'Classic Rock', 'Soft Rock', 'Hard Rock',
      'Progressive Rock', 'Psychedelic Rock', 'Blues Rock', 'Folk Rock', 'Southern Rock',
      'Heartland Rock', 'Arena Rock', 'Garage Rock', 'Surf Rock', 'Math Rock', 'Post-Rock',
      'Noise Rock', 'Industrial Rock', 'Gothic Rock', 'New Wave', 'Ska', 'Two-Tone',
      'Punk Rock', 'Post-Punk', 'Hardcore Punk', 'Pop Punk', 'Skate Punk', 'Emo', 'Screamo',
      'Midwest Emo', 'Grunge', 'Shoegaze', 'Dream Pop', 'Power Pop', 'Jangle Pop',
      'Metal', 'Heavy Metal', 'Thrash Metal', 'Death Metal', 'Black Metal', 'Doom Metal',
      'Sludge Metal', 'Grindcore', 'Metalcore', 'Deathcore', 'Djent', 'Nu Metal',
      'Symphonic Metal', 'Power Metal', 'Folk Metal', 'Viking Metal', 'Progressive Metal',
      'Stoner Metal', 'Industrial Metal', 'Groove Metal', 'Alternative Metal', 'Rap Metal',
      'Rap Rock',
    ],
  },
  {
    label: 'Indie, Folk, Country & Americana',
    genres: [
      'Indie', 'Indie Folk', 'Folk', 'Contemporary Folk', 'Traditional Folk', 'Neo-Folk',
      'Chamber Folk', 'Freak Folk', 'Anti-Folk', 'Singer-Songwriter', 'Acoustic', 'Americana',
      'Country', 'Country Rock', 'Alternative Country', 'Outlaw Country', 'Country Pop',
      'Bluegrass', 'Progressive Bluegrass', 'Western Swing', 'Cosmic Country', 'Red Dirt',
      'Texas Country', 'Cajun', 'Zydeco',
    ],
  },
  {
    label: 'Electronic & Dance',
    genres: [
      'Electronic', 'EDM', 'Indie Dance', 'House', 'Deep House', 'Tech House',
      'Progressive House', 'Electro House', 'Big Room', 'Future House', 'Bass House',
      'Melodic House', 'Organic House', 'Afro House', 'Techno', 'Melodic Techno',
      'Minimal Techno', 'Acid Techno', 'Dub Techno', 'Drum and Bass', 'Liquid Drum and Bass',
      'Jungle', 'Dubstep', 'Riddim', 'Drumstep', 'Trance', 'Psytrance', 'Goa Trance',
      'Hardstyle', 'Gabber', 'Happy Hardcore', 'UK Garage', 'UK Funky', 'Bassline', '2-Step',
      'Speed Garage', 'Breakbeat', 'Breakcore', 'Electro', 'Trip-Hop', 'Chillwave',
      'Synthwave', 'Future Bass', 'Footwork', 'Juke', 'Jersey Club', 'Baltimore Club',
      'Hard Dance', 'IDM', 'Glitch',
    ],
  },
  {
    label: 'Jazz & Blues',
    genres: [
      'Jazz', 'Smooth Jazz', 'Contemporary Jazz', 'Bebop', 'Hard Bop', 'Cool Jazz',
      'Modal Jazz', 'Free Jazz', 'Avant-Garde Jazz', 'Jazz Fusion', 'Latin Jazz',
      'Afro-Cuban Jazz', 'Acid Jazz', 'Nu Jazz', 'Spiritual Jazz', 'Stride', 'Ragtime',
      'Swing', 'Big Band', 'Dixieland', 'Gypsy Jazz', 'Blues', 'Delta Blues', 'Chicago Blues',
      'Electric Blues', 'Soul Blues', 'Country Blues', 'Jump Blues', 'Boogie-Woogie',
    ],
  },
  {
    label: 'Latin & Caribbean',
    genres: [
      'Latin', 'Latin Pop', 'Reggaeton', 'Latin Trap', 'Bachata', 'Merengue', 'Salsa', 'Mambo',
      'Cha-Cha-Chá', 'Cumbia', 'Regional Mexican', 'Corrido', 'Corrido Tumbado', 'Banda',
      'Norteño', 'Ranchera', 'Mariachi', 'Tejano', 'Bolero', 'Danzón', 'Rumba', 'Bossa Nova',
      'Samba', 'Axé', 'Forró', 'MPB', 'Baile Funk', 'Funk Carioca', 'Dancehall', 'Reggae',
      'Roots Reggae', 'Dub', 'Lovers Rock', 'Soca', 'Calypso', 'Zouk', 'Kompa', 'Mento',
    ],
  },
  {
    label: 'Asian & Pacific',
    genres: [
      'K-Pop', 'J-Pop', 'C-Pop', 'Mandopop', 'Cantopop', 'P-Pop', 'OPM', 'T-Pop', 'V-Pop',
      'City Pop', 'Shibuya-kei', 'Visual Kei', 'J-Rock', 'Anison', 'Vocaloid', 'Bollywood',
      'Hindi Pop', 'Punjabi Pop', 'Bhangra', 'Dangdut', 'Indo Pop', 'Enka', 'Ghazal',
    ],
  },
  {
    label: 'Middle East & Global Traditions',
    genres: [
      'World', 'Arabic Pop', 'Khaliji', 'Arabic Classical', 'Persian Pop', 'Turkish Pop',
      'Arabesk', 'Raï', 'Chaabi', 'Gnawa', 'Andalusi', 'Mugham', 'Anatolian Rock', 'Flamenco',
      'Fado', 'Tango', 'Celtic', 'Balkan Brass', 'Gypsy Punk', 'Polka', 'Klezmer',
      'Russian Folk', 'Scandinavian Folk', 'Hawaiian', 'Polynesian', 'Pasifika', 'Indigenous',
    ],
  },
  {
    label: 'Gospel & Spiritual',
    genres: [
      'Gospel', 'Contemporary Gospel', 'Urban Gospel', 'Choir', 'Worship', 'Christian Pop',
      'Christian Rock', 'Christian Hip-Hop', 'CCM', 'Amapiano Gospel', 'Nasheed', 'Qawwali',
      'Sufi', 'Bhajan', 'Kirtan', 'Sacred', 'Gregorian Chant',
    ],
  },
  {
    label: 'Classical, Score & Stage',
    genres: [
      'Classical', 'Baroque', 'Classical Crossover', 'Neo-Classical', 'Contemporary Classical',
      'Minimalism', 'Orchestral', 'Chamber Music', 'Choral', 'Opera', 'Musical Theatre',
      'Film Score', 'Soundtrack', 'Video Game Music',
    ],
  },
  {
    label: 'Lo-Fi, Experimental & Internet',
    genres: [
      'Lo-Fi', 'Lo-Fi Hip-Hop', 'Chillout', 'Downtempo', 'Vaporwave', 'Future Funk', 'Nightcore',
      'Digicore', 'Hyperdrill', 'Experimental', 'Avant-Garde', 'Noise', 'Drone', 'Musique Concrète',
      'Plunderphonics', 'Deconstructed Club', 'Wonky', 'Chiptune', '8-Bit', 'Bitpop',
    ],
  },
  {
    label: 'Spoken, Seasonal & Other',
    genres: [
      'Spoken Word', 'Poetry', 'Comedy', 'Novelty', 'Parody', 'Kids', "Children's Music",
      'Holiday', 'Christmas Music', 'Other',
    ],
  },
];

export const ALL_GENRES = GENRE_GROUPS.flatMap((group) => group.genres);

/** Quick picks shown first in the favorite-genre picker (all must exist in ALL_GENRES). */
export const POPULAR_GENRES = [
  'Afrobeats', 'Afropop', 'Afro-fusion', 'Amapiano', 'Hip-Hop', 'Trap', 'Phonk', 'Drift Phonk', 'Drill',
  'UK Drill', 'Grime', 'R&B / Soul', 'Neo Soul', 'Pop', 'Indie', 'Indie Pop', 'Indie Rock',
  'Alternative Rock', 'Rock', 'Metal', 'Punk Rock', 'K-Pop', 'J-Pop', 'EDM', 'House', 'Techno',
  'Drum and Bass', 'Dubstep', 'Afro House', 'Jazz', 'Gospel', 'Latin Pop', 'Reggaeton',
  'Dancehall', 'Lo-Fi', 'Country', 'Folk', 'Classical', 'Synthpop',
];

/** Key folded the same way as genre names; values are canonical genre names. */
const GENRE_ALIASES = {
  rb: 'R&B / Soul',
  randb: 'R&B / Soul',
  rnb: 'R&B / Soul',
  rhythmandblues: 'R&B / Soul',
  soulrnb: 'R&B / Soul',
  dnb: 'Drum and Bass',
  dandb: 'Drum and Bass',
  drumandbass: 'Drum and Bass',
  altrock: 'Alternative Rock',
  alternativerock: 'Alternative Rock',
  alternative: 'Alternative Rock',
  indie: 'Indie',
  hiphopmusic: 'Hip-Hop',
  rapmusic: 'Rap',
  trapmusic: 'Trap',
  phonkmusic: 'Phonk',
  drift: 'Drift Phonk',
  velo: 'Velo Phonk',
  reversedphonk: 'Reverse Phonk',
  afrobeatsmusic: 'Afrobeats',
  housemusic: 'House',
  technomusic: 'Techno',
  edmmusic: 'EDM',
  gospelmusic: 'Gospel',
  worldmusic: 'World',
  soundtrackmusic: 'Soundtrack',
  christiangospel: 'Contemporary Gospel',
  slowjam: 'R&B / Soul',
  tophits: 'Pop',
  top40: 'Pop',
};

const SPECIAL_LETTERS = { 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ı': 'i' };

/** Fold a genre name for matching: case, accents, spaces and punctuation all ignored. */
export function foldGenreKey(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[łøđðþßæœı]/g, (ch) => SPECIAL_LETTERS[ch] || ch)
    .replace(/[^a-z0-9]+/g, '');
}

const CANONICAL_BY_KEY = new Map(ALL_GENRES.map((genre) => [foldGenreKey(genre), genre]));

/**
 * Canonicalise a free-text genre: known names and aliases become the library spelling,
 * anything else is preserved as a custom genre (trimmed, whitespace-collapsed, max 100
 * chars). Empty input returns '' so callers can turn that into null.
 */
export function normalizeGenre(value) {
  const cleaned = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const key = foldGenreKey(cleaned);
  if (CANONICAL_BY_KEY.has(key)) return CANONICAL_BY_KEY.get(key);
  if (Object.prototype.hasOwnProperty.call(GENRE_ALIASES, key)) return GENRE_ALIASES[key];
  return cleaned.slice(0, 100);
}

/** True when the value is one of the library genres (under any spelling/casing). */
export function isCanonicalGenre(value) {
  return CANONICAL_BY_KEY.has(foldGenreKey(value));
}

/** The optgroup label a genre belongs to, or null for a custom genre. */
export function genreGroupLabel(value) {
  const key = foldGenreKey(normalizeGenre(value));
  const group = GENRE_GROUPS.find((g) => g.genres.some((genre) => foldGenreKey(genre) === key));
  return group ? group.label : null;
}

function groupGenres(label) {
  const group = GENRE_GROUPS.find((g) => g.label === label);
  return group ? [...group.genres] : [];
}

/**
 * Which stored genre values should count as a match for a favorite genre?
 * Returns { exact, contains }: `exact` values are library genres to match whole, and
 * `contains` tokens match any stored genre containing them — that's how broad tastes
 * ("Pop", "Rock", "EDM") pull in their subgenres ("Dance-Pop", "Nu Metal", "Deep House")
 * while specific picks ("Phonk", "Amapiano") still catch their own variants
 * ("Brazilian Phonk"). The server turns these into parameterised LIKE conditions.
 */
export function genreMatchNeedles(favorite) {
  const canonical = normalizeGenre(favorite);
  if (!canonical) return { exact: [], contains: [] };
  const key = foldGenreKey(canonical);
  switch (key) {
    case 'pop':
      return { exact: [], contains: ['Pop'] };
    case 'indie':
      return { exact: [], contains: ['Indie'] };
    case 'rock':
      return { exact: [], contains: ['Rock', 'Metal', 'Punk', 'Emo', 'Grunge', 'Screamo'] };
    case 'alternativerock':
      return {
        exact: ['Alternative Rock', 'Indie Rock', 'Post-Punk', 'Grunge', 'Shoegaze', 'Dream Pop', 'Math Rock', 'Post-Rock', 'Noise Rock', 'Garage Rock', 'Psychedelic Rock', 'New Wave'],
        contains: [],
      };
    case 'kpop':
      return { exact: ['K-Pop'], contains: [] };
    case 'edm':
    case 'electronic':
      return { exact: groupGenres('Electronic & Dance'), contains: ['EDM', 'Electronic', 'Dance'] };
    case 'hiphop':
    case 'rap':
      return { exact: groupGenres('Hip-Hop & Rap'), contains: [] };
    case 'phonk':
      return { exact: groupGenres('Phonk'), contains: ['Phonk'] };
    case 'other':
      // Legacy favorite from the old 7-option picker, where "Other" was documented as
      // Afrobeats / R&B / Soul / Fusion. Keep matching those (plus Other itself, which
      // still holds plenty of mistagged tracks) instead of the old NOT-Pop/NOT-Rock bucket.
      return {
        exact: ['Afrobeats', 'Afropop', 'Afro-fusion', 'Amapiano', 'R&B / Soul', 'Soul', 'Funk', 'Neo Soul', 'Gospel', 'Other'],
        contains: [],
      };
    default:
      return { exact: [canonical], contains: [canonical] };
  }
}

/** Escape a token for a SQL LIKE pattern used with `ESCAPE '\'`. */
export function escapeLikePattern(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}
