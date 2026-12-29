/**
 * Free-text number field with a dropdown of suggestions — the same
 * "dropdown plus editable box" pattern as ArtistField: pick a known value
 * from the list, or type any other one. Used for album track numbers,
 * which stop at `max` (default 90).
 */
export default function NumberField({ value, onChange, min = 1, max = 90, listId = 'number-options', label = 'Number', placeholder }) {
  const shown = value === null || value === undefined ? '' : value;
  const parsed = Number(shown);
  const hint = Number.isFinite(parsed) && parsed >= min && parsed <= max
    ? `Track number ${shown} of at most ${max}.`
    : `Pick a number from the list, or type one (${min}–${max}).`;

  return (
    <>
      <input
        type="number"
        list={listId}
        min={min}
        max={max}
        value={shown}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder || `Type a number (${min}–${max})`}
        autoComplete="off"
        aria-label={label}
      />
      <datalist id={listId}>
        {Array.from({ length: max - min + 1 }, (_, i) => min + i).map((n) => <option key={n} value={n} />)}
      </datalist>
      <small className="field-hint">{hint}</small>
    </>
  );
}
