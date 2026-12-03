/**
 * The data a message template may use, as chips: a tap inserts it where the
 * cursor is (LIVE-CHECK 2026-12-02, C28: one style for «Plantillas de
 * admisiones» and «Mensajes del expediente», the Spanish names).
 */
export function PlaceholderChips({
  placeholders,
  label,
  onInsert,
}: {
  placeholders: string[];
  /** The template's name, for the group's accessible name. */
  label: string;
  onInsert: (placeholder: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" aria-label={`Datos disponibles para «${label}»`} role="group">
      {placeholders.map((p) => (
        <button key={p} type="button" onClick={() => onInsert(p)} aria-label={`Insertar ${p}`}
          className="inline-flex min-h-[36px] items-center rounded-sm bg-cream px-2.5 font-mono text-xs text-ink ring-1 ring-inset ring-line hover:bg-purple/10 hover:text-purple focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40">
          {p}
        </button>
      ))}
    </div>
  );
}
