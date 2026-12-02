import { useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import type { FieldErrorMap } from '@/lib/apiErrors';
import { fmtDayTime, fromLocalInput, toLocalInput } from '@/lib/caseStages';
import { casesApi, useCaseWrite, type CaseAction, type CaseDetail } from '@/hooks/queries/cases';
import { ChoiceGroup, ErrorSummary, SaveStatus, TextareaField, errorsFrom } from './formKit';
import { ReadOnlyNote, SentRow, notOpenReason } from './caseBits';
import { StageCard } from './StageCard';
import type { StepState } from './StageBar';

const LABELS: Record<string, string> = {
  exam_at: 'Fecha del examen',
  exam_results_at: 'Entrega de resultados',
  exam_notes: 'Notas',
  result: 'Resultado',
  reason: 'Motivo',
};

export function examenSummary(d: CaseDetail): string {
  return [
    d.examen.exam_at ? `Examen ${fmtDayTime(d.examen.exam_at)}` : 'Sin fecha de examen',
    d.examen.result ? d.examen.result_label : '',
  ].filter(Boolean).join(' · ');
}

/**
 * 5 · Examen: date and time, notes, when the results are given, the result
 * (Aceptado: on to «Inscripción»; No aceptado with a reason, which closes the
 * case) and the messages: exam date and result. The ficha de inscripción
 * lives in step 4 (it no longer waits for the exam).
 */
export function ExamenCard({ detail, state, open, onToggle, onSend }: {
  detail: CaseDetail;
  state: StepState;
  open: boolean;
  onToggle: () => void;
  onSend: (action: CaseAction) => void;
}) {
  const openCase = detail.stage !== 'cerrado' && detail.stage !== 'inscrito';
  const [examAt, setExamAt] = useState<string | null>(null);
  const [resultsAt, setResultsAt] = useState<string | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrorMap>({});
  const [saved, setSaved] = useState('');
  const [result, setResult] = useState<'' | 'aceptado' | 'no_aceptado'>('');
  const [reason, setReason] = useState('');
  const [resultErrors, setResultErrors] = useState<FieldErrorMap>({});
  const [changing, setChanging] = useState(false);

  const patch = useCaseWrite(detail.id, (body: Record<string, unknown>) => casesApi.patchStage(detail.id, 'examen', body));
  const patchResult = useCaseWrite(detail.id, (body: Record<string, unknown>) => casesApi.patchStage(detail.id, 'examen', body));

  const examValue = examAt ?? toLocalInput(detail.examen.exam_at);
  const resultsValue = resultsAt ?? toLocalInput(detail.examen.exam_results_at);
  const notesValue = notes ?? detail.examen.exam_notes;
  const dirty = examAt !== null || resultsAt !== null || notes !== null;

  const save = () => {
    const body: Record<string, unknown> = {};
    if (examAt !== null) body.exam_at = fromLocalInput(examAt);
    if (resultsAt !== null) body.exam_results_at = fromLocalInput(resultsAt);
    if (notes !== null) body.exam_notes = notes;
    if (examValue && resultsValue && resultsValue < examValue) {
      setErrors({ exam_results_at: 'La entrega de resultados debe ser después del examen.' });
      return;
    }
    setErrors({});
    setSaved('');
    patch.mutate(body, {
      onSuccess: (d) => {
        setExamAt(null); setResultsAt(null); setNotes(null);
        setSaved('Guardado.');
        toast.success(d.stage === 'examen' && detail.stage !== 'examen' ? 'Examen agendado. Expediente en «Examen».' : 'Examen guardado.');
      },
      onError: (e) => setErrors(errorsFrom(e)),
    });
  };

  const saveResult = () => {
    if (!result) { setResultErrors({ result: 'Elija el resultado.' }); return; }
    if (result === 'no_aceptado' && !reason.trim()) { setResultErrors({ reason: 'Escriba el motivo: el expediente se cierra.' }); return; }
    setResultErrors({});
    patchResult.mutate({ result, ...(result === 'no_aceptado' ? { reason: reason.trim() } : {}) }, {
      onSuccess: (d) => {
        setResult(''); setReason(''); setChanging(false);
        toast.success(result === 'no_aceptado'
          ? 'Expediente cerrado: no aceptado.'
          : `Aceptado. Expediente en «${d.stage_label}». Siguiente paso: enviar el resultado.`);
      },
      onError: (e) => setResultErrors(errorsFrom(e)),
    });
  };

  const scheduled = !!detail.examen.exam_at;
  // «Aceptado» while the family has not sent its ficha: the result carries its link.
  const resultWithFicha = detail.examen.result === 'aceptado' && detail.ficha_link.allowed
    && (!detail.ficha || detail.ficha.status === 'draft');

  return (
    <StageCard stage="examen" state={state} open={open} onToggle={onToggle} summary={examenSummary(detail)}>
      {openCase ? (
        <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }} aria-label="Fecha del examen">
          <div className="grid gap-3 sm:grid-cols-2">
            <DateTimeField id="exam-at" label="Fecha y hora del examen" value={examValue} error={errors.exam_at}
              onChange={(v) => { setExamAt(v); setSaved(''); }} />
            <DateTimeField id="exam-results-at" label="Entrega de resultados (opcional)" value={resultsValue} error={errors.exam_results_at}
              onChange={(v) => { setResultsAt(v); setSaved(''); }} />
          </div>
          <TextareaField label="Notas del examen (opcional)" id="exam-notes" value={notesValue} error={errors.exam_notes}
            onChange={(e) => { setNotes(e.target.value); setSaved(''); }} placeholder="Traer lápiz y goma. Dura 2 horas." />
          <ErrorSummary errors={errors} labels={LABELS} />
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" variant="secondary" loading={patch.isPending} disabled={!dirty}>
              {scheduled ? 'Guardar cambios' : 'Agendar examen'}
            </Button>
            <SaveStatus message={saved} />
          </div>
        </form>
      ) : (
        <dl className="grid gap-3 sm:grid-cols-2 text-sm">
          <div><dt className="text-xs text-subtle">Examen</dt><dd className="text-ink">{fmtDayTime(detail.examen.exam_at) || 'Sin fecha'}</dd></div>
          <div><dt className="text-xs text-subtle">Entrega de resultados</dt><dd className="text-ink">{fmtDayTime(detail.examen.exam_results_at) || 'Sin fecha'}</dd></div>
          {detail.examen.exam_notes && <div className="sm:col-span-2"><dt className="text-xs text-subtle">Notas</dt><dd className="whitespace-pre-line text-ink">{detail.examen.exam_notes}</dd></div>}
        </dl>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        <SentRow label="Fecha del examen a la familia" sentAt={detail.examen.date_sent_at} buttonLabel="Enviar fecha"
          onSend={() => onSend('send-exam-date')} disabled={!scheduled || !openCase} hint={scheduled ? 'Sin enviar' : 'Agende primero el examen'}
          disabledReason={notOpenReason(detail.stage)} />
        <SentRow label={resultWithFicha ? 'Resultado y ficha a la familia' : 'Resultado a la familia'} sentAt={detail.examen.result_sent_at}
          buttonLabel={resultWithFicha ? 'Enviar resultado y ficha' : 'Enviar resultado'}
          onSend={() => onSend('send-exam-result')} disabled={!detail.examen.result}
          hint={!detail.examen.result ? 'Registre primero el resultado' : resultWithFicha ? 'Sin enviar: lleva la liga de la ficha' : 'Sin enviar'} />
      </div>

      <div className="space-y-3 rounded-md border border-line p-4">
        <h3 className="font-semibold text-ink">Resultado del examen</h3>
        {detail.examen.result && (
          <p className="text-sm text-muted">Registrado: <strong className="text-ink">{detail.examen.result_label}</strong>
            {detail.examen.reason ? ` · ${detail.examen.reason}` : ''}</p>
        )}
        {openCase && detail.examen.result && !changing ? (
          <Button type="button" size="sm" variant="ghost" className="!text-purple" onClick={() => setChanging(true)}>Cambiar el resultado</Button>
        ) : openCase ? (
          <form noValidate className="space-y-3" onSubmit={(e) => { e.preventDefault(); saveResult(); }}>
            <ChoiceGroup
              legend="Resultado"
              name="exam-result"
              value={result}
              disabled={!scheduled}
              onChange={(v) => { setResult(v); setResultErrors({}); }}
              error={resultErrors.result}
              options={[
                { value: 'aceptado', label: 'Aceptado', hint: 'Pasa a «Inscripción».' },
                { value: 'no_aceptado', label: 'No aceptado', hint: 'Cierra el expediente.', tone: 'negative' },
              ]}
            />
            {!scheduled && <p className="text-xs text-muted">Agende primero la fecha del examen.</p>}
            {result === 'no_aceptado' && (
              <TextareaField label="Motivo (obligatorio)" id="exam-reason" value={reason} maxLength={500}
                onChange={(e) => { setReason(e.target.value); setResultErrors({}); }} error={resultErrors.reason}
                hint="Solo para el expediente: no se envía a la familia." />
            )}
            {resultErrors.detail && <ErrorSummary errors={{ detail: resultErrors.detail }} labels={{}} />}
            <Button type="submit" variant={result === 'no_aceptado' ? 'danger' : 'primary'} loading={patchResult.isPending} disabled={!result || !scheduled}>
              {result === 'no_aceptado' ? 'Guardar y cerrar expediente' : 'Guardar resultado'}
            </Button>
          </form>
        ) : <ReadOnlyNote stage={detail.stage} />}
      </div>

    </StageCard>
  );
}

function DateTimeField({ id, label, value, onChange, error }: {
  id: string; label: string; value: string; onChange: (v: string) => void; error?: string;
}) {
  return (
    <div className="w-full">
      <label htmlFor={id} className="label">{label}</label>
      <input
        id={id}
        type="datetime-local"
        className="input-field"
        value={value}
        step={300}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {error && <p id={`${id}-error`} className="mt-1.5 text-xs text-coral-600">{error}</p>}
    </div>
  );
}

export default ExamenCard;
