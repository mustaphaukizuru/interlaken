import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { SaveBar, SaveButton } from '@/components/admin/SaveBar';
import { PlaceholderChips } from '@/components/admin/PlaceholderChips';
import { insertAtCursor } from '@/lib/templatePlaceholders';
import { apiFieldErrors, apiErrorMessage, type FieldErrorMap } from '@/lib/apiErrors';
import { casesApi, caseKeys, useCaseTemplates, type CaseTemplates } from '@/hooks/queries/cases';

/** Display order: the process order of the messages. */
const ORDER = [
  'costs', 'visit_link', 'ficha_link', 'documents_link', 'exam_date',
  'exam_result_accepted', 'exam_result_accepted_beca', 'exam_result_not_accepted',
];

/**
 * Ajustes → «Mensajes del expediente»: the texts the Expediente sends
 * (cuotas, liga de visita, liga de la ficha, liga de documentos, fecha y
 * resultado del examen). The office may still edit a message for one family
 * before sending it (owner points B6); these are the starting texts.
 * Each one lists the data it may use as chips (a tap inserts it where the
 * cursor is) and, when the server gives one, a hint (the «Aceptado» result
 * carries the private ficha link); an empty or restored text goes back to
 * the built-in wording.
 */
export function CaseTemplatesCard() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useCaseTemplates();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<FieldErrorMap>({});
  const [saved, setSaved] = useState('');
  const refs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const save = useMutation({
    mutationFn: async (body: Record<string, string>) => (await casesApi.saveTemplates(body)).data,
    onSuccess: (res) => {
      qc.setQueryData<CaseTemplates>(caseKeys.templates, res);
      setDrafts({});
      setErrors({});
      setSaved('Mensajes guardados.');
      toast.success('Mensajes del expediente guardados.');
    },
    onError: (e) => {
      const f = apiFieldErrors(e);
      setErrors(Object.keys(f).length ? f : { detail: apiErrorMessage(e, 'No se pudieron guardar los mensajes.') });
    },
  });

  if (isError && !data) {
    return <Card title="Mensajes del expediente"><ErrorState title="No se pudieron cargar los mensajes" onRetry={() => refetch()} /></Card>;
  }
  if (isLoading || !data) {
    return <Card title="Mensajes del expediente"><div className="skeleton h-48 rounded-md" role="status" aria-label="Cargando mensajes" /></Card>;
  }

  const keys = [...ORDER.filter((k) => k in data.templates), ...Object.keys(data.templates).filter((k) => !ORDER.includes(k))];
  const value = (k: string) => drafts[k] ?? data.templates[k] ?? '';
  const changed = Object.entries(drafts).filter(([k, v]) => v !== data.templates[k]);

  const insert = (k: string, placeholder: string) => {
    const { next, placeCursor } = insertAtCursor(refs.current[k], value(k), placeholder);
    setDrafts((d) => ({ ...d, [k]: next }));
    setSaved('');
    placeCursor();
  };

  const submit = () => {
    // The built-in text is stored as «no customization» ('').
    const body = Object.fromEntries(changed.map(([k, v]) => [k, v.trim() === (data.defaults[k] ?? '').trim() ? '' : v]));
    save.mutate(body);
  };

  return (
    <Card title="Mensajes del expediente" subtitle="Lo que reciben las familias por correo o WhatsApp desde el expediente de admisión.">
      <div className="space-y-6">
        <p className="text-sm text-muted">
          «Texto del sistema» es el mensaje que trae la aplicación; «Personalizado», uno que el colegio cambió.
          Si borra un mensaje o lo restaura, vuelve el texto del sistema.
        </p>
        {keys.map((k) => {
          const custom = data.customized.includes(k);
          const isDefault = value(k).trim() === (data.defaults[k] ?? '').trim();
          const errId = `tpl-${k}-error`;
          const hint = data.hints?.[k];
          const hintId = `tpl-${k}-hint`;
          return (
            <div key={k} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={`tpl-${k}`} className="font-semibold text-ink">{data.labels[k] ?? k}</label>
                <Badge variant={custom ? 'info' : 'neutral'}>{custom ? 'Personalizado' : 'Texto del sistema'}</Badge>
              </div>
              <PlaceholderChips placeholders={data.placeholders[k] ?? []} label={data.labels[k] ?? k} onInsert={(p) => insert(k, p)} />
              {hint && <p id={hintId} className="text-xs text-muted">{hint}</p>}
              <textarea
                id={`tpl-${k}`}
                ref={(el) => { refs.current[k] = el; }}
                className="input-field min-h-[120px]"
                value={value(k)}
                maxLength={2000}
                aria-invalid={errors[k] ? true : undefined}
                aria-describedby={[errors[k] ? errId : '', hint ? hintId : ''].filter(Boolean).join(' ') || undefined}
                onChange={(e) => { setDrafts((d) => ({ ...d, [k]: e.target.value })); setSaved(''); }}
              />
              {errors[k] && <p id={errId} className="text-xs text-coral-600">{errors[k]}</p>}
              {!isDefault && (
                <Button type="button" size="sm" variant="ghost" onClick={() => { setDrafts((d) => ({ ...d, [k]: data.defaults[k] ?? '' })); setSaved(''); }}>
                  <RotateCcw size={14} aria-hidden="true" /> Restaurar el texto del sistema
                </Button>
              )}
            </div>
          );
        })}
        {errors.detail && <p role="alert" className="text-sm text-coral-600">{errors.detail}</p>}
        {Object.keys(errors).some((k) => k !== 'detail') && (
          <p role="alert" className="text-sm text-coral-600">Revise los mensajes marcados: hay datos que no existen.</p>
        )}
        <SaveBar note={changed.length > 0
          ? (changed.length === 1 ? '1 mensaje con cambios sin guardar' : `${changed.length} mensajes con cambios sin guardar`)
          : saved && <span className="text-green-700">{saved}</span>}>
          {changed.length > 0 && (
            <Button type="button" size="sm" variant="ghost" className="text-sm" onClick={() => { setDrafts({}); setErrors({}); }}>Descartar cambios</Button>
          )}
          <SaveButton label="Guardar mensajes" dirty={changed.length > 0} loading={save.isPending} onClick={submit} />
        </SaveBar>
      </div>
    </Card>
  );
}

export default CaseTemplatesCard;
