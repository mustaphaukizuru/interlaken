import { useEffect, useRef, type ReactNode } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { AlertTriangle, CalendarRange } from 'lucide-react';
import { usePriceYearsAdmin } from '@/components/admin/pricing/PriceYearsPanel';
import { contentApi, portalApi } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';
import { announcedCycleStart, cycleLabel, showCycle } from '@/lib/siteMeta';
import { cyclesToday, PRICE_GROUPS, priceStatus } from '@/lib/priceYears';
import type { SiteSettings } from '@/types/content';

/** The months the school can choose (backend SiteSettings.ADMISSIONS_NEXT_FROM_CHOICES). */
export const NEXT_CYCLE_MONTHS = [
  { value: 9, label: '1 de septiembre' },
  { value: 10, label: '1 de octubre' },
  { value: 11, label: '1 de noviembre' },
  { value: 12, label: '1 de diciembre' },
  { value: 1, label: '1 de enero (como hasta ahora)' },
];

const monthLabel = (month: number) => NEXT_CYCLE_MONTHS.find((m) => m.value === month)?.label.replace(' (como hasta ahora)', '') ?? '';

/** «Desde el 1 de noviembre de 2026 el sitio anuncia el ciclo 2027–2028.» */
export function nextCycleSentence(month: number, now = new Date()): string {
  const shown = announcedCycleStart(now, month);
  const y = now.getFullYear();
  // The next switch: this year's date if it is still ahead, otherwise next year's.
  const switchYear = month === 1 ? y + 1 : now.getMonth() + 1 >= month ? y + 1 : y;
  return `Hoy el sitio anuncia el ciclo ${cycleLabel(shown)}. A partir del ${monthLabel(month)} de ${switchYear} anunciará el ${cycleLabel(month === 1 ? switchYear : switchYear + 1)}.`;
}

/** The month (already reached this year) that makes the announcement say `start`, the latest one; null if none does. */
export function alignMonth(start: number, now = new Date()): number | null {
  const months = NEXT_CYCLE_MONTHS.map((m) => m.value).filter((m) => m > 1 && announcedCycleStart(now, m) === start);
  return months.length ? Math.max(...months) : null;
}

/** «Inscripción y reinscripción, Colegiaturas y Estancia». */
const joinEs = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`);

/** A console link; a plain one where the card is drawn outside a router (tests of the whole Ajustes page). */
function ConsoleLink({ to, children }: { to: string; children: ReactNode }) {
  const cls = 'font-semibold text-purple underline underline-offset-2';
  return useInRouterContext() ? <Link to={to} className={cls}>{children}</Link> : <a href={to} className={cls}>{children}</a>;
}

function Part({ term, value, children }: { term: string; value: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-cream/40 px-3 py-2.5">
      <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">{term}</dt>
      <dd className="mt-0.5">
        <span className="font-head text-lg font-bold tabular-nums text-ink">{value}</span>
        <span className="mt-0.5 block text-xs text-muted">{children}</span>
      </dd>
    </div>
  );
}

/**
 * Ajustes → «Ciclo escolar» (LIVE-CHECK 2026-12-02, C8): the one place that
 * says which school cycle each part of the site shows today (the announcement,
 * Costos per section, the ficha, the pupils' cycle) and chooses from which
 * date the announcement ({{ciclo}}) moves to the next cycle. Costos follows
 * its published prices, so a newer price year than the announcement is
 * flagged: families would read two cycles. Costos y precios and Nuevo ciclo
 * escolar link here (#ciclo) instead of explaining it again.
 */
export function SchoolCycleCard({ value, loaded }: { value: number | undefined; loaded: boolean }) {
  const qc = useQueryClient();
  const month = value ?? 1;
  const prices = usePriceYearsAdmin(loaded);
  const roster = useQuery({
    queryKey: ['school-year-preview'],
    queryFn: async () => (await portalApi.schoolYearPreview()).data,
    staleTime: 60_000,
    enabled: loaded,
  });
  const ref = useRef<HTMLElement>(null);
  // /admin/ajustes#ciclo (the links from Costos y precios and Nuevo ciclo): bring the card into view once loaded.
  useEffect(() => {
    if (loaded && window.location.hash === '#ciclo') ref.current?.scrollIntoView?.({ block: 'start' });
  }, [loaded]);

  const save = useMutation({
    mutationFn: (next: number) => contentApi.adminUpdateSettings({ admissions_next_from_month: next }),
    onSuccess: (_res, next) => {
      qc.setQueryData<Partial<SiteSettings>>(['admin-site-settings'], (prev) => ({ ...prev, admissions_next_from_month: next }));
      void qc.invalidateQueries({ queryKey: ['admin-site-settings'] });
      void qc.invalidateQueries({ queryKey: ['site-settings'] });
      void qc.invalidateQueries({ queryKey: ['price-years'] });
      void qc.invalidateQueries({ queryKey: ['badges'] });
      toast.success(nextCycleSentence(next));
    },
    onError: (err) => toast.error(apiFieldErrors(err).detail || 'No se pudo guardar el ajuste.'),
  });

  const now = new Date();
  const today = cyclesToday(month, prices.years, now);
  const pricesReady = !prices.isLoading && !prices.isError && !!prices.data;
  const pending = PRICE_GROUPS.filter((g) => priceStatus(g.key, prices.years, today.costos).pending).map((g) => g.label);
  const align = alignMonth(today.costos, now);
  const applied = roster.data?.current_cycle;

  return (
    <section id="ciclo" ref={ref} aria-labelledby="ciclo-title" className="card scroll-mt-24">
      <h3 id="ciclo-title" className="font-semibold text-ink">Ciclo escolar</h3>
      <p className="mt-0.5 text-sm text-muted">Los años del sitio cambian solos. Esto muestra hoy cada parte:</p>

      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <Part term="Anuncio del sitio" value={cycleLabel(today.announced)}>
          Inicio, Admisiones, Agendar visita y los títulos de las páginas.
        </Part>
        <Part term="Costos" value={pricesReady ? cycleLabel(today.costos) : prices.isError ? '—' : '…'}>
          {pricesReady && pending.length > 0
            ? <>Precios pendientes en {joinEs(pending)}. </>
            : <>Sigue los precios publicados de cada sección. </>}
          <ConsoleLink to="/admin/costos">Año de los precios</ConsoleLink>
        </Part>
        <Part term="Ficha de inscripción" value={`${cycleLabel(today.ficha[0])} o ${cycleLabel(today.ficha[1])}`}>
          La familia elige el ciclo en curso o el siguiente; cambia sola el 1 de agosto.
        </Part>
        <Part term="Alumnos" value={roster.isLoading ? '…' : roster.isError ? '—' : applied ? showCycle(applied) : 'Sin aplicar'}>
          Grados y egresados avanzan una vez al año en{' '}
          <ConsoleLink to="/admin/nuevo-ciclo">Nuevo ciclo escolar</ConsoleLink>.
        </Part>
      </dl>

      {pricesReady && today.mismatch && (
        <p role="status" className="mt-4 flex items-start gap-2 rounded-md bg-warning-bg px-3 py-2.5 text-sm text-ink">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <span>
            El anuncio dice <strong>{cycleLabel(today.announced)}</strong> y Costos, <strong>{cycleLabel(today.costos)}</strong>: las familias leen dos ciclos distintos.{' '}
            {align
              ? <>Para que coincidan, anuncie el ciclo siguiente desde el <strong>{monthLabel(align)}</strong> (o un mes anterior).</>
              : <>Para que coincidan, revise el año de los precios en Costos y precios.</>}
          </span>
        </p>
      )}

      <div className="mt-4 border-t border-line pt-4 text-sm">
        <p className="text-muted">El mes elige desde cuándo el anuncio pasa al ciclo siguiente, para abrir las inscripciones antes de que empiece.</p>
        <div className="mt-3 max-w-xs">
          <label className="label" htmlFor="next-cycle-month">Anunciar el ciclo siguiente desde el</label>
          <select
            id="next-cycle-month"
            className="input-field"
            value={month}
            disabled={!loaded || save.isPending}
            onChange={(e) => save.mutate(Number(e.target.value))}
          >
            {NEXT_CYCLE_MONTHS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
          <p className="mt-1 text-xs text-subtle">Se guarda en cuanto lo cambia.</p>
        </div>
        <p className="mt-3 inline-flex items-start gap-1.5 font-medium text-ink" aria-live="polite">
          <CalendarRange className="mt-0.5 h-4 w-4 flex-shrink-0 text-purple" aria-hidden="true" />
          {nextCycleSentence(month)}
        </p>
        <p className="mt-3 text-xs text-subtle">
          Si una página tiene el año escrito a mano, «Revisar» en Contenido lo señala y lo cambia por el ciclo automático.
        </p>
      </div>
    </section>
  );
}

export default SchoolCycleCard;
