import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronDown, XCircle } from 'lucide-react';
import { coreApi, type StatusLevel, type SystemStatus } from '@/services/api';
import { shortDateTime } from '@/lib/tableFormat';
import { plural } from '@/lib/plural';

/**
 * «Estado del sistema» on Inicio, for accounts with «Acceso total» (2026-12-17).
 *
 * One line says whether everything works; «Ver detalle» lists the database,
 * the backups, the scheduled jobs and the errors of the last 7 days, each in
 * plain words. Nothing here is personal data: the server sends the kind of
 * error and the page, never a message or a trace (apps/core/system_status.py).
 * It opens by itself when something needs attention.
 */
const LOOK: Record<StatusLevel, { icon: typeof CheckCircle2; box: string; text: string }> = {
  ok: { icon: CheckCircle2, box: 'bg-success-bg', text: 'text-success' },
  warning: { icon: AlertTriangle, box: 'bg-warning-bg', text: 'text-warning' },
  problem: { icon: XCircle, box: 'bg-danger-bg', text: 'text-danger' },
};

export function SystemStatusCard() {
  const { data, isLoading, isError } = useQuery<SystemStatus>({
    queryKey: ['system-status'],
    queryFn: async () => (await coreApi.getSystemStatus()).data,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  const [open, setOpen] = useState<boolean | null>(null);
  const panelId = useId();
  if (isError) return null; // the rest of Inicio does not depend on this card
  const expanded = open ?? (!!data && data.level !== 'ok');
  const look = LOOK[data?.level ?? 'ok'];
  const Icon = look.icon;
  const errors = data?.errors;
  const errorTotal = errors ? errors.server + errors.browser : 0;

  return (
    <section aria-labelledby="estado-sistema" className="card mb-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id="estado-sistema" className="font-head text-[15px] font-bold text-ink">Estado del sistema</h2>
        {data && <span className="text-xs text-subtle">Revisado {shortDateTime(data.checked_at)}</span>}
      </div>
      {isLoading || !data ? (
        <div className="skeleton h-[52px] rounded-md" aria-busy="true" aria-label="Revisando el estado del sistema" />
      ) : (
        <>
          <div className={`flex items-center gap-3 rounded-md px-4 py-3 ${look.box}`} role="status">
            <Icon size={20} className={`shrink-0 ${look.text}`} aria-hidden="true" />
            <p className="min-w-0 font-semibold text-ink">{data.title}</p>
          </div>
          <p className="mt-2 text-sm text-muted">
            {errorTotal === 0
              ? `Sin errores en los últimos ${errors!.days} días.`
              : `${plural(errorTotal, 'error', 'errores')} en los últimos ${errors!.days} días`
                + ` (${errors!.server} en el servidor, ${errors!.browser} en navegadores).`}
          </p>
          <button
            type="button"
            onClick={() => setOpen(!expanded)}
            aria-expanded={expanded}
            aria-controls={panelId}
            className="mt-1 inline-flex min-h-[44px] items-center gap-1.5 rounded-sm text-sm font-semibold text-purple hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
          >
            {expanded ? 'Ocultar detalle' : 'Ver detalle'}
            <ChevronDown size={16} aria-hidden="true" className={`transition-transform motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`} />
          </button>
          {expanded && (
            <div id={panelId} className="mt-2 grid gap-6 lg:grid-cols-2">
              <ul className="divide-y divide-line" aria-label="Revisiones">
                {data.items.map((item) => {
                  const l = LOOK[item.level];
                  const ItemIcon = l.icon;
                  return (
                    <li key={item.key} className="flex items-start gap-3 py-2.5">
                      <ItemIcon size={18} className={`mt-0.5 shrink-0 ${l.text}`} aria-label={item.level === 'ok' ? 'Bien' : item.level === 'warning' ? 'Revisar' : 'Problema'} />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-ink">{item.label}</p>
                        <p className="text-sm text-muted">
                          {item.text}
                          {item.at && <span className="text-subtle"> · {shortDateTime(item.at)}</span>}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div>
                <h3 className="text-sm font-semibold text-ink">Últimos errores</h3>
                {errors!.recent.length === 0 ? (
                  <p className="mt-1 text-sm text-muted">Ninguno en los últimos {errors!.days} días.</p>
                ) : (
                  <ul className="mt-1 divide-y divide-line">
                    {errors!.recent.map((e) => (
                      <li key={`${e.last_at}-${e.summary}-${e.where}`} className="py-2.5">
                        <p className="text-sm text-ink">
                          {e.summary}
                          {e.count > 1 && <span className="text-muted"> ({e.count} veces)</span>}
                        </p>
                        <p className="text-xs text-subtle">
                          {shortDateTime(e.last_at)} · {e.source === 'browser' ? 'Navegador' : 'Servidor'}
                          {e.where && <> · <span className="[overflow-wrap:anywhere]">{e.where}</span></>}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 text-xs text-subtle">
                  Cada error también llega por correo a soporte técnico, con el detalle para corregirlo.
                </p>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export default SystemStatusCard;
