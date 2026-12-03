import { useRef, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Clock } from 'lucide-react';
import { clsx } from 'clsx';
import { PageHeader } from '@/components/layout/PageHeader';
import { ErrorState } from '@/components/ui/ErrorState';
import { ScrollX } from '@/components/ui/ScrollX';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { ALL_STAGES, STAGE_META, isStale, waitingText, type StageKey } from '@/lib/caseStages';
import { casesApi, caseKeys, type CaseListParams, type CaseRow } from '@/hooks/queries/cases';
import { useReturnHighlight, type ReturnHighlight } from '@/hooks/useReturnHighlight';
import { displayName } from '@/lib/names';

/** Cards per column; the column header links to the full list when there are more. */
export const BOARD_LIMIT = 30;

/** Open stages show who waited longest first; Inscritos and Cerrados, the latest. */
export function columnParams(stage: StageKey): CaseListParams {
  const done = stage === 'inscrito' || stage === 'cerrado';
  return { stage, page_size: done ? 12 : BOARD_LIMIT, ordering: done ? '-stage_changed_at' : 'stage_changed_at' };
}

/**
 * /admin/admisiones/pipeline — the admission cases as a board (Fase 5): one
 * column per stage (Informes → Inscrito) plus Cerrados, with each column's
 * count, the child, grade, next step and days waiting. A card opens its
 * Expediente, where everything is done («Marcar como inscrito» included).
 */
export default function AdminPipeline() {
  const navigate = useNavigate();
  // One query for the eight columns. (Not useQueries: it would add QueriesObserver
  // to the shared @tanstack chunk that every public page downloads.)
  const { data, isError, isLoading, refetch } = useQuery({
    queryKey: caseKeys.list({ board: true }),
    queryFn: () => Promise.all(ALL_STAGES.map(async (stage) => (await casesApi.list(columnParams(stage))).data)),
  });
  const counts = data?.find((c) => c.counts)?.counts ?? {};
  // Back from an Expediente, the card that was opened is pointed at (as in the lists).
  const boardRef = useRef<HTMLDivElement>(null);
  const back = useReturnHighlight({
    listId: 'pipeline',
    keys: data?.flatMap((col) => (col?.results ?? []).map((c) => c.id)),
    settled: !isLoading,
    rootRef: boardRef,
  });

  return (
    <>
      <PageHeader
        title="Pipeline de admisiones"
        subtitle="Cada expediente en su etapa, del primer informe a la inscripción. Toque una tarjeta para abrir su expediente."
        secondary={(
          <Link to="/admin/admisiones" className="btn-secondary">
            Lista de expedientes
          </Link>
        )}
      />
      {isError ? <ErrorState onRetry={() => refetch()} /> : isLoading || !data ? <ListSkeleton /> : (
        // C15 (live check 2026-12-02): the stages in order, left to right, in one
        // row from 768 px (it was a 4 x 2 grid that read in two lines). A stage
        // with cases gets the room, an empty one stays narrow; the row scrolls
        // sideways (keyboard too) when it needs more than the screen. Phones
        // keep one stage under the other, still in order.
        <ScrollX label="Etapas: desplácese para ver todas" className="pb-2">
        <div
          ref={boardRef}
          className="grid grid-cols-1 gap-3 md:[grid-template-columns:var(--board-cols)]"
          style={{ '--board-cols': ALL_STAGES.map((stage, i) => ((counts[stage] ?? (data[i]?.results ?? []).length) > 0 ? 'minmax(184px, 1fr)' : 'minmax(136px, 0.6fr)')).join(' ') } as CSSProperties}
          role="list"
          aria-label="Etapas del proceso"
        >
          {ALL_STAGES.map((stage, i) => {
            const meta = STAGE_META[stage];
            const Icon = meta.icon;
            const cards = data[i]?.results ?? [];
            const total = counts[stage] ?? cards.length;
            return (
              <section key={stage} role="listitem" aria-labelledby={`col-${stage}`} className="flex min-w-0 flex-col rounded-md bg-cream-2 p-2">
                {/* The count sits beside the colour bar so the name gets the whole
                    column width: with eight columns (2xl) the long step names were
                    cut to «Visita g…», «Ficha de…» (live QA 2026-12-02). Short
                    names as in the list's tabs; the full one on hover. */}
                <div className="mb-2 flex items-center gap-2 px-1" aria-hidden="true">
                  <span className={clsx('h-1 flex-1 rounded-full', meta.dot)} />
                  <span className="rounded-full bg-white px-2 text-xs font-semibold tabular-nums text-muted">{total}</span>
                </div>
                <h2 id={`col-${stage}`} title={stage === 'cerrado' ? 'Cerrados' : meta.label} className="mb-2 flex items-start gap-1.5 px-1 text-sm font-bold leading-snug text-ink">
                  <Icon size={15} className={clsx('mt-0.5 flex-none', meta.text)} aria-hidden="true" />
                  <span className="min-w-0 hyphens-auto">
                    {stage === 'cerrado' ? 'Cerrados' : meta.short}
                    <span className="sr-only">, {total} {total === 1 ? 'expediente' : 'expedientes'}</span>
                  </span>
                </h2>
                <ul className="space-y-2">
                  {cards.length === 0 && <li className="rounded-sm border border-dashed border-line px-2 py-3 text-center text-xs text-subtle">Sin expedientes</li>}
                  {cards.map((c) => (
                    <BoardCard
                      key={c.id}
                      card={c}
                      flash={back.flashProps(c.id)}
                      onOpen={() => {
                        back.noteOpen(c.id);
                        navigate(`/admin/admisiones/${c.id}`);
                      }}
                    />
                  ))}
                </ul>
                {total > cards.length && (
                  <Link to={`/admin/admisiones?etapa=${stage}`} className="mt-2 inline-flex min-h-[44px] items-center justify-center gap-1 rounded-sm text-xs font-semibold text-purple hover:bg-white">
                    Ver los {total} <ArrowRight size={13} aria-hidden="true" />
                  </Link>
                )}
              </section>
            );
          })}
        </div>
        </ScrollX>
      )}
    </>
  );
}

function BoardCard({ card: c, onOpen, flash }: { card: CaseRow; onOpen: () => void; flash: ReturnType<ReturnHighlight['flashProps']> }) {
  const done = c.stage === 'inscrito' || c.stage === 'cerrado';
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Abrir el expediente de ${c.child_name}`}
        data-last-opened={flash?.['data-last-opened']}
        className={clsx(
          'block min-h-[44px] w-full rounded-sm border border-line bg-white p-3 text-left text-sm shadow-card transition hover:border-purple/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40',
          flash?.className,
        )}
      >
        <span className="block truncate font-semibold text-ink">{displayName(c.child_name)}</span>
        <span className="block truncate text-xs text-subtle">{c.grade_applying} · {displayName(c.parent_name)}</span>
        {c.stage === 'cerrado' && c.closed_outcome_label && <span className="mt-1.5 block text-xs text-coral-700">{c.closed_outcome_label}</span>}
        {c.next_action && <span className="mt-1.5 block text-xs font-medium text-ink">{c.next_action.label}</span>}
        {!done && (
          <span className={clsx('mt-1 inline-flex items-center gap-1 text-xs', isStale(c.days_waiting) ? 'font-semibold text-amber' : 'text-muted')}>
            <Clock size={12} aria-hidden="true" /> {waitingText(c.days_waiting)}
          </span>
        )}
      </button>
    </li>
  );
}
