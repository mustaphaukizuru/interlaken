import type { ReactNode } from 'react';
import { Check, Save } from 'lucide-react';
import { Button } from '@/components/ui/Button';

/**
 * The one save button of a settings section (LIVE-CHECK 2026-12-02, C7 + C29).
 * Its label says what it saves («Guardar contacto»). With nothing to save it
 * says «Sin cambios» in a quiet neutral style instead of a pale, disabled
 * «Guardar» that reads as broken; the accessible name keeps the section
 * («Sin cambios en contacto»).
 */
export function SaveButton({
  label,
  dirty,
  loading = false,
  disabled = false,
  onClick,
  className = '',
  type = 'button',
  form,
}: {
  /** «Guardar contacto»: a verb and what is saved. */
  label: string;
  /** Something changed since the last save. */
  dirty: boolean;
  loading?: boolean;
  /** Blocked for another reason (settings not loaded yet). */
  disabled?: boolean;
  onClick?: () => void;
  className?: string;
  type?: 'button' | 'submit';
  form?: string;
}) {
  if (!dirty && !loading) {
    const what = label.replace(/^Guardar\s+/i, '');
    return (
      <button
        type="button"
        disabled
        className={`inline-flex min-h-[44px] cursor-default items-center justify-center gap-1.5 rounded-sm border border-line bg-cream/60 px-3 text-sm font-medium text-muted sm:min-h-[36px] ${className}`}
      >
        <Check className="h-4 w-4" aria-hidden="true" />
        Sin cambios<span className="sr-only"> en {what}</span>
      </button>
    );
  }
  return (
    <Button
      type={type}
      form={form}
      size="sm"
      onClick={onClick}
      loading={loading}
      disabled={disabled}
      className={`text-sm ${className}`}
    >
      {!loading && <Save className="h-4 w-4" aria-hidden="true" />} {label}
    </Button>
  );
}

/**
 * The footer every saving section ends with: an optional note on the left
 * («Cambios sin guardar») and the section's SaveButton on the right.
 */
export function SaveBar({ children, note, className = '' }: { children: ReactNode; note?: ReactNode; className?: string }) {
  return (
    <div className={`mt-5 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-line pt-4 ${className}`}>
      {note && <p className="mr-auto text-sm text-muted" aria-live="polite">{note}</p>}
      {children}
    </div>
  );
}

/** «Cambios sin guardar», the note a dirty section shows next to its button. */
export const UNSAVED_NOTE = 'Cambios sin guardar';
