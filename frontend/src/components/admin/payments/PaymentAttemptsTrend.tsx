import { CartesianGrid, LabelList, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtDay, fmtInt, getChartTheme } from '@/lib/chartTheme';
import { useChartEntrance } from '@/hooks/useChartEntrance';
import type { PaymentAttemptsReport } from '@/types/paymentAttempts';

/**
 * Attempts and approved payments, week by week (its own chunk: the charting
 * library loads only when this is on screen).
 *
 * Two series on one axis. The approved line is the subject and takes the
 * accent; the attempts line is its context and takes the neutral ink. Both are
 * named in the legend and again beside their last point, so neither depends on
 * telling two colours apart. When the two ends are close the names move apart
 * (attempts up, approved down: approved can never be above attempts).
 *
 * Straight segments: a week's count is one number, and a curve would draw
 * values between weeks that nobody measured. The scale ends on a round number.
 */
const ACCENT = 'var(--purple-mid)'; // passes the palette checks on white; the brand's darkest purple is too dark for a mark
const CONTEXT = 'var(--text-light)';
const FONT = 12;

const PLOT_HEIGHT = 224; // h-56
const MARGIN = { top: 12, right: 76, bottom: 0, left: 0 };

type Week = PaymentAttemptsReport['weekly'][number];

/** A round top for the scale and its ticks: 26 -> 0, 10, 20, 30. */
export function roundScale(max: number): { top: number; ticks: number[] } {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  const step = steps.find((s) => Math.max(1, max) / s <= 5) ?? Math.ceil(max / 5);
  const top = Math.max(step, Math.ceil(Math.max(1, max) / step) * step);
  return { top, ticks: Array.from({ length: top / step + 1 }, (_, i) => i * step) };
}

/**
 * One readout for the week under the pointer, both series. The number leads in
 * the text ink; a short stroke of the line's colour says which line it is (the
 * text itself never takes the data colour: light hues do not read as text).
 */
function WeekTooltip({ active, label, payload }: { active?: boolean; label?: string | number; payload?: readonly { dataKey?: unknown; value?: unknown }[] }) {
  if (!active || !payload?.length) return null;
  const value = (key: string) => Number(payload.find((p) => p.dataKey === key)?.value ?? 0);
  const attempts = value('attempts');
  const approved = value('approved');
  const row = (color: string, amount: number, name: string) => (
    <li className="flex items-center gap-2">
      <span aria-hidden="true" className="h-0.5 w-3 rounded-full" style={{ background: color }} />
      <strong className="font-semibold tabular-nums text-ink">{fmtInt(amount)}</strong>
      <span className="text-muted">{name}</span>
    </li>
  );
  return (
    <div className="rounded-md border border-line bg-white px-3 py-2 text-xs shadow-raised">
      <p className="mb-1 font-semibold text-ink">Semana del {fmtDay(String(label))}</p>
      <ul className="space-y-0.5">
        {row(CONTEXT, attempts, attempts === 1 ? 'intento' : 'intentos')}
        {row(ACCENT, approved, approved === 1 ? 'aprobado' : 'aprobados')}
      </ul>
    </div>
  );
}

export default function PaymentAttemptsTrend({ weekly }: { weekly: Week[] }) {
  const theme = getChartTheme(false);
  const entrance = useChartEntrance();
  const last = weekly.length - 1;
  const { top, ticks } = roundScale(Math.max(0, ...weekly.map((w) => w.attempts)));
  // Names beside the last points. Closer than a line of text: move them apart.
  const end = weekly[last];
  const gap = end ? ((end.attempts - end.approved) / top) * (PLOT_HEIGHT - MARGIN.top - 30) : 99;
  const nudge = gap < 16 ? Math.ceil((16 - gap) / 2) : 0;
  const tick = { fill: theme.axis, fontSize: FONT, fontFamily: theme.fontFamily };
  // The name of a line, at its last point only.
  const endLabel = (name: string, dy: number) => (props: { x?: number | string; y?: number | string; index?: number }) => (
    props.index === last && props.x != null && props.y != null ? (
      <text x={Number(props.x) + 10} y={Number(props.y) + 4 + dy} textAnchor="start" fill={theme.tooltipText} fontSize={FONT} fontFamily={theme.fontFamily}>
        {name}
      </text>
    ) : null
  );
  return (
    <div>
      <ul className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted" aria-label="Series de la gráfica">
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="h-0.5 w-4 rounded-full" style={{ background: CONTEXT }} /> Intentos</li>
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="h-0.5 w-4 rounded-full" style={{ background: ACCENT }} /> Aprobados</li>
      </ul>
      <div className="h-56" role="img" aria-label={`Intentos y pagos aprobados por semana. ${weekly.map((w) => `Semana del ${fmtDay(w.week)}: ${w.attempts} intentos, ${w.approved} aprobados`).join('. ')}.`}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={weekly} margin={MARGIN}>
            <CartesianGrid vertical={false} stroke={theme.grid} />
            <XAxis dataKey="week" tickFormatter={fmtDay} tick={tick} tickLine={false} axisLine={{ stroke: theme.grid }} minTickGap={24} />
            <YAxis allowDecimals={false} domain={[0, top]} ticks={ticks} width={32} tick={tick} tickLine={false} axisLine={false} tickFormatter={(v) => fmtInt(Number(v))} />
            <Tooltip cursor={{ stroke: theme.axis, strokeWidth: 1 }} content={<WeekTooltip />} />
            <Line type="linear" dataKey="attempts" name="Intentos" stroke={CONTEXT} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
              dot={{ r: 4, fill: CONTEXT, stroke: 'white', strokeWidth: 2 }} activeDot={{ r: 5, stroke: 'white', strokeWidth: 2 }} {...entrance}>
              <LabelList content={endLabel('Intentos', -nudge)} />
            </Line>
            <Line type="linear" dataKey="approved" name="Aprobados" stroke={ACCENT} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
              dot={{ r: 4, fill: ACCENT, stroke: 'white', strokeWidth: 2 }} activeDot={{ r: 5, stroke: 'white', strokeWidth: 2 }} {...entrance}>
              <LabelList content={endLabel('Aprobados', nudge)} />
            </Line>
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
