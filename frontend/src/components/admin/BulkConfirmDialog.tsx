import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { apiErrorMessage } from '@/lib/apiErrors';
import type { BulkActionDef, BulkFailure, BulkRequest, BulkResult } from '@/services/api';
import { BULK_MAX_IDS } from '@/services/dataOps';
import type { RowKey } from '@/hooks/useRowSelection';

interface Props {
  open: boolean;
  onClose: () => void;
  action: BulkActionDef | null;
  /** Plural noun for the plan: "reservas", "alumnos", "pagos". */
  entityLabel: string;
  /** Grammatical gender of `entityLabel` for the participles (procesadas / procesados). */
  gender?: 'f' | 'm';
  ids: RowKey[];
  /** With `allMatching`, the server resolves the ids from `filters`. */
  allMatching?: boolean;
  filters?: BulkRequest['filters'];
  /** Extra payload sent with the dry run and the commit (e.g. `{ value: 'withdrawn' }`). */
  payload?: Record<string, unknown>;
  /** Runs the request; wire it to `useBulk(entity, api).mutateAsync`. */
  execute: (body: BulkRequest) => Promise<BulkResult>;
  /** Called after a committed run (also after a retry), with the last result. */
  onDone?: (result: BulkResult) => void;
  /** Extra lines under the dry-run plan (e.g. the MXN a bulk apply credits). */
  renderPlan?: (plan: BulkResult) => ReactNode;
  /** Alias of `payload` kept for the Contenido pages (e.g. `{tag}`); merged over `payload`. */
  extraPayload?: Record<string, unknown>;
  /** Names the one row a row action opened the dialog for, in place of "1 alumno". */
  subject?: string;
  /** A row's name in the per-row results ("Reserva de Ana López"), in place of "#12". */
  rowName?: (id: RowKey) => string | undefined;
  /**
   * Continue by itself the rows a commit could not reach before the server's
   * time budget (`not_reached_ids`), one request after another, with
   * «Procesando N de M…» (`action.progressVerb`) and «Detener». Rows that
   * failed for a real reason are never retried by themselves. Off by default.
   */
  autoContinue?: boolean;
}

type Phase = 'planning' | 'plan' | 'plan-error' | 'running' | 'done';

/** A row still pending when the person pressed «Detener» (or a continuation failed). */
const STOPPED = 'Sin procesar: se detuvo antes de llegar a esta fila. Pulse «Reintentar fallidas» para continuar.';

const addCounts = (a?: Record<string, number>, b?: Record<string, number>) => {
  if (!a && !b) return undefined;
  const out: Record<string, number> = { ...(a ?? {}) };
  for (const [k, n] of Object.entries(b ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
};

/** One summary across the requests of a run that continued by itself (`failed`: real failures only). */
function mergeResults(prev: BulkResult | null, next: BulkResult, failed: BulkFailure[], requested: number): BulkResult {
  if (!prev) return { ...next, requested, failed };
  return {
    ...prev,
    ok: prev.ok + next.ok,
    skipped: [...prev.skipped, ...next.skipped],
    failed: [...prev.failed, ...failed],
    outcomes: addCounts(prev.outcomes, next.outcomes),
  };
}

const singularIfOne = (noun: string, n: number) => (n === 1 ? noun.replace(/s$/, '') : noun);

/** «Se restaurarán» → «Se restaurará» for one row (QA 2026-11-24: «Se restaurarán 1 alumno»):
 *  the plural future of `planVerb` agrees with the count. */
const verbForCount = (verb: string, n: number) => (n === 1 ? verb.replace(/(\p{L}+r)án(?=\s|$)/gu, '$1á') : verb);

/** Per-row outcomes the summary names instead of "procesados" (stem + suffix, gendered by the dialog). */
const OUTCOME_WORDS: Record<string, [string, string]> = {
  erased: ['eliminad', ' por completo'],
  archived: ['archivad', ''],
  restored: ['restaurad', ''],
};

/** "1 alumno eliminado por completo, 2 archivados": the outcomes the server counted, in a fixed order. */
const doneParts = (r: BulkResult): [string, number, string, string][] =>
  Object.keys(OUTCOME_WORDS)
    .filter((k) => (r.outcomes?.[k] ?? 0) > 0)
    .map((k) => [k, r.outcomes![k], ...OUTCOME_WORDS[k]]);

/** Group skip reasons: "2 se omitirán porque ya están canceladas". */
function groupReasons(items: { reason: string }[]): { reason: string; n: number }[] {
  const map = new Map<string, number>();
  for (const s of items) map.set(s.reason, (map.get(s.reason) ?? 0) + 1);
  return Array.from(map, ([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n);
}

/**
 * Bulk confirmation in two steps (Data Ops round, C5): a `dry_run` first,
 * rendered as a plan ("Se confirmarán 14 reservas; 2 se omitirán porque ya
 * están canceladas"), then the commit, then per-row failures with
 * "Reintentar fallidas". Reverse transitions ask for a note; actions that
 * notify families expose the checkbox.
 */
export function BulkConfirmDialog({ open, onClose, action, entityLabel, gender = 'f', ids, allMatching = false, filters, payload, extraPayload, execute, onDone, renderPlan, subject, rowName, autoContinue = false }: Props) {
  // The title keeps the count the dialog opened with: `onDone` usually clears
  // the selection, which must not turn "Cambiar grupo: 2 alumnos" into "0 alumnos".
  const [opened, setOpened] = useState<{ n: number; all: boolean } | null>(null);
  if (open && opened === null) setOpened({ n: ids.length, all: allMatching });
  if (!open && opened !== null) setOpened(null);
  const count = opened?.n ?? ids.length;
  const all = opened?.all ?? allMatching;
  const title = action ? `${action.label}: ${subject ?? (all ? `tod${gender === 'm' ? 'os' : 'as'} l${gender === 'm' ? 'os' : 'as'} que coinciden` : `${count} ${singularIfOne(entityLabel, count)}`)}` : '';
  return (
    <Modal open={open && !!action} onClose={onClose} title={title} maxWidth={520}>
      {action && (
        // Modal unmounts its children when closed, so every opening is a fresh
        // body with its own dry run; the key only guards an action switch while open.
        <BulkConfirmBody
          key={action.key ?? action.name}
          action={action}
          entityLabel={entityLabel}
          gender={gender}
          ids={ids}
          allMatching={allMatching}
          filters={filters}
          payload={payload}
          execute={execute}
          onDone={onDone}
          renderPlan={renderPlan}
          onClose={onClose}
          extraPayload={extraPayload}
          rowName={rowName}
          autoContinue={autoContinue}
        />
      )}
    </Modal>
  );
}

function BulkConfirmBody({ action, entityLabel, gender = 'f', ids, allMatching, filters, payload: basePayload, extraPayload: aliasPayload, execute, onDone, renderPlan, onClose, rowName, autoContinue }: Omit<Props, 'open' | 'action'> & { action: BulkActionDef }) {
  // es-MX participles agree with the entity noun: "reservas procesadas", "pagos procesados".
  const p = (stem: string, n: number) => `${stem}${gender === 'm' ? 'o' : 'a'}${n === 1 ? '' : 's'}`;
  const [phase, setPhase] = useState<Phase>('planning');
  const [plan, setPlan] = useState<BulkResult | null>(null);
  const [result, setResult] = useState<BulkResult | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);
  const [typed, setTyped] = useState('');
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const typedRef = useRef<HTMLInputElement>(null);

  // Snapshot the selection at mount: `onDone` typically clears it while the
  // summary is still on screen, and a retry must target the ids that were
  // confirmed, not whatever the table holds now.
  const extraPayload = basePayload || aliasPayload ? { ...(basePayload ?? {}), ...(aliasPayload ?? {}) } : undefined;
  const [snapshot] = useState(() => ({ ids, allMatching, filters, extra: extraPayload }));
  const base = useMemo<Omit<BulkRequest, 'dry_run'>>(
    () => ({
      action: action.name,
      ids: snapshot.allMatching ? [] : snapshot.ids,
      all_matching: snapshot.allMatching,
      filters: snapshot.allMatching ? snapshot.filters : undefined,
      ...(snapshot.extra ? { payload: snapshot.extra } : {}),
    }),
    [action.name, snapshot],
  );

  const runDryRun = () => {
    setPhase('planning');
    setError('');
    execute({ ...base, dry_run: true })
      .then((r) => { setPlan(r); setPhase('plan'); })
      .catch((e) => { setError(apiErrorMessage(e, 'No se pudo preparar la acción.')); setPhase('plan-error'); });
  };
  // The dialog opens straight into the dry run; the body is keyed by the
  // selection, so a new selection is a fresh mount with its own plan.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    runDryRun();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rows the dry run says need the note (`noteWhen`): a bulk «Asistió» over
  // visits already marked «No asistió» is a correction, audited with a motive.
  const noteRows = action.noteWhen ? (plan?.outcomes?.[action.noteWhen.outcome] ?? 0) : 0;
  const needsNote = !!action.requiresNote || noteRows > 0;

  // Focus follows the phase: the field to fill first when there is one; for a
  // destructive action Cancelar, so a stray Enter never confirms it; else the confirm button.
  useEffect(() => {
    if (phase !== 'plan') return;
    const target = needsNote ? noteRef.current
      : typedRef.current ?? (action.danger ? cancelRef.current : confirmRef.current);
    target?.focus();
  }, [phase, needsNote, action.danger]);

  const payload = (): Record<string, unknown> => {
    const p: Record<string, unknown> = { ...(snapshot.extra ?? {}) };
    if (needsNote) p.note = note.trim();
    if (action.notifyOption) p.notify = notify;
    if (action.requireText) p.confirm = action.requireText;
    return p;
  };

  // autoContinue: «Procesando N de M…» across requests, «Detener» between them.
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [stopping, setStopping] = useState(false);
  const stopRef = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /**
   * Commit, then send again only the rows the server did not reach
   * (`not_reached_ids`, at most BULK_MAX_IDS per request) until none is left
   * or «Detener». A row that failed for a real reason stays failed: only
   * «Reintentar fallidas» sends it again. One summary at the end.
   */
  const commitContinuing = async (subset?: RowKey[]) => {
    setPhase('running');
    setError('');
    setStopping(false);
    stopRef.current = false;
    const body = payload();
    let total = subset ? subset.length : (plan?.requested ?? snapshot.ids.length);
    let queue: RowKey[] = subset ? [...subset] : [];
    let merged: BulkResult | null = null;
    let left: BulkFailure[] = [];
    setProgress({ done: 0, total });
    for (let first = !subset; first || queue.length > 0; first = false) {
      const sent = first ? null : queue.slice(0, BULK_MAX_IDS);
      const rest = first ? [] : queue.slice(BULK_MAX_IDS);
      let r: BulkResult;
      try {
        r = await execute(sent
          ? { action: action.name, ids: sent, all_matching: false, payload: body, dry_run: false }
          : { ...base, payload: body, dry_run: false });
      } catch (e) {
        if (!alive.current) return;
        const message = apiErrorMessage(e, 'No se pudo aplicar la acción.');
        if (!merged) {
          setProgress(null);
          setError(message);
          setPhase('plan');
          return;
        }
        left = queue.map((id) => ({ id, error: `Sin procesar: ${message}` }));
        break;
      }
      if (!alive.current) return;
      const pending = new Set((r.not_reached_ids ?? []).map(String));
      const real = r.failed.filter((f) => !pending.has(String(f.id)));
      left = [...r.failed.filter((f) => pending.has(String(f.id))), ...rest.map((id) => ({ id, error: STOPPED }))];
      // The first answer counts the rows for real (all_matching is resolved by the server).
      if (!merged) total = r.requested + rest.length;
      merged = mergeResults(merged, r, real, total);
      queue = left.map((f) => f.id);
      setProgress({ done: total - queue.length, total });
      if (stopRef.current) {
        left = left.map((f) => ({ id: f.id, error: STOPPED }));
        break;
      }
    }
    if (!merged) return;
    const final: BulkResult = {
      ...merged,
      failed: [...merged.failed, ...left],
      not_reached: left.length || undefined,
      not_reached_ids: left.length ? left.map((f) => f.id) : undefined,
    };
    setProgress(null);
    setResult(final);
    setPhase('done');
    onDone?.(final);
  };

  const stop = () => {
    stopRef.current = true;
    setStopping(true);
  };

  const commit = (subset?: RowKey[]) => {
    if (autoContinue) {
      void commitContinuing(subset);
      return;
    }
    setPhase('running');
    setError('');
    const body: BulkRequest = subset
      ? { action: action.name, ids: subset, all_matching: false, payload: payload(), dry_run: false }
      : { ...base, payload: payload(), dry_run: false };
    execute(body)
      .then((r) => { setResult(r); setPhase('done'); onDone?.(r); })
      .catch((e) => { setError(apiErrorMessage(e, 'No se pudo aplicar la acción.')); setPhase('plan'); });
  };

  const verb = action.planVerb ?? `Se aplicará «${action.label}» a`;
  const willRun = plan ? plan.requested - plan.skipped.length - plan.failed.length : 0;
  const noteMissing = needsNote && note.trim().length < 3;
  const doneNoteRows = action.noteWhen ? (result?.outcomes?.[action.noteWhen.outcome] ?? 0) : 0;
  const nameOf = (id: RowKey) => rowName?.(id) ?? `#${id}`;
  const typedMissing = !!action.requireText && typed.trim() !== action.requireText;
  const skipGroups = plan ? groupReasons(plan.skipped) : [];

  return (
    <div className="space-y-4">
      {phase === 'planning' && (
        <p role="status" className="text-sm text-muted">Preparando la acción…</p>
      )}

      {phase === 'plan-error' && (
        <div className="space-y-3">
          <p className="text-sm text-coral-700" role="alert">{error}</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>Cerrar</Button>
            <Button type="button" size="sm" onClick={runDryRun}><RefreshCw size={14} aria-hidden="true" /> Reintentar</Button>
          </div>
        </div>
      )}

      {(phase === 'plan' || phase === 'running') && plan && (
        <>
          <div className="flex gap-3">
            <span className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-sm ${action.danger ? 'bg-coral-50 text-coral-600' : 'bg-brand-50 text-purple'}`}>
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="space-y-1 text-sm text-muted">
              <p>
                {verbForCount(verb, willRun)} <strong className="text-ink">{willRun.toLocaleString('es-MX')}</strong> {singularIfOne(entityLabel, willRun)}
                {plan.skipped.length > 0 && (
                  <>; <strong className="text-ink">{plan.skipped.length}</strong> se omitirá{plan.skipped.length === 1 ? '' : 'n'}</>
                )}
                .
              </p>
              {skipGroups.length > 0 && (
                <ul className="list-disc pl-5 text-xs" aria-label="Motivos de omisión">
                  {skipGroups.map((g) => (
                    <li key={g.reason}>{g.n} porque {g.reason}</li>
                  ))}
                </ul>
              )}
              {plan.failed.length > 0 && (
                <p className="text-xs text-coral-700">{plan.failed.length} no se pueden procesar (ver detalle al terminar).</p>
              )}
              {renderPlan?.(plan)}
              {plan.warnings && plan.warnings.length > 0 && (
                <div className="rounded-sm border border-amber/40 bg-amber/10 p-2 text-xs text-ink" role="note">
                  <p className="font-semibold">Atención ({plan.warnings.length}):</p>
                  <ul className="mt-1 max-h-32 list-disc space-y-0.5 overflow-y-auto pl-5" aria-label="Avisos">
                    {plan.warnings.map((w) => <li key={String(w.id)}>{w.message}</li>)}
                  </ul>
                </div>
              )}
              {snapshot.allMatching && <p className="text-xs">Se aplicará a tod{gender === 'm' ? 'os los' : 'as las'} {entityLabel} que coinciden con los filtros actuales.</p>}
            </div>
          </div>

          {needsNote && (
            <div>
              {!action.requiresNote && action.noteWhen && (
                <p id="bulk-note-why" className="mb-2 rounded-sm border border-amber/40 bg-amber/10 px-3 py-2 text-xs text-ink" role="note">
                  {action.noteWhen.explain(noteRows)}
                </p>
              )}
              <label htmlFor="bulk-note" className="label">Motivo (obligatorio)</label>
              <textarea
                id="bulk-note"
                ref={noteRef}
                className="input-field min-h-[88px]"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Se guardará en la bitácora de auditoría."
                aria-describedby={!action.requiresNote && action.noteWhen ? 'bulk-note-why bulk-note-hint' : 'bulk-note-hint'}
              />
              <p id="bulk-note-hint" className="mt-1 text-xs text-muted">Mínimo 3 caracteres.</p>
            </div>
          )}

          {action.requireText && willRun > 0 && (
            <div>
              <label htmlFor="bulk-confirm-text" className="label">Escriba {action.requireText} para confirmar</label>
              <input
                id="bulk-confirm-text"
                ref={typedRef}
                className="input-field"
                autoComplete="off"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                aria-describedby="bulk-confirm-hint"
              />
              <p id="bulk-confirm-hint" className="mt-1 text-xs text-coral-700">Esto no se puede deshacer.</p>
            </div>
          )}

          {action.notifyOption && (
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm text-ink">
              <input type="checkbox" className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
              Notificar a las familias
            </label>
          )}

          {error && <p className="text-sm text-coral-700" role="alert">{error}</p>}

          {autoContinue && phase === 'running' && progress && (
            <div className="space-y-1.5">
              <p role="status" className="text-sm font-medium text-ink">
                {action.progressVerb ?? 'Procesando'} {progress.done.toLocaleString('es-MX')} de {progress.total.toLocaleString('es-MX')}…
                {stopping && <span className="block text-xs font-normal text-muted">Se detendrá al terminar el lote en curso.</span>}
              </p>
              <div
                role="progressbar"
                aria-label="Avance"
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.done}
                className="h-1.5 overflow-hidden rounded-full bg-cream-2"
              >
                <div
                  className="h-full rounded-full bg-purple transition-[width] duration-300"
                  style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            {autoContinue && phase === 'running' ? (
              <Button type="button" variant="secondary" size="sm" onClick={stop} disabled={stopping}>
                {stopping ? 'Deteniendo…' : 'Detener'}
              </Button>
            ) : (
              <Button ref={cancelRef} type="button" variant="secondary" size="sm" onClick={onClose} disabled={phase === 'running'}>Cancelar</Button>
            )}
            <Button
              ref={confirmRef}
              type="button"
              variant={action.danger ? 'danger' : 'primary'}
              size="sm"
              loading={phase === 'running'}
              disabled={willRun === 0 || noteMissing || typedMissing}
              onClick={() => commit()}
            >
              {action.label} ({willRun.toLocaleString('es-MX')})
            </Button>
          </div>
        </>
      )}

      {phase === 'done' && result && (
        <div className="space-y-3">
          <div className="flex gap-3">
            <span className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-sm ${result.failed.length ? 'bg-amber/10 text-amber-dark' : 'bg-green-50 text-green-700'}`}>
              {result.failed.length ? <AlertTriangle className="h-5 w-5" aria-hidden="true" /> : <CheckCircle2 className="h-5 w-5" aria-hidden="true" />}
            </span>
            <div className="text-sm text-muted" role="status">
              <p>
                {doneParts(result).length > 0 ? doneParts(result).map(([key, n, stem, suffix], i) => (
                  <span key={key}>
                    {i > 0 && ', '}
                    <strong className="text-ink">{n.toLocaleString('es-MX')}</strong>{i === 0 && ` ${singularIfOne(entityLabel, n)}`} {p(stem, n)}{suffix}
                  </span>
                )) : (
                  <><strong className="text-ink">{result.ok.toLocaleString('es-MX')}</strong> {singularIfOne(entityLabel, result.ok)} {p('procesad', result.ok)}</>
                )}
                {result.skipped.length > 0 && <>, {result.skipped.length} {p('omitid', result.skipped.length)}</>}
                {result.failed.length > 0 && <>, <strong className="text-coral-700">{result.failed.length} {p('fallid', result.failed.length)}</strong></>}.
              </p>
              {doneNoteRows > 0 && action.noteWhen?.done && <p className="mt-1">{action.noteWhen.done(doneNoteRows)}</p>}
            </div>
          </div>
          {result.failed.length > 0 && (
            <ul className="max-h-48 space-y-1 overflow-y-auto rounded-sm border border-line bg-cream-2 p-2 text-xs" aria-label="Filas fallidas">
              {result.failed.map((f) => (
                <li key={String(f.id)} className="flex gap-2">
                  <span className={rowName ? 'font-semibold text-ink' : 'font-mono text-subtle'}>{nameOf(f.id)}</span>
                  <span className="text-ink">{f.error}</span>
                </li>
              ))}
            </ul>
          )}
          {/* With row names the skipped rows are listed too: each row's result in one place. */}
          {rowName && result.skipped.length > 0 && (
            <ul className="max-h-32 space-y-1 overflow-y-auto rounded-sm border border-line p-2 text-xs" aria-label="Filas omitidas">
              {result.skipped.map((s) => (
                <li key={String(s.id)} className="flex gap-2">
                  <span className="font-semibold text-ink">{nameOf(s.id)}</span>
                  <span className="text-muted">{s.reason}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            {result.failed.length > 0 && (
              <Button type="button" variant="secondary" size="sm" onClick={() => commit(result.failed.map((f) => f.id))}>
                <RefreshCw size={14} aria-hidden="true" /> Reintentar fallidas ({result.failed.length})
              </Button>
            )}
            <Button type="button" size="sm" onClick={onClose}>Cerrar</Button>
          </div>
        </div>
      )}
    </div>
  );
}

export default BulkConfirmDialog;
