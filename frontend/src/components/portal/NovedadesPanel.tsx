import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Bell, CalendarDays, Coffee, FileText, Megaphone, Receipt, Sparkles } from 'lucide-react';
import { SectionCard, SectionEmpty } from '@/components/ui/SectionCard';
import { portalApi, type NovedadItem } from '@/services/api';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { formatDateTime } from '@/lib/format';

const KEY = 'interlaken:novedades-seen';
/** Rows shown; the count in the title counts only these (QA 2026-11-24: «9» over 8 rows). */
const MAX_ROWS = 8;
const ICON: Record<string, typeof Bell> = { comunicado: Megaphone, evento: CalendarDays, cafeteria: Coffee, pago: Receipt, sitio: FileText };

export function readSeen(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}
export function writeSeen(iso: string) {
  try { localStorage.setItem(KEY, iso); } catch { /* private mode */ }
}

/** A school date is a whole day (the API's `all_day` + `day`): «Lunes 7 de
 *  diciembre», never «12:00 a.m.» (D11, live check 2026-12-02). */
type Item = NovedadItem & { all_day?: boolean; day?: string };

function whenOf(it: Item): string {
  if (it.all_day && it.day && /^\d{4}-\d{2}-\d{2}$/.test(it.day)) {
    const line = format(parseISO(it.day), "EEEE d 'de' MMMM", { locale: es });
    return line.charAt(0).toUpperCase() + line.slice(1);
  }
  return formatDateTime(it.at);
}

function NovedadRow({ it, Icon }: { it: Item; Icon: typeof Bell }) {
  return (
    <>
      <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-sm ${it.unread ? 'bg-purple/10 text-purple' : 'bg-cream text-subtle'}`}><Icon size={16} aria-hidden="true" /></span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-sm ${it.unread ? 'font-semibold text-ink' : 'text-ink'}`}>{it.title}</span>
        {it.text && <span className="block truncate text-xs text-muted">{it.text}</span>}
        <span className="block text-xs text-subtle">{whenOf(it)}</span>
      </span>
      {it.unread && <><span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-pink" aria-hidden="true" /><span className="sr-only">Nuevo</span></>}
    </>
  );
}

/** "What's new since your last visit" (BACKLOG P4-11). `since` = last time this panel was shown. */
export function NovedadesPanel({ className = '' }: { className?: string }) {
  const [since] = useState<string | null>(readSeen);
  const { data, isLoading } = useQuery({ queryKey: ['novedades', since], queryFn: async () => (await portalApi.novedades(since ?? undefined)).data, staleTime: 60_000 });
  useEffect(() => { if (data) writeSeen(new Date().toISOString()); }, [data]);
  const items: Item[] = (data?.items ?? []).slice(0, MAX_ROWS);
  // The server counts every item it sent; the panel has no «ver todas» page,
  // so the title counts the new rows it actually lists.
  const unread = items.filter((it) => it.unread).length;
  return (
    <SectionCard title={`Novedades${unread ? ` (${unread})` : ''}`} className={className}>
      {isLoading ? <div className="skeleton h-24" aria-hidden="true" /> : items.length === 0 ? (
        <SectionEmpty icon={Sparkles}>Nada nuevo desde su última visita</SectionEmpty>
      ) : (
        <ul className="divide-y divide-line px-3 py-1" aria-label="Novedades">
          {items.map((it, i) => {
            const Icon = ICON[it.type] ?? Bell;
            return (
              <li key={i}>
                {/* An item without a page to open (a school date) is a plain row, not a dead link. */}
                {it.link ? (
                  <Link to={it.link} className="flex min-h-[44px] items-start gap-3 rounded-sm px-2 py-2.5 hover:bg-cream focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple/40">
                    <NovedadRow it={it} Icon={Icon} />
                  </Link>
                ) : (
                  <div className="flex items-start gap-3 px-2 py-2.5">
                    <NovedadRow it={it} Icon={Icon} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

export default NovedadesPanel;
