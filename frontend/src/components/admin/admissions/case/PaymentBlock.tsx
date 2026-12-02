import { useState } from 'react';
import { Plus, Receipt, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import type { FieldErrorMap } from '@/lib/apiErrors';
import { useDirtyCloseGuard, useReportDirty, valuesDiffer } from '@/hooks/useDirtyCloseGuard';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { todayLocal } from '@/lib/caseStages';
import {
  casesApi, useCaseSideWrite, type CaseDetail, type CasePayment, type PaymentInput, type PaymentMethod,
} from '@/hooks/queries/cases';
import { ErrorSummary, SelectField, TextareaField, errorsFrom } from './formKit';
import { PaymentDeadlineChip } from './CaseHeaderFacts';

export const METHOD_OPTIONS: { value: PaymentMethod; label: string }[] = [
  { value: 'transferencia', label: 'Transferencia' },
  { value: 'efectivo', label: 'Efectivo' },
  { value: 'tarjeta', label: 'Tarjeta' },
  { value: 'otro', label: 'Otro' },
];

const PAYMENT_LABELS: Record<string, string> = {
  paid_on: 'Fecha de pago', amount: 'Monto', method: 'Forma de pago', reference: 'Referencia', note: 'Nota',
};

/** «Sin pago registrado» / «1 pago registrado» / «2 pagos registrados». */
export function paymentsText(d: CaseDetail): string {
  const n = d.inscrito.payments.length;
  return n ? `${n} ${n === 1 ? 'pago registrado' : 'pagos registrados'}` : 'Sin pago registrado';
}

/**
 * «Pago de inscripción» (step 4, beside the ficha and the documents): the
 * payment(s) the school received, record only, with «Registrar pago» and
 * «Anular» (audited, the row stays in the history).
 */
export function PaymentBlock({ detail }: { detail: CaseDetail }) {
  const enrolled = detail.stage === 'inscrito';
  const closed = detail.stage === 'cerrado';
  const [adding, setAdding] = useState(false);
  const paymentGuard = useDirtyCloseGuard(() => setAdding(false));
  const [voiding, setVoiding] = useState<CasePayment | null>(null);
  return (
    <>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 font-semibold text-ink"><Receipt size={17} aria-hidden="true" /> Pago de inscripción</h3>
          {!closed && (
            <Button type="button" size="sm" variant="secondary" onClick={() => setAdding(true)}>
              <Plus size={15} aria-hidden="true" /> Registrar pago
            </Button>
          )}
        </div>
        <p className="text-xs text-muted">Solo registro: la plataforma no cobra la inscripción.</p>
        {detail.payment_deadline && <PaymentDeadlineChip deadline={detail.payment_deadline} />}
        {detail.inscrito.payments.length === 0 ? (
          <p className="rounded-md border border-dashed border-line px-3 py-4 text-sm text-subtle">Sin pagos registrados.</p>
        ) : (
          <ul className="space-y-2" aria-label="Pagos de inscripción">
            {detail.inscrito.payments.map((p) => (
              <li key={p.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md bg-white px-3.5 py-3 shadow-card">
                <div className="min-w-0">
                  <p className="font-semibold text-ink">{p.summary}</p>
                  <p className="text-xs text-muted">{p.recorded_by ? `Registró ${p.recorded_by}` : ''}{p.note ? `${p.recorded_by ? ' · ' : ''}${p.note}` : ''}</p>
                </div>
                {!closed && !enrolled && (
                  <button type="button" onClick={() => setVoiding(p)} aria-label={`Anular el pago: ${p.summary}`}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-coral-700 hover:bg-coral-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40">
                    <Trash2 size={16} aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Modal open={adding} onClose={paymentGuard.requestClose} title="Registrar pago de inscripción" maxWidth={520}>
        {adding && <PaymentForm detail={detail} onDone={() => setAdding(false)} onCancel={paymentGuard.requestClose} onDirty={paymentGuard.reportDirty} />}
      </Modal>
      {paymentGuard.dialog}
      <Modal open={!!voiding} onClose={() => setVoiding(null)} title="Anular pago" maxWidth={460}>
        {voiding && <VoidPayment detail={detail} payment={voiding} onDone={() => setVoiding(null)} />}
      </Modal>
    </>
  );
}

export function PaymentForm({ detail, onDone, onCancel, onDirty }: {
  detail: CaseDetail; onDone: () => void;
  /** «Cancelar» (default: `onDone`); a guarded dialog asks first when edited. */
  onCancel?: () => void; onDirty?: (dirty: boolean) => void;
}) {
  const [start] = useState<PaymentInput>(() => ({ paid_on: todayLocal(), amount: '', method: 'transferencia', reference: '', note: '' }));
  const [form, setForm] = useState<PaymentInput>(start);
  useReportDirty(valuesDiffer(form, start), onDirty);
  const [errors, setErrors] = useState<FieldErrorMap>({});
  const add = useCaseSideWrite(detail.id, (input: PaymentInput) => casesApi.addPayment(detail.id, input));
  // A payment row per request: a double click must not record it twice.
  const once = useSingleFlight();
  const set = <K extends keyof PaymentInput>(k: K, v: PaymentInput[K]) => { setForm((f) => ({ ...f, [k]: v })); setErrors({}); };

  const submit = () => {
    const e: FieldErrorMap = {};
    if (!form.paid_on) e.paid_on = 'Indique la fecha del pago.';
    else if (form.paid_on > todayLocal()) e.paid_on = 'La fecha de pago no puede ser futura.';
    const n = Number(form.amount);
    if (!form.amount.trim() || !Number.isFinite(n) || n <= 0) e.amount = 'El monto debe ser mayor que cero.';
    if (Object.keys(e).length) { setErrors(e); return; }
    once(() => add.mutateAsync({ ...form, amount: form.amount.trim(), reference: form.reference.trim(), note: form.note.trim() }, {
      onSuccess: (r) => { toast.success(`Pago registrado: ${r.data.summary}.`); onDone(); },
      onError: (err) => setErrors(errorsFrom(err)),
    }));
  };

  return (
    <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Input id="pay-date" label="Fecha de pago" type="date" max={todayLocal()} value={form.paid_on}
          onChange={(e) => set('paid_on', e.target.value)} error={errors.paid_on} />
        <Input id="pay-amount" label="Monto (MXN)" type="number" inputMode="decimal" min={0} step="0.01" value={form.amount}
          onChange={(e) => set('amount', e.target.value)} error={errors.amount} />
        <SelectField id="pay-method" label="Forma de pago" value={form.method} options={METHOD_OPTIONS}
          onChange={(e) => set('method', e.target.value as PaymentMethod)} error={errors.method} />
        <Input id="pay-ref" label="Referencia (opcional)" value={form.reference} maxLength={100} autoComplete="off"
          onChange={(e) => set('reference', e.target.value)} error={errors.reference} />
      </div>
      <TextareaField id="pay-note" label="Nota (opcional)" value={form.note} maxLength={300}
        onChange={(e) => set('note', e.target.value)} error={errors.note} />
      <ErrorSummary errors={errors} labels={PAYMENT_LABELS} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel ?? onDone}>Cancelar</Button>
        <Button type="submit" loading={add.isPending}>Registrar pago</Button>
      </div>
    </form>
  );
}

function VoidPayment({ detail, payment, onDone }: { detail: CaseDetail; payment: CasePayment; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<FieldErrorMap>({});
  const remove = useCaseSideWrite(detail.id, (why: string) => casesApi.voidPayment(detail.id, payment.id, why));
  return (
    <form noValidate className="space-y-4" onSubmit={(e) => {
      e.preventDefault();
      if (!reason.trim()) { setErrors({ reason: 'Indique por qué se anula el registro.' }); return; }
      remove.mutate(reason.trim(), {
        onSuccess: () => { toast.success('Pago anulado.'); onDone(); },
        onError: (err) => setErrors(errorsFrom(err, 'No se pudo anular el pago.')),
      });
    }}>
      <p className="text-sm text-muted">Se anula <strong className="text-ink">{payment.summary}</strong>. El registro queda en el historial.</p>
      <TextareaField label="Motivo (obligatorio)" id="pay-void-reason" value={reason} maxLength={300}
        onChange={(e) => { setReason(e.target.value); setErrors({}); }} error={errors.reason} placeholder="Se registró dos veces." />
      <ErrorSummary errors={errors} labels={{ reason: 'Motivo' }} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onDone}>Cancelar</Button>
        <Button type="submit" variant="danger" loading={remove.isPending}>Anular pago</Button>
      </div>
    </form>
  );
}

export default PaymentBlock;
