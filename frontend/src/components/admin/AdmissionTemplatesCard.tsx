import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { RotateCcw } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { SaveBar, SaveButton, UNSAVED_NOTE } from '@/components/admin/SaveBar';
import { PlaceholderChips } from '@/components/admin/PlaceholderChips';
import { insertAtCursor, legacyNamesIn, withSpanishNames } from '@/lib/templatePlaceholders';
import { admissionsApi } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';

type Templates = {
  missing_docs: string;
  default_missing_docs: string;
  placeholders: string[];
  /** Older English name → its Spanish one (`{parent_name}` → `{tutor}`); still valid. */
  legacy_placeholders?: Record<string, string>;
};

const TEMPLATES_KEY = ['admissions-templates'] as const;

/** What each datum becomes in the message. */
const MEANING: Record<string, string> = {
  '{tutor}': 'el nombre del tutor',
  '{alumno}': 'el nombre del alumno',
  '{faltantes}': 'la lista de documentos que faltan',
  '{liga}': 'el enlace para subirlos',
};

/**
 * Ajustes → «Plantillas de admisiones» (BACKLOG P4-1): the «Documentos
 * faltantes» email. Its data use the same Spanish names and chips as
 * «Mensajes del expediente» (LIVE-CHECK 2026-12-02, C28); a text saved with
 * the older English names keeps working and can be switched in one tap.
 */
export function AdmissionTemplatesCard() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: TEMPLATES_KEY,
    queryFn: async () => (await admissionsApi.getTemplates()).data as Templates,
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const value = draft ?? data?.missing_docs ?? '';
  const dirty = draft !== null && draft !== (data?.missing_docs ?? '');
  const save = useMutation({
    mutationFn: (missing_docs: string) => admissionsApi.updateTemplates({ missing_docs }),
    onSuccess: (res, sent) => {
      // Write the saved text into the cache before dropping the draft, so the
      // textarea keeps showing what was just saved (not the old cached copy).
      const saved = res?.data?.missing_docs ?? sent;
      qc.setQueryData<Templates>(TEMPLATES_KEY, (prev) => (prev ? { ...prev, missing_docs: saved } : prev));
      setDraft(null);
      setError('');
      qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
      toast.success('Plantilla guardada.');
    },
    onError: (e) => setError(apiFieldErrors(e).missing_docs || 'No se pudo guardar.'),
  });

  if (isError && !data) {
    return (
      <Card title="Plantillas de admisiones">
        <ErrorState title="No se pudo cargar la plantilla" onRetry={() => refetch()} />
      </Card>
    );
  }
  if (isLoading) {
    return (
      <Card title="Plantillas de admisiones">
        <div className="skeleton h-48 rounded-md" role="status" aria-label="Cargando plantilla" />
      </Card>
    );
  }

  const placeholders = data?.placeholders ?? [];
  const legacy = data?.legacy_placeholders ?? {};
  const oldNames = legacyNamesIn(value, legacy);
  const isDefault = value.trim() === (data?.default_missing_docs ?? '').trim();
  const edit = (next: string) => { setDraft(next); setError(''); };
  const insert = (p: string) => {
    const { next, placeCursor } = insertAtCursor(ref.current, value, p);
    edit(next);
    placeCursor();
  };
  const described = ['tpl-missing-hint', oldNames.length ? 'tpl-missing-legacy' : '', error ? 'tpl-missing-error' : '']
    .filter(Boolean).join(' ');

  return (
    <Card title="Plantillas de admisiones" subtitle="El correo que se envía con «Pedir documentos» desde el pipeline y la lista de documentos.">
      <div className="space-y-2">
        <label className="block font-semibold text-ink" htmlFor="tpl-missing">Documentos faltantes</label>
        <PlaceholderChips placeholders={placeholders} label="Documentos faltantes" onInsert={insert} />
        <p id="tpl-missing-hint" className="text-xs text-muted">
          Toque un dato para ponerlo donde está el cursor.{' '}
          {placeholders.filter((p) => MEANING[p]).map((p, i, all) => (
            <span key={p}><code className="font-mono">{p}</code> es {MEANING[p]}{i < all.length - 1 ? '; ' : '.'}</span>
          ))}
        </p>
        <textarea
          id="tpl-missing"
          ref={ref}
          className="input-field min-h-[180px]"
          rows={8}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          onChange={(e) => edit(e.target.value)}
        />
        {oldNames.length > 0 && (
          <div id="tpl-missing-legacy" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-cream px-3 py-2 text-sm text-ink">
            <span>
              Este texto usa nombres anteriores ({oldNames.map((o, i) => (
                <span key={o}><code className="font-mono text-xs">{o}</code>{i < oldNames.length - 1 ? ', ' : ''}</span>
              ))}). Siguen funcionando igual.
            </span>
            <Button type="button" size="sm" variant="ghost" className="text-sm text-purple" onClick={() => edit(withSpanishNames(value, legacy))}>
              Cambiar a los nombres en español
            </Button>
          </div>
        )}
        {error && <p id="tpl-missing-error" className="text-sm text-coral-600" role="alert">{error}</p>}
        {!isDefault && (
          <Button type="button" size="sm" variant="ghost" className="text-sm" onClick={() => edit(data?.default_missing_docs ?? '')}>
            <RotateCcw size={14} aria-hidden="true" /> Restaurar la predeterminada
          </Button>
        )}
      </div>
      <SaveBar note={dirty ? UNSAVED_NOTE : undefined}>
        <SaveButton label="Guardar plantilla" dirty={dirty} loading={save.isPending} onClick={() => save.mutate(value)} />
      </SaveBar>
    </Card>
  );
}

export default AdmissionTemplatesCard;
