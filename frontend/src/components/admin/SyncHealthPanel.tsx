import { useId, useState, type ReactNode } from 'react';
import { formatMXN } from '@/lib/format';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateEntity } from '@/hooks/queries/keys';
import { STUDENTS_ENTITY, STUDENTS_RELATED } from '@/hooks/queries/studentKeys';
import { format, formatDistanceToNow } from 'date-fns';
import { es } from 'date-fns/locale';
import {
  AlertTriangle, CheckCircle2, ChevronDown, CloudUpload, History, Info, Link2Off, ListChecks, PlugZap, RefreshCw, Scale,
  Timer, Users, Zap, DatabaseBackup,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { cafeteriaApi, type RosterSyncReport, type SyncHealth } from '@/services/api';
import { apiErrorMessage } from '@/lib/apiErrors';
import { plural, pluralWord } from '@/lib/plural';

type Tone = 'ok' | 'warn' | 'bad';

const TONE: Record<Tone, string> = {
  ok: 'border-green/30 bg-green/5 text-green-dark',
  warn: 'border-amber/30 bg-amber/5 text-amber',
  bad: 'border-coral/30 bg-coral/5 text-coral-dark',
};

/** How long the poll may go without RUNNING before it means "the cron stopped".
 *  Measured on last_poll_at, not the receipt cursor: the cursor legitimately
 *  stands still over a weekend or a holiday and would show red for no reason. */
const STALE_HOURS = 1;
/** A school day without a single Loyverse delivery means the hook is dead. */
const WEBHOOK_STALE_HOURS = 30;
/** Nightly at 02:30; anything older than a day and a bit is a missed night. */
const BACKUP_STALE_HOURS = 30;
/** The encrypted off-site copy is made right after the nightly dump: same window. */
const OFFSITE_STALE_HOURS = 30;
/** The restore drill runs the first Sunday of each month; same as `check_backup_fresh`. */
const DRILL_STALE_DAYS = 40;

/** restore-db.sh reports "users 391,students 387,ledger 12,pages 8": say it in Spanish. */
const DRILL_COUNT_WORDS: Record<string, string> = {
  users: 'usuarios', students: 'alumnos', ledger: 'movimientos', pages: 'páginas',
};
function drillCounts(detail: string): string {
  const parts = detail.split(',').map((p) => p.trim().match(/^(\w+)\s+(\d+)$/));
  if (!detail.trim() || parts.some((m) => !m || !DRILL_COUNT_WORDS[m[1]])) return detail.trim();
  return parts.map((m) => `${Number(m![2]).toLocaleString('es-MX')} ${DRILL_COUNT_WORDS[m![1]]}`).join(', ');
}
/** The roster sync runs daily at 06:07; a day plus slack is a missed morning.
 *  Same threshold as `check_sync_fresh --max-roster-age-hours`. */
const ROSTER_STALE_HOURS = 30;

function ago(iso: string | null): string {
  if (!iso) return 'nunca';
  return formatDistanceToNow(new Date(iso), { addSuffix: true, locale: es });
}

function hoursSince(iso: string | null): number | null {
  if (!iso) return null;
  return (Date.now() - new Date(iso).getTime()) / 36e5;
}

/** The on-demand roster sync, in the office's words (C1: no «roster»). */
export const SYNC_PEOPLE_LABEL = 'Actualizar alumnos desde Loyverse';

export interface Check {
  key: string;
  icon: typeof PlugZap;
  tone: Tone;
  /** Plain Spanish for the office: what is happening. */
  label: string;
  /** Plain Spanish for the office: what it means and what to do. */
  detail: string;
  /** For a superuser only («Detalles técnicos»): job names, paths, settings, raw errors. */
  tech?: string;
}

/**
 * Turn the raw health payload into the questions the office actually asks, in
 * the order that makes them diagnostic: a dead connection makes every later
 * signal meaningless, an unlinked roster explains "unmatched", a stopped
 * check means nothing is read, and a running check with no purchases is the
 * signature of receipts arriving that nobody recognises as wallet spend.
 *
 * C1 (live check 2026-12-02): every `label` and `detail` is for school staff
 * (no «roster», «webhook», «token», file paths or settings); what support
 * needs goes in `tech`, shown to superusers behind «Detalles técnicos».
 */
export function buildChecks(h: SyncHealth): Check[] {
  // Older builds have no last_poll_at yet; fall back to the cursor so the light
  // never reads "never" against a server that simply has not deployed it.
  const pollAt = h.last_poll_at ?? h.last_purchases_cursor;
  const cursorHours = hoursSince(pollAt);
  const pollStale = cursorHours === null || cursorHours > STALE_HOURS;
  const rosterHours = hoursSince(h.last_roster_sync_at ?? null);
  const rosterStale = rosterHours === null || rosterHours > ROSTER_STALE_HOURS;
  const unlinked = h.active_students - h.linked_students;
  const hookHours = hoursSince(h.last_webhook_at);
  const hookStale = hookHours === null || hookHours > WEBHOOK_STALE_HOURS;
  const backupHours = hoursSince(h.backup?.ok ? h.backup.at : null);
  const backupStale = backupHours === null || backupHours > BACKUP_STALE_HOURS;
  // Older servers do not send the flag: an off-site stamp then means it is configured.
  const offsiteConfigured = h.backup_offsite_configured ?? !!h.backup?.offsite;
  const offsiteAt = h.backup?.offsite_at ?? null;
  const offsiteHours = hoursSince(offsiteAt);
  // The server writes the reason mid-sentence ("no se pudo subir..."); here it opens one.
  const rawOffsiteError = h.backup?.offsite_error?.trim() ?? '';
  const offsiteError = rawOffsiteError.charAt(0).toUpperCase() + rawOffsiteError.slice(1);
  const offsiteStale = offsiteHours === null || offsiteHours > OFFSITE_STALE_HOURS;
  const drill = h.restore_drill ?? null;
  const drillHours = hoursSince(drill?.at ?? null);
  const drillStale = drillHours === null || drillHours > DRILL_STALE_DAYS * 24;
  const audit = h.wallet_audit;
  const drifting = audit?.drifting ?? 0;
  const driftTotal = Math.abs(parseFloat(audit?.drift_total ?? '0'));
  const stale = h.stale_links ?? 0;
  const newKids = audit?.unlinked_students ?? 0;
  const parked = h.unmatched_receipts ?? 0;
  // Stale links and unlinked pupils need a person; parked receipts on their
  // own are usually staff or test cards and only get mentioned.
  const rosterIssues: string[] = [];
  if (stale > 0) rosterIssues.push(`${plural(stale, 'alumno', 'alumnos')} sin cliente en Loyverse`);
  if (newKids > 0) rosterIssues.push(`${plural(newKids, 'alumno nuevo', 'alumnos nuevos')} en Loyverse sin vincular`);
  const rosterLabel = rosterIssues.length > 0 && parked > 0
    ? [...rosterIssues, `${plural(parked, 'recibo', 'recibos')} sin alumno`] : rosterIssues;

  const checks: Check[] = [
    {
      key: 'api',
      icon: PlugZap,
      tone: h.loyverse_ok ? 'ok' : 'bad',
      label: h.loyverse_ok ? 'Loyverse responde' : 'La app no se comunica con Loyverse',
      // The server already words the reason for the office (`loyverse_error_es`).
      detail: h.loyverse_ok
        ? 'La app se comunica con Loyverse sin problema.'
        : `${h.loyverse_error || 'Sin detalle. Avise a soporte técnico.'} Mientras tanto no se actualizan compras ni saldos.`,
    },
    {
      key: 'poll',
      icon: Timer,
      tone: pollStale ? 'bad' : 'ok',
      label: pollStale ? 'La lectura de compras está detenida' : 'Compras al día',
      detail: pollStale
        ? `Última lectura: ${ago(pollAt)}. Debe correr cada 5 minutos; mientras tanto los saldos solo se `
          + 'mueven al presionar «Sincronizar todos». Avise a soporte técnico.'
        : `La app leyó Loyverse ${ago(pollAt)}; última compra leída ${ago(h.last_purchases_cursor)}.`,
      tech: `Sondeo de recibos (cada 5 min): última corrida ${pollAt ?? 'nunca'}; cursor ${h.last_purchases_cursor ?? 'vacío'}.`,
    },
    {
      key: 'roster_sync',
      icon: ListChecks,
      // The daily job that carries the office's Loyverse edits (grade code,
      // name, ci code) into the app. It never ran before 2026-09-24 and
      // nothing said so; this light is the alarm.
      tone: rosterStale ? 'bad' : 'ok',
      label: rosterStale
        ? (h.last_roster_sync_at
          ? `Los datos de los alumnos no se actualizan desde el ${format(new Date(h.last_roster_sync_at), "d 'de' MMMM, HH:mm", { locale: es })}`
          : 'Los datos de los alumnos nunca se han actualizado desde Loyverse')
        : `Datos de los alumnos al día (${ago(h.last_roster_sync_at ?? null)})`,
      detail: rosterStale
        // Plain Spanish for the office (QA 2026-11-24: it said «revise `crontab -l`»).
        ? 'Debe correr cada madrugada a las 06:07. Los cambios que la oficina hace en Loyverse (grado, '
          + `nombre, código) no llegan a la app hasta entonces: use «${SYNC_PEOPLE_LABEL}» y, si mañana `
          + 'sigue en rojo, avise a soporte técnico.'
        : 'Grado, nombre y código Loyverse de cada alumno se copian de Loyverse cada madrugada a las 06:07, '
          + 'o en el momento con el botón de abajo.',
      tech: `sync_roster (cron 06:07): última corrida escrita ${h.last_roster_sync_at ?? 'nunca'}.`,
    },
    {
      key: 'webhook',
      icon: Zap,
      // A dead hook is a warning, not a failure: the 5-minute poll still runs.
      tone: hookStale ? 'warn' : 'ok',
      label: hookStale ? 'Sin avisos al instante de Loyverse' : 'Avisos al instante activos',
      detail: hookStale
        ? `Último aviso de Loyverse: ${ago(h.last_webhook_at)}. Las ventas siguen llegando cada 5 minutos; `
          + 'si mañana sigue así, avise a soporte técnico.'
        : `Loyverse avisó ${ago(h.last_webhook_at)}: compras y recargas llegan en segundos.`,
      tech: `Webhook de Loyverse: última entrega ${h.last_webhook_at ?? 'nunca'} (${h.last_webhook_type || 'sin tipo'}); `
        + 'debe apuntar a interlaken.edu.mx con la URL secreta.',
    },
    {
      key: 'linked',
      icon: Link2Off,
      tone: unlinked === 0 ? 'ok' : unlinked > h.active_students / 2 ? 'bad' : 'warn',
      label: unlinked === 0
        ? 'Todos los alumnos vinculados'
        : `${plural(unlinked, 'alumno', 'alumnos')} sin vincular a Loyverse`,
      detail: unlinked === 0
        ? `${h.linked_students} de ${h.active_students} alumnos activos.`
        : 'Sus compras llegan como “sin alumno vinculado”. Use Vincular Loyverse en Alumnos.',
    },
    {
      key: 'ledger',
      icon: AlertTriangle,
      tone: h.purchases_last_7d > 0 ? 'ok' : pollStale ? 'warn' : 'bad',
      label: h.purchases_last_7d > 0
        ? `${plural(h.purchases_last_7d, 'compra registrada', 'compras registradas')} en 7 días`
        : 'Sin compras registradas en 7 días',
      detail: h.purchases_last_7d > 0
        ? `Último movimiento ${ago(h.last_transaction_at)}.`
        : pollStale
          ? 'Es de esperar mientras la lectura de compras esté detenida.'
          : 'La app lee Loyverse pero no registra ninguna compra: puede que el POS cobre el saldo de una '
            + 'forma que la app no reconoce. Avise a soporte técnico.',
    },
    {
      key: 'drift',
      icon: Scale,
      // No audit yet is a warning (the cron has not compared the roster); drift
      // is a warning too: the nightly re-read usually explains it, and a person
      // only needs to act if it survives the night.
      tone: !audit ? 'warn' : drifting === 0 ? 'ok' : 'warn',
      label: !audit
        ? 'Saldos sin comparar con Loyverse'
        : drifting === 0
          ? 'Saldos conciliados con Loyverse'
          : `${plural(drifting, 'alumno', 'alumnos')} con saldo por encima de Loyverse`,
      detail: !audit
        ? 'La app aún no ha comparado los saldos de todos los alumnos con Loyverse.'
        : drifting === 0
          ? `${plural(audit.compared, 'alumno comparado', 'alumnos comparados')} ${ago(audit.at)}`
            + (audit.deferred > 0 ? `; ${audit.deferred} en espera por movimientos recientes.` : '.')
          : `Diferencia total ${formatMXN(driftTotal)} (${ago(audit.at)}). Si sigue después de la `
            + 'revisión nocturna, revise la pestaña Reconciliación.',
    },
  ];

  // The Loyverse side of the roster. Before the first full comparison there
  // is nothing to say (the drift light already says it has not compared), and
  // «alineado» would contradict «N alumnos sin vincular» above (C1).
  if (audit || rosterIssues.length > 0) {
    checks.push({
      key: 'roster',
      icon: Users,
      tone: rosterIssues.length === 0 ? 'ok' : 'warn',
      label: rosterIssues.length === 0 ? 'Clientes de Loyverse en orden' : rosterLabel.join(', '),
      detail: rosterIssues.length === 0
        ? 'Ningún alumno apunta a un cliente que ya no existe y ningún cliente nuevo de Loyverse espera vínculo.'
          + (audit?.profiles_total
            ? ` ${plural(audit.profiles_total, 'tarjeta sincronizada', 'tarjetas sincronizadas')}, ${audit.profiles_staff ?? 0} de personal.`
            : '')
          + (parked > 0 ? ` ${plural(parked, 'recibo', 'recibos')} de tarjetas sin alumno.` : '')
        : 'Un alumno sin cliente en Loyverse ya no puede comprar en cafetería: en Alumnos, el aviso '
          + '«Revisarlos» los lista para eliminarlos o darlos de baja. Los alumnos nuevos se vinculan '
          + 'solos cada madrugada y sus recibos pendientes se aplican en ese momento.',
    });
  }

  checks.push(
    {
      key: 'backup',
      icon: DatabaseBackup,
      // The local nightly dump only; the off-site copy and the drill have their own lights.
      tone: backupStale ? 'bad' : 'ok',
      label: backupStale
        ? (h.backup && !h.backup.ok ? 'El respaldo de anoche falló' : 'Sin respaldo reciente')
        : `Respaldo nocturno ${ago(h.backup?.at ?? null)}`,
      detail: backupStale
        ? `Último respaldo correcto: ${ago(h.backup?.ok ? h.backup.at : null)}. Mientras tanto no existe una copia reciente de los datos. Avise a soporte técnico.`
        : `${Math.round((h.backup?.size ?? 0) / 1024)} KB, guardado en el servidor. Se hace cada noche a las 02:30.`,
      tech: h.backup ? `backup-db.sh: ${h.backup.path} → ${h.backup.target} (${h.backup.at}).` : 'backup-db.sh aún no ha reportado.',
    },
    {
      key: 'offsite',
      icon: CloudUpload,
      // Not configured is a decision still to make (amber); configured but old or
      // failed means the copy the school counts on is not there (red).
      tone: !offsiteConfigured ? 'warn' : offsiteError || offsiteStale ? 'bad' : 'ok',
      label: !offsiteConfigured
        ? 'Sin copia externa'
        : offsiteError
          ? 'La copia externa falló'
          : offsiteAt === null
            ? 'Aún no hay copia externa'
            : offsiteStale ? 'Sin copia externa reciente' : `Copia externa ${ago(offsiteAt)}`,
      detail: !offsiteConfigured
        ? 'El respaldo solo está guardado en el propio servidor: si el servidor se pierde, se pierde con él. '
          + 'Pida a soporte técnico que active la copia externa cifrada.'
        : offsiteError
          ? `${offsiteError}. Última copia correcta: ${ago(offsiteAt)}. Avise a soporte técnico.`
          : offsiteAt === null
            ? 'Está activada, pero todavía no se ha guardado ninguna. Se hace cada noche justo después del respaldo.'
            : offsiteStale
              ? `Última copia correcta: ${ago(offsiteAt)}. Debe hacerse cada noche justo después del respaldo.`
              : 'Cifrada con la llave del colegio antes de salir del servidor: solo se abre con la llave privada.',
      tech: !offsiteConfigured
        ? 'Configure un bucket privado: BACKUP_S3_* en deploy/.env (docs/DEPLOY_HOSTINGER_VPS.md).'
          + (rawOffsiteError ? ` Último intento: ${rawOffsiteError}.` : '')
        : offsiteError
          ? `Revise /var/log/interlaken/backup.log en el servidor. Destino: ${h.backup?.offsite ?? 'sin dato'}.`
          : h.backup?.offsite ? `Destino: ${h.backup.offsite}.` : undefined,
    },
    {
      key: 'drill',
      icon: History,
      // No drill yet is amber (the first one runs on its own); a failed or stopped drill is red.
      tone: !drill ? 'warn' : !drill.ok || drillStale ? 'bad' : 'ok',
      label: !drill
        ? 'Sin prueba de restauración registrada'
        : !drill.ok
          ? 'La prueba de restauración falló'
          : drillStale ? 'La prueba de restauración dejó de correr' : `Respaldo restaurable (prueba ${ago(drill.at)})`,
      detail: !drill
        ? 'Se hace sola el primer domingo de cada mes a las 04:00: abre el respaldo más reciente en una '
          + 'base aparte, cuenta los registros y la borra. Aún no ha reportado ninguna.'
        : !drill.ok
          ? `${ago(drill.at)}. Avise a soporte técnico.`
          : drillStale
            ? `Última prueba ${ago(drill.at)}. Debe hacerse el primer domingo de cada mes: avise a soporte técnico.`
            : `Se abrió el respaldo en una base aparte`
              + (drill.detail ? `: ${drillCounts(drill.detail)}.` : '.'),
      tech: drill
        ? `restore-db.sh: ${drill.dump || 'sin archivo'}${drill.detail ? ` (${drill.detail})` : ''}`
          + (!drill.ok ? '. Revise /var/log/interlaken/restore-drill.log en el servidor.' : '.')
        : undefined,
    },
  );
  return checks;
}

/** The one line the collapsed panel shows: ⚠ only when something actually fails (C1). */
export function healthSummary(checks: Check[]): { tone: Tone; text: string } {
  const bad = checks.filter((c) => c.tone === 'bad').length;
  const warn = checks.filter((c) => c.tone === 'warn').length;
  if (bad) {
    return { tone: 'bad', text: [plural(bad, 'falla', 'fallas'), warn ? plural(warn, 'aviso', 'avisos') : ''].filter(Boolean).join(', ') };
  }
  if (warn) return { tone: 'warn', text: `Funciona, con ${plural(warn, 'aviso', 'avisos')}` };
  return { tone: 'ok', text: 'Todo en orden' };
}

const SUMMARY_TONE: Record<Tone, string> = { ok: 'text-green-dark', warn: 'text-amber', bad: 'text-coral-dark' };

/**
 * "¿Está funcionando la sincronización?" as a panel.
 *
 * This was previously answerable only by SSH-ing to the server and reading the
 * cron log, so in practice nobody could answer it — the balances just drifted
 * and the cause stayed invisible.
 *
 * C1 (live check 2026-12-02): Saldos opens on the balances. The checks sit
 * behind one line («Estado de la sincronización · Todo en orden») that opens
 * them; `actions` (the tab's own refresh buttons) share that line.
 */
export function SyncHealthPanel({ actions, defaultOpen = false }: { actions?: ReactNode; defaultOpen?: boolean }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['cafeteria-sync-health'],
    queryFn: async () => (await cafeteriaApi.syncHealth()).data,
    staleTime: 60_000,
  });

  // The 06:07 job, on demand: for the morning the office edits Loyverse and
  // wants it in the app before tomorrow. Same server code as the cron.
  // It writes (link + import + replay), so it runs as a dry run first and the
  // admin applies it from the preview.
  const [preview, setPreview] = useState<RosterSyncReport | null>(null);
  const previewRoster = useMutation({
    mutationFn: () => cafeteriaApi.syncRoster(true),
    onSuccess: ({ data: r }) => setPreview(r),
    onError: (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo consultar Loyverse para la vista previa.')),
  });
  const syncRoster = useMutation({
    mutationFn: () => cafeteriaApi.syncRoster(false),
    onSuccess: ({ data: r }) => {
      setPreview(null);
      const s = r.summary;
      toast.success(
        `Alumnos actualizados desde Loyverse: ${plural(s.created, 'alta', 'altas')}, ${plural(s.updated, 'actualizado', 'actualizados')}, ${plural(s.renamed, 'nombre', 'nombres')}, `
        + `${plural(s.linked, 'vinculado', 'vinculados')}`
        + (s.possible_leavers ? `, ${s.possible_leavers} sin grado en Loyverse (posible baja)` : '')
        + '.',
        { duration: 8000 },
      );
      queryClient.invalidateQueries({ queryKey: ['cafeteria-sync-health'] });
      // Admin list data (Data Ops hooks layer): ['admin', <entity>, …].
      void invalidateEntity(queryClient, STUDENTS_ENTITY, [...STUDENTS_RELATED, 'cafeteria-customers']);
    },
    onError: (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo actualizar los alumnos desde Loyverse.')),
  });

  const failed = isError && !data;
  const checks = data ? buildChecks(data) : [];
  const summary = data ? healthSummary(checks) : null;
  const SummaryIcon = summary?.tone === 'bad' ? AlertTriangle : summary?.tone === 'warn' ? Info : CheckCircle2;
  const apiDown = checks.some((c) => c.key === 'api' && c.tone === 'bad');
  const technical = data?.show_technical ? checks.filter((c) => c.tech) : [];

  return (
    <section aria-label="Estado de la sincronización" className="mb-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {failed ? (
          <div className="flex min-h-[44px] flex-wrap items-center gap-2 text-sm font-semibold text-coral-dark">
            <AlertTriangle size={16} className="shrink-0" aria-hidden="true" />
            <span role="alert">No se pudo consultar el estado de la sincronización</span>
            <Button variant="ghost" size="sm" loading={isFetching} onClick={() => refetch()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Reintentar
            </Button>
          </div>
        ) : (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            disabled={isLoading || !data}
            onClick={() => setOpen((o) => !o)}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-sm px-1 text-left text-sm text-ink hover:text-purple focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:cursor-default"
          >
            {/* Short on a phone so the summary stays on the same line. */}
            <span className="font-semibold"><span className="sm:hidden">Sincronización</span><span className="hidden sm:inline">Estado de la sincronización</span></span>
            {summary ? (
              <span className={`inline-flex items-center gap-1 ${SUMMARY_TONE[summary.tone]}`}>
                <SummaryIcon size={15} className="shrink-0" aria-hidden="true" />
                {summary.text}
              </span>
            ) : <span className="text-muted">Consultando…</span>}
            {data && <ChevronDown size={16} className={`shrink-0 text-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />}
          </button>
        )}
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>

      {data && open && (
        <div id={bodyId} className="mt-2 space-y-2 rounded-md bg-cream-2 p-3">
          {apiDown && (
            <p className="text-[13px] text-ink">Mientras la app no se comunique con Loyverse, los demás avisos pueden no ser exactos.</p>
          )}
          <ul className="grid gap-2 sm:grid-cols-2">
            {checks.map((c) => {
              const Icon = c.tone === 'ok' ? CheckCircle2 : c.icon;
              return (
                <li key={c.key} className={`flex items-start gap-2.5 rounded-md border bg-white px-3 py-2.5 ${TONE[c.tone]}`}>
                  <Icon size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold">{c.label}</p>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-muted">{c.detail}</p>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="max-w-xl text-[12px] text-muted">
              Grado, nombre y código de cada alumno se copian de Loyverse cada madrugada. Para no esperar, actualícelos ahora: primero verá qué cambiaría.
            </p>
            <Button variant="secondary" size="sm" loading={previewRoster.isPending} onClick={() => previewRoster.mutate()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {SYNC_PEOPLE_LABEL}
            </Button>
          </div>
          {technical.length > 0 && (
            <details className="rounded-sm border border-line bg-white px-3 py-2 text-[12px] text-muted">
              <summary className="min-h-[32px] cursor-pointer font-semibold text-ink">Detalles técnicos</summary>
              <dl className="mt-1 space-y-1">
                {technical.map((c) => (
                  <div key={c.key}>
                    <dt className="sr-only">{c.label}</dt>
                    <dd className="break-words font-mono">{c.tech}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
        </div>
      )}

      <Modal open={!!preview} onClose={() => setPreview(null)} title={SYNC_PEOPLE_LABEL} maxWidth={560}>
        {preview && <RosterPreview report={preview} />}
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={() => setPreview(null)}>Cancelar</Button>
          <Button loading={syncRoster.isPending} onClick={() => syncRoster.mutate()}>Aplicar cambios</Button>
        </div>
      </Modal>
    </section>
  );
}

/** Dry-run summary shown before «Aplicar cambios». */
function RosterPreview({ report }: { report: RosterSyncReport }) {
  const s = report.summary;
  const changes = report.import?.changes ?? [];
  const nothing = !s.created && !s.updated && !s.renamed && !s.linked;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted">Vista previa: todavía no se ha escrito nada. Esto es lo que cambiaría al aplicar.</p>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Resumen de la vista previa">
        <li className="rounded-sm bg-cream-2 p-2 text-center"><span className="block text-lg font-bold text-ink">{s.created}</span><span className="text-xs text-subtle">{pluralWord(s.created, 'alta', 'altas')}</span></li>
        <li className="rounded-sm bg-cream-2 p-2 text-center"><span className="block text-lg font-bold text-ink">{s.updated}</span><span className="text-xs text-subtle">{pluralWord(s.updated, 'actualizado', 'actualizados')}</span></li>
        <li className="rounded-sm bg-cream-2 p-2 text-center"><span className="block text-lg font-bold text-ink">{s.renamed}</span><span className="text-xs text-subtle">{pluralWord(s.renamed, 'nombre', 'nombres')}</span></li>
        <li className="rounded-sm bg-cream-2 p-2 text-center"><span className="block text-lg font-bold text-ink">{s.linked}</span><span className="text-xs text-subtle">{pluralWord(s.linked, 'vínculo', 'vínculos')}</span></li>
      </ul>
      {s.possible_leavers > 0 && <p className="text-xs text-amber">{plural(s.possible_leavers, 'alumno', 'alumnos')} sin grado en Loyverse (posible baja): no se {s.possible_leavers === 1 ? 'da' : 'dan'} de baja automáticamente.</p>}
      {nothing && <p className="text-xs text-subtle">No hay cambios pendientes: los alumnos ya coinciden con Loyverse.</p>}
      {changes.length > 0 && (
        <ul className="max-h-48 divide-y divide-line/60 overflow-y-auto rounded-sm border border-line text-xs" aria-label="Cambios">
          {changes.slice(0, 50).map((c, i) => (
            <li key={`${c.matricula}-${c.field}-${i}`} className="flex flex-wrap justify-between gap-2 px-2 py-1.5">
              <span className="min-w-0 truncate"><strong>{c.matricula}</strong> {c.name} · {c.field}</span>
              <span className="text-subtle">{c.before || '(vacío)'} → {c.after || '(vacío)'}</span>
            </li>
          ))}
          {changes.length > 50 && <li className="px-2 py-1.5 text-subtle">… y {changes.length - 50} más.</li>}
        </ul>
      )}
    </div>
  );
}

export default SyncHealthPanel;
