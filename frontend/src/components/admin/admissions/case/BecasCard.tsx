import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import type { FieldErrorMap } from '@/lib/apiErrors';
import { fmtDay } from '@/lib/caseStages';
import { casesApi, useCaseWrite, type CaseDetail } from '@/hooks/queries/cases';
import { ErrorSummary, SaveStatus, TextareaField, errorsFrom } from './formKit';
import { ReadOnlyNote } from './caseBits';
import { DiscountEditor } from './DiscountEditor';
import { StageCard } from './StageCard';
import type { StepState } from './StageBar';

export function becasSummary(d: CaseDetail): string {
  const n = d.becas.discounts.length;
  return [
    n ? `${n} ${n === 1 ? 'beca o descuento' : 'becas o descuentos'}` : '',
    d.becas.agreements_note.trim() ? 'con acuerdos' : '',
    d.becas.outcome === 'sin_beca' ? 'Sin beca' : '',
  ].filter(Boolean).join(' · ') || 'Sin registrar';
}

/**
 * 3 · Becas y descuentos: the becas/descuentos agreed with the family
 * (`DiscountEditor`) and a note of other agreements. The office leaves the
 * step with «Continuar» (when there is a beca or an agreement) or «Sin beca:
 * continuar» (records that none was given); both are audited and move the
 * case to «Ficha de inscripción y documentación».
 */
export function BecasCard({ detail, state, open, onToggle }: {
  detail: CaseDetail;
  state: StepState;
  open: boolean;
  onToggle: () => void;
}) {
  const openCase = detail.stage !== 'cerrado' && detail.stage !== 'inscrito';
  const [agreements, setAgreements] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [errors, setErrors] = useState<FieldErrorMap>({});
  const patch = useCaseWrite(detail.id, (body: Record<string, unknown>) => casesApi.patchStage(detail.id, 'becas', body));
  const agreementsValue = agreements ?? detail.becas.agreements_note;
  const hasBecas = detail.becas.discounts.length > 0;
  const dirty = agreements !== null && agreements !== detail.becas.agreements_note;
  const hasAgreements = agreementsValue.trim().length > 0;
  const atStep = detail.stage === 'becas';

  const saveAgreements = () => {
    setErrors({});
    patch.mutate({ agreements_note: agreementsValue }, {
      onSuccess: () => { setAgreements(null); setSaved('Acuerdos guardados.'); },
      onError: (e) => setErrors(errorsFrom(e)),
    });
  };

  // «Continuar» saves pending agreements in the same request.
  const leave = (outcome: 'con_beca' | 'sin_beca') => {
    setErrors({});
    const body: Record<string, unknown> = { outcome };
    if (dirty) body.agreements_note = agreementsValue;
    patch.mutate(body, {
      onSuccess: (d) => {
        setAgreements(null); setSaved('');
        toast.success(`${outcome === 'sin_beca' ? 'Registrado: sin beca.' : 'Becas y acuerdos registrados.'} Expediente en «${d.stage_label}».`);
      },
      onError: (e) => setErrors(errorsFrom(e)),
    });
  };

  return (
    <StageCard stage="becas" state={state} open={open} onToggle={onToggle} summary={becasSummary(detail)}>
      <DiscountEditor detail={detail} readOnly={!openCase} />

      <div className="space-y-3">
        <TextareaField label="Otros acuerdos con la familia" id="agreements-note" value={agreementsValue}
          disabled={!openCase} onChange={(e) => { setAgreements(e.target.value); setSaved(''); setErrors({}); }} error={errors.agreements_note}
          placeholder="Pagará la inscripción en dos partes; entrega el acta original en enero." />
        {openCase && (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="secondary" size="sm" onClick={saveAgreements} loading={patch.isPending} disabled={!dirty}>
              Guardar acuerdos
            </Button>
            <SaveStatus message={saved} />
          </div>
        )}
      </div>

      {detail.becas.outcome && (
        <p className="text-sm text-muted">
          Registrado: <strong className="text-ink">{detail.becas.outcome_label}</strong>
          {detail.becas.outcome_at ? ` · ${fmtDay(detail.becas.outcome_at)}` : ''}
        </p>
      )}

      {openCase && atStep ? (
        <div className="space-y-3 rounded-md bg-cream-2 p-4">
          <p className="text-sm text-muted">Al terminar, el expediente pasa a «Ficha de inscripción y documentación».</p>
          <ErrorSummary labels={{ outcome: 'Becas y descuentos' }}
            errors={Object.fromEntries(Object.entries(errors).filter(([k, v]) => v && (k === 'outcome' || k === 'detail')))} />
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button type="button" onClick={() => leave('con_beca')} loading={patch.isPending}
              disabled={!hasBecas && !hasAgreements}>
              Continuar <ArrowRight size={16} aria-hidden="true" />
            </Button>
            <Button type="button" variant="secondary" onClick={() => leave('sin_beca')} loading={patch.isPending} disabled={hasBecas}>
              Sin beca: continuar
            </Button>
          </div>
          {!hasBecas && !hasAgreements && (
            <p className="text-xs text-muted">«Continuar» se activa al agregar una beca, un descuento o un acuerdo.</p>
          )}
          {hasBecas && <p className="text-xs text-muted">Hay becas registradas: use «Continuar».</p>}
        </div>
      ) : !openCase ? <ReadOnlyNote stage={detail.stage} /> : null}
    </StageCard>
  );
}

export default BecasCard;
