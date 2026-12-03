import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { contentApi } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';
import type { SiteSettings } from '@/types/content';
import { EMAIL_LIST_FIELD, parseEmails } from './BillingEmailsCard';
import { SaveBar, SaveButton, UNSAVED_NOTE } from './SaveBar';

type Group = 'preescolar' | 'primaria' | 'secundaria' | 'direccion';
type Notices = Partial<Record<Group, string[]>>;

const GROUPS: { key: Group; label: string; placeholder: string }[] = [
  { key: 'preescolar', label: 'Preescolar (incluye Maternal)', placeholder: 'coordinacion.preescolar@interlaken.com.mx' },
  { key: 'primaria', label: 'Primaria', placeholder: 'coordinacion.primaria@interlaken.com.mx' },
  { key: 'secundaria', label: 'Secundaria', placeholder: 'coordinacion.secundaria@interlaken.com.mx' },
  { key: 'direccion', label: 'Dirección', placeholder: 'direccion@interlaken.com.mx' },
];

const asText = (v: Notices | undefined) => Object.fromEntries(GROUPS.map((g) => [g.key, (v?.[g.key] ?? []).join('\n')])) as Record<Group, string>;

/**
 * Ajustes → «Avisos de nuevos inscritos» (owner points B8, 2026-12-01): the
 * school addresses that may receive the internal notice of a new student, per
 * section. The Expediente offers them in «Enviar copia a» when sending an
 * «Aceptado» result and when marking «Inscrito», with the case's level and
 * «Dirección» pre-ticked. Admin only, never public; saved on its own and
 * written to Auditoría. The notice never carries a family link.
 */
export function EnrolledNoticeEmailsCard({ value, loaded }: { value: Notices | undefined; loaded: boolean }) {
  const qc = useQueryClient();
  const saved = asText(value);
  const savedKey = JSON.stringify(saved);
  const [text, setText] = useState(saved);
  const [error, setError] = useState('');
  // The saved lists arrive after the first render (and after each save):
  // take them when they change, adjusting state during render.
  const [seen, setSeen] = useState(savedKey);
  if (savedKey !== seen) {
    setSeen(savedKey);
    setText(saved);
  }

  const parsed = Object.fromEntries(GROUPS.map((g) => [g.key, parseEmails(text[g.key])])) as Record<Group, string[]>;
  const dirty = GROUPS.some((g) => parseEmails(text[g.key]).join('\n') !== parseEmails(saved[g.key]).join('\n'));

  const save = useMutation({
    mutationFn: (notices: Record<Group, string[]>) => contentApi.adminUpdateSettings({ enrolled_notice_emails: notices }),
    onSuccess: (res) => {
      const next = (res?.data as Partial<SiteSettings> | undefined)?.enrolled_notice_emails ?? parsed;
      qc.setQueryData<Partial<SiteSettings>>(['admin-site-settings'], (prev) => ({ ...prev, enrolled_notice_emails: next }));
      void qc.invalidateQueries({ queryKey: ['admin-site-settings'] });
      setError('');
      toast.success('Avisos de nuevos inscritos guardados.');
    },
    onError: (err) => {
      const fields = apiFieldErrors(err);
      setError(fields.enrolled_notice_emails || fields.detail || 'No se pudo guardar.');
    },
  });

  return (
    <Card title="Avisos de nuevos inscritos">
      <div className="space-y-3 text-sm">
        <p className="text-subtle">
          Correos del colegio que pueden recibir un aviso interno cuando un alumno es aceptado o queda inscrito. En el
          expediente aparecen en «Enviar copia a», con la sección del alumno y Dirección ya marcadas. El aviso lleva el
          alumno, el grado y el ciclo; nunca ligas ni datos de contacto de la familia.
        </p>
        <div className="grid gap-3">
          {GROUPS.map((g) => (
            <div key={g.key}>
              <label htmlFor={`notice-${g.key}`} className="label">{g.label}</label>
              <textarea
                id={`notice-${g.key}`}
                rows={2}
                value={text[g.key]}
                disabled={!loaded}
                onChange={(e) => { setText((t) => ({ ...t, [g.key]: e.target.value })); setError(''); }}
                aria-describedby="notice-emails-hint"
                aria-invalid={error ? true : undefined}
                wrap="off"
                spellCheck={false}
                className={EMAIL_LIST_FIELD}
                placeholder={`Ej. ${g.placeholder}`}
              />
            </div>
          ))}
        </div>
        <p id="notice-emails-hint" className="text-xs text-subtle">Un correo por línea, hasta 5 por sección.</p>
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
        <SaveBar note={dirty ? UNSAVED_NOTE : undefined}>
          <SaveButton
            label="Guardar avisos"
            dirty={dirty}
            disabled={!loaded}
            loading={save.isPending}
            onClick={() => save.mutate(parsed)}
          />
        </SaveBar>
      </div>
    </Card>
  );
}

export default EnrolledNoticeEmailsCard;
