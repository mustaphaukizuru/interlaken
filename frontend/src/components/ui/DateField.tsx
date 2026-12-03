import { useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { formatDate, maskDate, parseDate } from '@/lib/dateText';

/**
 * Date entry that always reads dd/mm/aaaa (B7, live check 2026-12-02).
 *
 * A native `<input type="date">` shows the BROWSER's format: an English
 * Chrome on the office laptop printed «12/01/2026» for 1 December while every
 * table says «01/12/2026». This field is a plain text input with a
 * dd/mm/aaaa mask (digits only, slashes added for you, `1/12/2026` accepted)
 * plus a calendar button that opens the native picker of a hidden date input,
 * so the picker stays the platform's own. The value in and out is ISO
 * (`yyyy-mm-dd`, or '' when empty): callers keep their URL params as they are.
 */

interface Props {
  id: string;
  value: string;
  onChange: (iso: string) => void;
  min?: string;
  max?: string;
  className?: string;
  /** Accessible name of the calendar button, e.g. «Elegir la fecha Desde». */
  pickerLabel?: string;
}

export function DateField({ id, value, onChange, min, max, className = '', pickerLabel = 'Elegir en el calendario' }: Props) {
  const [text, setText] = useState(() => formatDate(value));
  const [invalid, setInvalid] = useState(false);
  const [shownValue, setShownValue] = useState(value);
  const nativeRef = useRef<HTMLInputElement>(null);

  // A preset, «Limpiar» or the picker changed the value: show it, unless the
  // text being typed already means exactly that date (state adjusted while
  // rendering, as React recommends, not in an effect).
  if (value !== shownValue) {
    setShownValue(value);
    if (parseDate(text) !== value) setText(formatDate(value));
    setInvalid(false);
  }

  const openPicker = () => {
    const el = nativeRef.current;
    if (!el) return;
    try {
      if (typeof el.showPicker === 'function') {
        el.showPicker();
        return;
      }
    } catch {
      /* not allowed here: fall back to focusing the native field */
    }
    el.focus();
    el.click();
  };

  return (
    <div className={`relative ${className}`.trim()}>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        placeholder="dd/mm/aaaa"
        maxLength={10}
        aria-describedby={`${id}-formato`}
        aria-invalid={invalid || undefined}
        className={`input-field min-h-[44px] pr-11 tabular-nums ${invalid ? '!border-danger' : ''}`}
        value={text}
        onChange={(e) => {
          const next = maskDate(e.target.value);
          setText(next);
          const iso = parseDate(next);
          if (iso !== null) {
            setInvalid(false);
            if (iso !== value) onChange(iso);
          }
        }}
        onBlur={() => setInvalid(parseDate(text) === null)}
      />
      <span id={`${id}-formato`} className="sr-only">
        {invalid ? 'Fecha no válida. ' : ''}Formato día, mes y año: dd/mm/aaaa.
      </span>
      <button
        type="button"
        onClick={openPicker}
        aria-label={pickerLabel}
        className="absolute right-1 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-sm text-subtle hover:bg-cream hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
      >
        <CalendarDays size={18} aria-hidden="true" />
      </button>
      {/* The platform picker, opened by the button; never focused by Tab. */}
      <input
        ref={nativeRef}
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 right-2 h-px w-px opacity-0"
        value={value}
        min={min}
        max={max}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export default DateField;
