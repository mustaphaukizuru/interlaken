import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Coffee } from 'lucide-react';
import { cafeteriaApi } from '@/services/api';
import { fmtDay, fmtMXNCompact, getChartTheme } from '@/lib/chartTheme';
import { formatMXN } from '@/lib/format';
import { useReducedMotion } from '@/hooks/useMediaQuery';
import { useChartEntrance } from '@/hooks/useChartEntrance';
import { SectionEmpty } from '@/components/ui/SectionCard';
import { ErrorState } from '@/components/ui/ErrorState';
import { LIVE } from '@/lib/live';

interface TrendPoint { date: string; amount: number; }
interface TrendResp { days: number; total: number; average: number; series: TrendPoint[]; }

const AXIS_FONT = 11;

/**
 * Parent-dashboard cafetería spending trend — daily purchases over 30 days as an
 * area chart, mirroring the staff RevenueTrend pattern (central chart theme,
 * entrance gated through useChartEntrance so a backgrounded tab can't blank it).
 * Lazy-loaded so Recharts never touches the dashboard's main chunk.
 */
/** `student` given: the card follows the page's child switcher (one child at a
 *  time, never a mixed total of siblings) and hides its own picker. `childName`:
 *  the title says whose figures these are (D8, 2026-12-02). */
export default function CafeteriaTrendCard({ student: controlled, childName }: { student?: number | 'all'; childName?: string } = {}) {
  const reduced = useReducedMotion();
  // The SPA is light-only (D9): a dark OS setting must not darken the chart on a white card.
  const theme = getChartTheme(false);
  const entrance = useChartEntrance();

  const [picked, setStudent] = useState<number | 'all'>('all');
  const student = controlled ?? picked;

  // Children (from balances) power the per-child switcher; shares the balances
  // cache with the cafetería page — so the CACHED value must keep the raw
  // balance shape (CafeteriaPage reads `b.student.*` from the same key; caching
  // the mapped {id,name} here crashed it on dashboard → cafetería navigation).
  // `select` derives the switcher view without touching the cache.
  const { data: children } = useQuery({
    queryKey: ['cafeteria-balances'],
    queryFn: async () => {
      const { data } = await cafeteriaApi.getMyBalance();
      return (Array.isArray(data) ? data : [data]) as
        { student: { id: number; user: { full_name: string } } }[];
    },
    select: (arr) =>
      arr.map((b) => ({ id: b.student.id, name: b.student.user.full_name })),
    ...LIVE,
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['cafeteria-spending-trend', 30, student],
    queryFn: async () =>
      (await cafeteriaApi.getSpendingTrend(30, student === 'all' ? undefined : student)).data as TrendResp,
    staleTime: 1000 * 60 * 5,
  });

  const series = data?.series ?? [];
  const total = data?.total ?? 0;
  const stroke = theme.semantic?.outflow ?? theme.categorical[0];
  const interval = series.length ? Math.max(0, Math.floor(series.length / 6)) : 0;

  return (
    <div className="card min-w-0 overflow-hidden !p-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-cream px-5 py-4">
        <div>
          <h2 className="font-head text-base font-bold text-ink">{childName ? `Consumo diario de ${childName}` : 'Consumo diario'}</h2>
          <p className="text-xs text-subtle">Últimos 30 días</p>
        </div>
        <div className="flex items-center gap-3">
          {controlled === undefined && (children?.length ?? 0) > 1 && (
            <select
              value={student}
              onChange={(e) => setStudent(e.target.value === 'all' ? 'all' : Number(e.target.value))}
              aria-label="Filtrar consumo por alumno"
              className="min-h-[44px] sm:min-h-0 rounded-sm border border-line bg-white px-2.5 py-1.5 text-base sm:text-[12.5px] font-medium text-ink focus:outline-none focus:ring-2 focus:ring-purple/30"
            >
              <option value="all">Todos</option>
              {children!.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {total > 0 && (
            <div className="text-right">
              <div className="font-head text-[15px] font-bold text-ink">{formatMXN(total)}</div>
              <div className="text-xs text-subtle">total gastado</div>
            </div>
          )}
        </div>
      </div>

      {isError ? (
        <div className="p-5">
          <ErrorState onRetry={() => refetch()} />
        </div>
      ) : isLoading ? (
        <div className="skeleton m-5 h-44 rounded-md" aria-hidden="true" />
      ) : total === 0 ? (
        <SectionEmpty icon={Coffee}>Sin compras registradas en este periodo.</SectionEmpty>
      ) : (
        <div className="h-52 px-2 py-3">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={series} margin={{ top: 6, right: 12, bottom: 0, left: 6 }}>
              <defs>
                <linearGradient id="spendFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={stroke} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={stroke} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke={theme.grid} vertical={false} />
              <XAxis
                dataKey="date"
                tickFormatter={fmtDay}
                interval={interval}
                axisLine={false}
                tickLine={false}
                tick={{ fill: theme.axis, fontSize: AXIS_FONT, fontFamily: theme.fontFamily }}
              />
              <YAxis
                tickFormatter={(v: number) => fmtMXNCompact(v)}
                width={52}
                domain={[0, 'auto']}
                axisLine={false}
                tickLine={false}
                tick={{ fill: theme.axis, fontSize: AXIS_FONT, fontFamily: theme.fontFamily }}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: theme.tooltipBg,
                  border: `1px solid ${theme.tooltipBorder}`,
                  borderRadius: 10,
                  color: theme.tooltipText,
                  fontSize: 12,
                  fontFamily: theme.fontFamily,
                }}
                isAnimationActive={!reduced}
                labelFormatter={(l) => fmtDay(String(l))}
                formatter={(v) => [formatMXN(Number(v)), 'Consumo']}
              />
              <Area
                type="monotone"
                dataKey="amount"
                name="amount"
                stroke={stroke}
                strokeWidth={2}
                fill="url(#spendFill)"
                dot={false}
                activeDot={{ r: 4, strokeWidth: 0 }}
                {...entrance}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
