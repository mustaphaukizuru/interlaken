import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateStudents } from '@/hooks/queries/studentKeys';
import { AlertTriangle, ArrowRight, CalendarRange, CheckCircle2, GraduationCap } from 'lucide-react';
import toast from 'react-hot-toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { ErrorState } from '@/components/ui/ErrorState';
import { portalApi, type SchoolYearPreview, type SchoolYearResult } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';
import { showCycle } from '@/lib/siteMeta';
import { LOW_BALANCE_THRESHOLD_MAX } from '@/lib/validators';

type Step = 'preview' | 'confirm' | 'done';
/** The preview also lists the cycles it may apply (backend accounts/school_year.py, 2026-12-02). */
type Preview = SchoolYearPreview & { cycle_options?: string[]; next_available_from?: string | null };
/** The reset follows each family's own alert ceiling (the server refuses more). */
const MAX_LABEL = `$${LOW_BALANCE_THRESHOLD_MAX.toLocaleString('es-MX')}`;
const money = (n: number) => `$${n.toLocaleString('es-MX', { maximumFractionDigits: 2 })}`;
/** «empieza en agosto de 2027». */
const startsIn = (cycle: string) => `empieza en agosto de ${cycle.slice(0, 4)}`;
/** «1 alumno» / «8 alumnos». */
const pupils = (n: number) => `${n} ${n === 1 ? 'alumno' : 'alumnos'}`;
/** A cycle that never breaks at its dash. */
const Cycle = ({ value }: { value: string }) => <span className="whitespace-nowrap">{showCycle(value)}</span>;
const longDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });

/**
 * /admin/nuevo-ciclo: promote grades, graduate 3° Secundaria, stamp the new
 * cycle (BACKLOG P4-5). LIVE-CHECK 2026-12-02 (C23): the cycle is picked from
 * the ones the server allows (the next one suggested), the card says this is
 * a once-a-year step, the confirmation lists what will happen, and the
 * cafetería threshold is an optional extra of its own.
 */
export default function AdminSchoolYear() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['school-year-preview'],
    queryFn: async () => (await portalApi.schoolYearPreview()).data as Preview,
  });
  const [step, setStep] = useState<Step>('preview');
  const [cycle, setCycle] = useState('');
  const [withThreshold, setWithThreshold] = useState(false);
  const [resetThreshold, setResetThreshold] = useState('');
  const [confirm, setConfirm] = useState('');
  // null = follow the server default (no promotion when Loyverse owns grades).
  const [promoteGrades, setPromoteGrades] = useState<boolean | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<SchoolYearResult | null>(null);

  const options = data?.cycle_options ?? (data?.suggested_cycle ? [data.suggested_cycle] : []);
  const chosen = (cycle && options.includes(cycle) ? cycle : '') || data?.suggested_cycle || options[0] || '';
  const threshold = withThreshold && resetThreshold !== '' ? Number(resetThreshold) : null;
  const promote = promoteGrades ?? !data?.grades_from_loyverse;
  const moving = (data?.moves ?? []).filter((m) => m.to !== 'Egresado' && m.to !== m.from).reduce((n, m) => n + m.count, 0);

  const run = useMutation({
    mutationFn: () => portalApi.schoolYearRun({
      confirm, new_cycle: chosen, reset_threshold: threshold,
      ...(promoteGrades === null ? {} : { promote_grades: promoteGrades }),
    }),
    onSuccess: ({ data: res }) => { setResult(res); setStep('done'); void invalidateStudents(qc); qc.invalidateQueries({ queryKey: ['school-year-preview'] }); toast.success('Nuevo ciclo aplicado.'); },
    onError: (e) => {
      const f = apiFieldErrors(e);
      setErrors(f);
      if (f.new_cycle || f.reset_threshold) setStep('preview');
      toast.error(f.confirm || f.new_cycle || f.reset_threshold || f.detail || 'No se pudo aplicar.');
    },
  });

  return (
    <>
      <PageHeader title="Nuevo ciclo escolar" subtitle="Una vez al año, al cerrar el ciclo: pasa a los alumnos de grado, egresa a 3° de Secundaria y fija el ciclo de los alumnos." />
      <p className="-mt-2 mb-5 text-sm text-muted">
        El ciclo que anuncia el sitio y el de Costos se ven y se eligen en{' '}
        <Link to="/admin/ajustes#ciclo" className="font-semibold text-purple underline underline-offset-2">Ajustes › Ciclo escolar</Link>.
      </p>
      {isError ? <Card><ErrorState onRetry={() => refetch()} /></Card> : isLoading || !data ? <Card><ListSkeleton /></Card> : step === 'done' && result ? (
        <Card>
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-green-600" aria-hidden="true" />
            <div>
              <h2 className="font-head text-lg font-bold text-ink">Ciclo {showCycle(result.school_year)} aplicado</h2>
              <ul className="mt-2 space-y-1 text-sm text-muted">
                <li>{result.promoted} alumnos promovidos de grado.</li>
                <li>{result.graduated} alumnos egresados (su acceso al portal queda desactivado; las familias conservan el suyo).</li>
                {result.thresholds_reset > 0 && <li>{result.thresholds_reset} avisos de saldo bajo reiniciados.</li>}
              </ul>
              <p className="mt-3 text-xs text-subtle">Los cambios quedaron en Auditoría. Los grupos (A/B) no cambian; ajústelos desde Alumnos si hace falta.</p>
            </div>
          </div>
        </Card>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <Card>
            <h2 className="mb-1 font-head text-base font-bold text-ink">Qué pasará</h2>
            <p className="mb-4 text-sm text-muted">
              {data.active_total} alumnos activos · {data.graduates} egresan · {data.skipped} en baja temporal/definitiva no cambian.
              {data.current_cycle ? ` Ciclo de los alumnos hoy: ${showCycle(data.current_cycle)}.` : ''}
            </p>
            {data.moves.length === 0 ? <p className="text-sm text-muted">No hay alumnos activos.</p> : (
              <ul className="divide-y divide-line" aria-label="Movimientos por grado">
                {data.moves.map((m) => (
                  <li key={m.from} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="inline-flex items-center gap-2 text-ink">{m.to === 'Egresado' ? <GraduationCap size={16} className="text-purple" aria-hidden="true" /> : <ArrowRight size={16} className="text-subtle" aria-hidden="true" />}{m.from} <span className="text-subtle">→</span> <strong>{m.to}</strong></span>
                    <span className="text-subtle">{m.count}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <div className="space-y-6">
            <section aria-labelledby="run-title" className="card border-2 border-amber/40">
              <div className="mb-4 flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
                <div>
                  <h2 id="run-title" className="font-head text-base font-bold text-ink">Acción de una vez al año</h2>
                  <p className="text-sm text-muted">Cambia a todos los alumnos activos a la vez y no se deshace con un clic.</p>
                </div>
              </div>
              {step === 'preview' ? (
                <div className="space-y-4">
                  {options.length === 0 ? (
                    <p className="rounded-md bg-cream px-3 py-2.5 text-sm text-ink" role="status">
                      El ciclo {showCycle(data.current_cycle)} ya está aplicado.
                      {data.next_available_from ? ` El siguiente se podrá aplicar desde el ${longDate(data.next_available_from)}.` : ''}
                    </p>
                  ) : (
                    <fieldset>
                      <legend className="label">Ciclo nuevo</legend>
                      <div className="space-y-2">
                        {options.map((c) => (
                          <label key={c} htmlFor={`new-cycle-${c}`} className={`grid min-h-[44px] cursor-pointer grid-cols-[auto_1fr] items-center gap-x-3 rounded-md border px-3 py-2 text-sm ${chosen === c ? 'border-purple bg-purple/5' : 'border-line'}`}>
                            <input id={`new-cycle-${c}`} type="radio" name="new-cycle" value={c} checked={chosen === c} onChange={() => setCycle(c)} className="row-span-2" />
                            <span className="whitespace-nowrap font-semibold tabular-nums text-ink">{showCycle(c)}</span>
                            <span className="text-xs text-muted">{startsIn(c)}{c === data.suggested_cycle ? ' · sugerido' : ''}</span>
                          </label>
                        ))}
                      </div>
                      {errors.new_cycle && <p className="mt-1 text-xs text-danger" role="alert">{errors.new_cycle}</p>}
                    </fieldset>
                  )}
                  {data.grades_from_loyverse && (
                    <div className="rounded-md border border-amber/30 bg-amber/5 px-3 py-2.5 text-sm text-ink">
                      <label htmlFor="promote-grades" className="flex items-center gap-2 font-semibold">
                        <input
                          id="promote-grades"
                          type="checkbox"
                          aria-describedby="promote-grades-help"
                          checked={promoteGrades ?? false}
                          onChange={(e) => setPromoteGrades(e.target.checked)}
                        />
                        Promover grados aquí también
                      </label>
                      <p id="promote-grades-help" className="mt-1 text-xs text-muted">
                        Desactivado: los grados ya vienen de Loyverse (Alumnos → Importar). Promoverlos aquí los subiría una segunda vez.
                        Este paso sí marca como egresados a 3° de Secundaria.
                      </p>
                    </div>
                  )}
                  <Button onClick={() => { setErrors({}); setStep('confirm'); }} disabled={data.active_total === 0 || !chosen}>
                    <CalendarRange size={16} aria-hidden="true" /> Revisar y confirmar
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-sm font-semibold text-ink">Al aplicar el ciclo <Cycle value={chosen} />:</p>
                  <ul className="list-disc space-y-1 pl-5 text-sm text-ink">
                    <li>{promote ? `${pupils(moving)} ${moving === 1 ? 'pasa' : 'pasan'} al grado siguiente.` : 'Los grados no se mueven: ya vienen de Loyverse.'}</li>
                    <li>
                      {data.graduates === 1 ? '1 alumno de 3° de Secundaria queda como egresado' : `${data.graduates} alumnos de 3° de Secundaria quedan como egresados`};
                      {' '}su acceso al portal se desactiva (las familias conservan el suyo).
                    </li>
                    {data.skipped > 0 && <li>{pupils(data.skipped)} en baja no {data.skipped === 1 ? 'cambia' : 'cambian'}.</li>}
                    {threshold !== null && <li>El aviso de saldo bajo de todos los alumnos queda en {money(threshold)}.</li>}
                    <li>El ciclo de los alumnos pasa de {data.current_cycle ? <Cycle value={data.current_cycle} /> : 'ninguno'} a <Cycle value={chosen} />.</li>
                  </ul>
                  <p className="text-xs text-muted">Queda registrado en Auditoría. No se deshace con un clic.</p>
                  <Input label="Escriba AVANZAR para confirmar" value={confirm} onChange={(e) => setConfirm(e.target.value.toUpperCase())} error={errors.confirm} />
                  <div className="flex flex-col-reverse gap-2 sm:flex-row">
                    <Button variant="ghost" onClick={() => setStep('preview')}>Atrás</Button>
                    <Button variant="danger" onClick={() => run.mutate()} loading={run.isPending} disabled={confirm !== 'AVANZAR'}>
                      Aplicar el ciclo {showCycle(chosen)}
                    </Button>
                  </div>
                </div>
              )}
            </section>

            {step === 'preview' && (
              <Card>
                <h2 className="font-head text-base font-bold text-ink">Cafetería (opcional)</h2>
                <label htmlFor="reset-threshold-on" className="mt-2 flex items-start gap-2 text-sm text-ink">
                  <input id="reset-threshold-on" type="checkbox" className="mt-1" checked={withThreshold} onChange={(e) => setWithThreshold(e.target.checked)} />
                  Reiniciar también el aviso de saldo bajo de todos los alumnos
                </label>
                <p className="mt-1 text-xs text-muted">Sin marcar, cada familia conserva el suyo. Se aplica junto con el nuevo ciclo.</p>
                {withThreshold && (
                  <div className="mt-3 max-w-[12rem]">
                    <Input label="Nuevo aviso de saldo bajo" type="number" inputMode="decimal" value={resetThreshold} onChange={(e) => setResetThreshold(e.target.value)} placeholder="20" hint={`Máximo ${MAX_LABEL}.`} error={errors.reset_threshold} />
                  </div>
                )}
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}
