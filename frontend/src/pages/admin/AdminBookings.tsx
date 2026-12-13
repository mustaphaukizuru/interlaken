import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Ban, CalendarClock, CalendarPlus, Check, Eye, EyeOff, FolderInput, FolderOpen, Loader2, RotateCcw, Trash2, Upload, UserCheck, UserX, X,
  type LucideIcon,
} from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { InPageHeader, PageHeader, PageHeaderSlot } from '@/components/layout/PageHeader';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { ImportDialog } from '@/components/admin/ImportDialog';
import { RowActionsMenu } from '@/components/admin/RowActionsMenu';
import { useActiveFilters, useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useRowSelection, type RowKey } from '@/hooks/useRowSelection';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useReportDirty, valuesDiffer } from '@/hooks/useDirtyCloseGuard';
import { useLeaveGuard } from '@/components/admin/pricing/useLeaveGuard';
import {
  BOOKINGS_ENTITY, SLOTS_ENTITY, slotsImportApi, useBookingAction, useBookingsBulk, useBookingsExport, useBookingsList,
  useSlotDelete, useSlotsBulk, useSlotsExport, useSlotsList, useSlotUpdate,
} from '@/hooks/queries/bookings';
import { invalidateEntity } from '@/hooks/queries/keys';
import { apiErrorMessage } from '@/lib/apiErrors';
import { shortDateTime } from '@/lib/tableFormat';
import {
  BOOKING_SOURCE_OPTIONS, BOOKING_STATUS_OPTIONS, VISIT_TYPE_LABEL, VISIT_TYPE_OPTIONS, bookingStatusMeta, canMove, visitStarted,
  type BookingStatus,
} from '@/lib/status/booking';
import { idsParam, type BulkActionDef, type ExportFormat } from '@/services/dataOps';
import { bookingsApi, type AdminBookingsParams, type AdminSlot, type AdminSlotsParams, type BookingAction } from '@/services/api';
import type { Booking } from '@/types';
import { canOpen } from '@/lib/areas';
import { useAuthStore } from '@/store/authStore';
import { PassToAdmissionsDialog } from '@/components/admin/admissions/PassToAdmissionsDialog';
import { Tab, TabStrip } from '@/components/ui/TabStrip';
import { displayName } from '@/lib/names';

const WEEKDAYS = [
  { value: 1, label: 'Lun' },
  { value: 2, label: 'Mar' },
  { value: 3, label: 'Mié' },
  { value: 4, label: 'Jue' },
  { value: 5, label: 'Vie' },
  { value: 6, label: 'Sáb' },
  { value: 0, label: 'Dom' },
];

const SLOT_FORM_START = {
  title: '',
  start_date: '',
  end_date: '',
  window_start: '09:00',
  window_end: '11:00',
  interval_minutes: 30,
  capacity: 1,
  location: 'Campus Interlaken',
};

function SlotGenerator({ onDone, onDirty }: { onDone: () => void; onDirty?: (dirty: boolean) => void }) {
  const [visitType, setVisitType] = useState<'individual' | 'open_class'>('individual');
  const [form, setForm] = useState(SLOT_FORM_START);
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  // What the page asks about before leaving: the values differ from the last
  // ones generated (or from the defaults, before the first run).
  const [saved, setSaved] = useState(() => ({ visitType, form, weekdays }));
  useReportDirty(valuesDiffer({ visitType, form, weekdays: [...weekdays].sort() }, { ...saved, weekdays: [...saved.weekdays].sort() }), onDirty);

  const setVisitTypeAndDefaults = (next: 'individual' | 'open_class') => {
    setVisitType(next);
    setForm((f) => ({
      ...f,
      title: next === 'open_class' ? (f.title || 'Puertas Abiertas') : '',
      // Open-class = one event block per day; individual = short tour slots.
      interval_minutes: next === 'open_class' ? 120 : 30,
      capacity: next === 'open_class' ? 30 : 1,
      window_end: next === 'open_class' ? '11:00' : f.window_end,
    }));
  };

  const mutation = useMutation({
    mutationFn: () =>
      bookingsApi.generateSlots({
        visit_type: visitType,
        title: visitType === 'open_class' ? (form.title.trim() || 'Puertas Abiertas') : undefined,
        weekdays,
        start_date: form.start_date,
        end_date: form.end_date,
        window_start: form.window_start,
        window_end: form.window_end,
        location: form.location,
        interval_minutes: Number(form.interval_minutes),
        capacity: Number(form.capacity),
      }),
    onSuccess: ({ data }) => {
      toast.success(data.detail ?? 'Horarios generados.');
      setSaved({ visitType, form, weekdays });
      onDone();
    },
    onError: (err: unknown) => {
      toast.error(apiErrorMessage(err, 'No fue posible generar los horarios.'));
    },
  });

  const toggleDay = (d: number) =>
    setWeekdays((w) => (w.includes(d) ? w.filter((x) => x !== d) : [...w, d]));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.start_date || !form.end_date) {
      toast.error('Seleccione el rango de fechas.');
      return;
    }
    if (!weekdays.length) {
      toast.error('Seleccione al menos un día de la semana.');
      return;
    }
    mutation.mutate();
  };

  const isOpenClass = visitType === 'open_class';

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <label className="label" htmlFor="slot-visit-type">Tipo de visita</label>
        <select
          id="slot-visit-type"
          className="input-field"
          aria-label="Tipo de visita a publicar"
          value={visitType}
          onChange={(e) => setVisitTypeAndDefaults(e.target.value as 'individual' | 'open_class')}
        >
          <option value="individual">Visita individual (Agendar visita)</option>
          <option value="open_class">Puertas Abiertas (clase abierta)</option>
        </select>
        {isOpenClass ? (
          // /puertas-abiertas was retired from the public site (BACKLOG P0-8) and
          // /agendar-visita only lists individual slots: nobody can book these online.
          <p className="mt-1.5 rounded-sm border border-amber/30 bg-amber/5 px-3 py-2 text-xs text-ink" role="note">
            <strong>Las familias no pueden reservar estos eventos en línea:</strong> la página de Puertas Abiertas se retiró del sitio
            y «Agendar visita» solo muestra visitas individuales. Los eventos quedan en la agenda interna para organizarlos aquí.
            Use una duración igual a la ventana (ej. 09:00 a 11:00 y 120 min) para un solo evento por día.
          </p>
        ) : (
          <p className="mt-1.5 text-xs text-subtle">Se publica en la página «Agendar visita» del sitio como horarios cortos de recorrido personalizado.</p>
        )}
      </div>

      {isOpenClass && (
        <Input
          label="Nombre del evento"
          value={form.title}
          onChange={(e) => setForm({ ...form, title: e.target.value })}
          placeholder="Puertas Abiertas"
        />
      )}

      <div className="grid sm:grid-cols-2 gap-4">
        <Input
          label="Desde"
          type="date"
          value={form.start_date}
          onChange={(e) => setForm({ ...form, start_date: e.target.value })}
        />
        <Input
          label="Hasta"
          type="date"
          value={form.end_date}
          onChange={(e) => setForm({ ...form, end_date: e.target.value })}
        />
      </div>

      <div role="group" aria-label="Días de la semana">
        <span className="label">Días de la semana</span>
        <div className="flex flex-wrap gap-2">
          {WEEKDAYS.map((d) => (
            <button
              key={d.value}
              type="button"
              onClick={() => toggleDay(d.value)}
              className={`px-3 py-1.5 rounded-sm text-sm border transition-colors ${
                weekdays.includes(d.value)
                  ? 'border-brand-500 bg-brand-500 text-white'
                  : 'border-line text-muted hover:border-brand-400'
              }`}
            >
              {d.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid sm:grid-cols-2 gap-4">
        <Input
          label="Hora inicio"
          type="time"
          value={form.window_start}
          onChange={(e) => setForm({ ...form, window_start: e.target.value })}
        />
        <Input
          label="Hora fin"
          type="time"
          value={form.window_end}
          onChange={(e) => setForm({ ...form, window_end: e.target.value })}
        />
      </div>

      <div className="grid sm:grid-cols-3 gap-4">
        <div>
          <label className="label" htmlFor="slot-interval">Duración (min)</label>
          <select
            id="slot-interval"
            className="input-field"
            value={form.interval_minutes}
            onChange={(e) => setForm({ ...form, interval_minutes: Number(e.target.value) })}
          >
            {[15, 20, 30, 45, 60, 90, 120, 180].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </div>
        <Input
          label={isOpenClass ? 'Cupo del evento' : 'Cupo por horario'}
          type="number"
          min={1}
          value={form.capacity}
          onChange={(e) => setForm({ ...form, capacity: Number(e.target.value) })}
        />
        <Input
          label="Ubicación"
          value={form.location}
          onChange={(e) => setForm({ ...form, location: e.target.value })}
        />
      </div>

      <Button type="submit" loading={mutation.isPending}>
        <CalendarPlus className="w-4 h-4" />
        {isOpenClass ? 'Crear eventos (sin reserva en línea)' : 'Generar horarios'}
      </Button>
    </form>
  );
}

// ── shared bits ───────────────────────────────────────────
const fmtDate = (iso: string) => format(parseISO(iso), 'd MMM yyyy', { locale: es });
const hhmm = (t: string) => (t ?? '').slice(0, 5);
const SOURCE_LABEL = Object.fromEntries(BOOKING_SOURCE_OPTIONS.map((o) => [o.value, o.label]));

const ICON_BTN =
  'inline-flex h-11 w-11 items-center justify-center rounded-sm text-subtle transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:w-9';

type View = 'reservas' | 'horarios';

/** `BulkActionDef.icon` is typed narrower than lucide's `size: number | string`; the bar only passes numbers. */
const bulkIcon = (icon: LucideIcon) => icon as unknown as BulkActionDef['icon'];

/** Note prompt for the reverse moves (reabrir, corregir asistencia): the server audits it. */
function NoteDialog({
  open, title, message, confirmLabel, loading, onConfirm, onClose,
}: {
  open: boolean; title: string; message: string; confirmLabel: string; loading: boolean;
  onConfirm: (note: string) => void; onClose: () => void;
}) {
  const [note, setNote] = useState('');
  const close = () => { setNote(''); onClose(); };
  return (
    <Modal open={open} onClose={close} title={title} maxWidth={460}>
      <form
        className="space-y-4"
        onSubmit={(e) => { e.preventDefault(); if (note.trim().length >= 3) onConfirm(note.trim()); }}
      >
        <p className="text-sm text-muted">{message}</p>
        <div>
          <label className="label" htmlFor="booking-note">Motivo (queda en la bitácora)</label>
          <textarea
            id="booking-note"
            className="input-field min-h-[88px] text-base"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            required
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={close}>Volver</Button>
          <Button type="submit" loading={loading} disabled={note.trim().length < 3}>{confirmLabel}</Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * «Deshacer cancelación» (owner 2026-11-26): the visit goes back to
 * «Confirmada» and retakes its seat (the server re-checks the slot). The family
 * was told it was cancelled, so by default it gets «Su visita sigue en pie»
 * with the calendar invite again; the note is optional (it goes to the log).
 */
function UndoCancelDialog({ booking, loading, onConfirm, onClose }: {
  booking: Booking | null;
  loading: boolean;
  onConfirm: (note: string, notify: boolean) => void;
  onClose: () => void;
}) {
  const [notify, setNotify] = useState(true);
  const [note, setNote] = useState('');
  return (
    <Modal open={!!booking} onClose={onClose} title="Deshacer cancelación" maxWidth={480}>
      {booking && (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); onConfirm(note.trim(), notify); }}>
          <p className="text-sm text-muted">
            La visita de <span className="font-semibold text-ink">{booking.parent_name}</span> del{' '}
            <span className="font-semibold text-ink">{format(parseISO(booking.slot_date), "d 'de' MMM yyyy", { locale: es })}</span>{' '}
            a las {hhmm(booking.slot_start_time)} vuelve a «Confirmada» y recupera su lugar, si el horario aún tiene cupo.
          </p>
          <label className="flex min-h-[44px] items-start gap-2 text-sm text-ink">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 rounded-sm border-line text-purple focus:ring-purple/40"
              checked={notify}
              onChange={(e) => setNotify(e.target.checked)}
            />
            <span>
              Avisar a la familia por correo
              <span className="block text-xs text-muted">Recibe «Su visita sigue en pie» con la invitación de calendario otra vez.</span>
            </span>
          </label>
          <div>
            <label className="label" htmlFor="undo-note">Nota (opcional, queda en la bitácora)</label>
            <textarea id="undo-note" className="input-field min-h-[72px] text-base" value={note} maxLength={500}
              onChange={(e) => setNote(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>Volver</Button>
            <Button type="submit" loading={loading}>Deshacer cancelación</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

// ── Reservas ──────────────────────────────────────────────
/**
 * Text that takes the room the table can give it, up to `max` px, and ends in
 * an ellipsis (full text on hover) instead of widening the table: the
 * `minmax(0,1fr)` track adds nothing to the column's minimum width, so at
 * 1440 px the row still fits, and a wide screen shows the whole value.
 */
function FitText({ text, max, className = '' }: { text: string; max: number; className?: string }) {
  return (
    <span className="grid grid-cols-[minmax(0,1fr)]" style={{ maxWidth: max }}>
      <span className={`truncate ${className}`.trim()} title={text}>{text}</span>
    </span>
  );
}

const BOOKING_COLUMNS: Column<Booking>[] = [
  {
    id: 'date', header: 'Fecha', sortKey: 'date', hideable: false, minWidth: 116, className: 'whitespace-nowrap', card: 'meta',
    cardCell: (b) => `${fmtDate(b.slot_date)}, ${hhmm(b.slot_start_time)} - ${hhmm(b.slot_end_time)}`,
    cell: (b) => (
      <>
        <div className="font-medium text-ink">{fmtDate(b.slot_date)}</div>
        <div className="text-xs text-subtle">{hhmm(b.slot_start_time)} - {hhmm(b.slot_end_time)}</div>
      </>
    ),
  },
  // The card's name on a phone: the person the office talks to.
  { id: 'parent', header: 'Tutor', sortKey: 'parent', hideable: false, minWidth: 140, className: 'font-medium text-ink', card: 'title', cell: (b) => displayName(b.parent_name) },
  {
    id: 'status', header: 'Estado', sortKey: 'status', minWidth: 120, card: 'status',
    cell: (b) => {
      const m = bookingStatusMeta(b.status);
      return (
        <span className="flex flex-col items-start gap-1">
          <Badge variant={m.variant}>{m.label}</Badge>
          {/* Already in Admisiones (owner 2026-11-26): the stage of its case. */}
          {b.admissions_case && <span className="text-xs leading-tight text-muted">Admisiones: {b.admissions_case.stage_label}</span>}
        </span>
      );
    },
  },
  // C13: «Puertas Abiertas» on one line.
  { id: 'type', priority: 'low', header: 'Tipo', minWidth: 160, card: 'meta', cardCell: (b) => VISIT_TYPE_LABEL[b.visit_type] ?? b.visit_type, cell: (b) => <Badge variant="neutral" className="whitespace-nowrap">{VISIT_TYPE_LABEL[b.visit_type] ?? b.visit_type}</Badge> },
  {
    id: 'child', priority: 'low', header: 'Alumno', sortKey: 'child', minWidth: 120, className: 'text-muted', card: 'detail',
    cardCell: (b) => [displayName(b.child_name), b.child_grade].filter(Boolean).join(' · '),
    cell: (b) => (
      <>
        {displayName(b.child_name) || '—'}
        {b.child_grade && <div className="text-xs text-subtle">{b.child_grade}</div>}
        {b.child_dob && <div className="text-xs text-subtle">Nació el {fmtDate(b.child_dob)}</div>}
      </>
    ),
  },
  {
    // On a phone: the number as a link that calls, then the address, whole (it was cut at 119 px).
    id: 'contact', header: 'Contacto', minWidth: 170, card: 'detail',
    cardCell: (b) => (!b.parent_phone && !b.parent_email ? null : (
      <>
        {b.parent_phone && <a href={`tel:${b.parent_phone.replace(/[^\d+]/g, '')}`} className="font-medium text-purple underline underline-offset-2">{b.parent_phone}</a>}
        {/* The address on its own line: after the number it left a dot hanging at the end of the line. */}
        {b.parent_email && <span className={`[overflow-wrap:anywhere] ${b.parent_phone ? 'block' : ''}`}>{b.parent_email}</span>}
      </>
    )),
    cell: (b) => <BookingContact booking={b} />,
  },
  // On a phone only when more than one person comes (one is the rule).
  { id: 'attendees', priority: 'low', header: 'Asistentes', sortKey: 'attendees', align: 'right', minWidth: 100, card: 'figure', cardEmpty: 'none', cardCell: (b) => (b.num_attendees > 1 ? b.num_attendees : null), cell: (b) => b.num_attendees },
  { id: 'source', header: 'Origen', defaultHidden: true, minWidth: 120, className: 'text-muted', cell: (b) => SOURCE_LABEL[b.source] ?? b.source },
  {
    id: 'created_at', header: 'Registrada', sortKey: 'created_at', defaultHidden: true, minWidth: 150, className: 'whitespace-nowrap text-muted',
    cell: (b) => shortDateTime(b.created_at),
  },
];

function BookingContact({ booking: b }: { booking: Booking }) {
  return (
    <>
      <FitText text={b.parent_email} max={240} className="text-muted" />
      <div className="text-xs text-subtle">{b.parent_phone}</div>
    </>
  );
}

/**
 * Laptops (768 to 1439 px): the email and phone go under the tutor's name
 * instead of in their own column, so the table fits a 1280 px screen
 * without scrolling sideways and nothing is hidden. Phones keep their cards
 * (one label per value) and wide screens the Contacto column.
 */
const BOOKING_COLUMNS_FOLDED: Column<Booking>[] = BOOKING_COLUMNS
  .filter((c) => c.id !== 'contact')
  .map((c) => (c.id !== 'parent' ? c : {
    ...c,
    cell: (b: Booking) => (
      <>
        <div>{displayName(b.parent_name)}</div>
        <div className="mt-0.5 font-normal"><BookingContact booking={b} /></div>
      </>
    ),
  }));

/** Bulk «Asistió» / «No asistió» over visits already marked the other way is
 *  a correction: the dry run counts them (`outcomes.correction`) and the
 *  dialog asks for the motive the single-row NoteDialog asks for. */
const correctionNote = (from: string, to: string): NonNullable<BulkActionDef['noteWhen']> => ({
  outcome: 'correction',
  explain: (n) => (n === 1
    ? `1 de estas reservas ya está marcada como «${from}». Cambiarla a «${to}» es una corrección: indique el motivo, quedará en la bitácora.`
    : `${n} de estas reservas ya están marcadas como «${from}». Cambiarlas a «${to}» es una corrección: indique el motivo, quedará en la bitácora.`),
  done: (n) => (n === 1
    ? 'Incluye 1 corrección, registrada con su motivo en la bitácora.'
    : `Incluye ${n} correcciones, registradas con su motivo en la bitácora.`),
});

const BOOKING_BULK: BulkActionDef[] = [
  { name: 'confirm', label: 'Confirmar', icon: bulkIcon(Check), notifyOption: true, planVerb: 'Se confirmarán' },
  { name: 'attended', label: 'Asistió', icon: bulkIcon(UserCheck), planVerb: 'Se registrará la asistencia de', noteWhen: correctionNote('No asistió', 'Asistió') },
  { name: 'no_show', label: 'No asistió', icon: bulkIcon(UserX), planVerb: 'Se registrará la inasistencia de', noteWhen: correctionNote('Asistió', 'No asistió') },
  { name: 'cancel', label: 'Cancelar', icon: bulkIcon(Ban), danger: true, planVerb: 'Se cancelarán' },
];

/** "Ana López (12 dic 2026)": how the bulk results name a reservation. */
const bookingName = (b: Booking) => `${b.parent_name} (${fmtDate(b.slot_date)})`;

interface NoteAsk { booking: Booking; act: BookingAction; title: string; message: string; confirmLabel: string; notify?: boolean }

/** Row actions: only the moves the transition table allows from the row's status.
 *  Wide screens show the row's next step as an icon and every other move in
 *  «⋯», so the table fits without scrolling sideways; below lg the DataTable
 *  already folds the cell into a menu, where each move is a labelled button.
 *  Accessible names are the same in both. */
function BookingRowActions({
  booking, busyAct, onAct, onCancel, onNote, onUndo, onPass,
}: {
  booking: Booking;
  busyAct?: BookingAction;
  onAct: (b: Booking, act: BookingAction) => void;
  onCancel: (b: Booking) => void;
  onNote: (ask: NoteAsk) => void;
  onUndo: (b: Booking) => void;
  onPass: (b: Booking) => void;
}) {
  const isLg = useMediaQuery('(min-width: 1024px)');
  const navigate = useNavigate();
  const user = useAuthStore((st) => st.user);
  const s = booking.status as BookingStatus;
  const who = booking.parent_name;
  const busy = busyAct !== undefined;
  // Attendance is recorded once the visit has started (the server refuses it
  // before): no «Asistió» / «No asistió» on a visit still to come (QA 2026-11-24).
  const started = visitStarted(booking.slot_date, booking.slot_start_time);
  const moves: RowMove[] = [];
  const isMarked = s === 'attended' || s === 'no_show';
  // A cancelled visit comes back only through «Deshacer cancelación» below.
  if (canMove(s, 'confirmed') && !isMarked && s !== 'cancelled') {
    moves.push({ act: 'confirm', label: 'Confirmar', ariaLabel: `Confirmar la reserva de ${who}`, Icon: Check,
      tone: 'hover:bg-green-50 hover:text-green-700', run: () => onAct(booking, 'confirm') });
  }
  if (started && canMove(s, 'attended')) {
    moves.push({ act: 'attended', label: 'Asistió', ariaLabel: `Marcar que ${who} asistió`, Icon: UserCheck,
      tone: 'hover:bg-brand-50 hover:text-brand-600',
      run: () => (s === 'no_show'
        ? onNote({ booking, act: 'attended', title: 'Corregir: sí asistió', confirmLabel: 'Marcar asistió', message: `La visita de ${who} está marcada como «No asistió». Indique por qué se corrige.` })
        : onAct(booking, 'attended')) });
  }
  if (started && canMove(s, 'no_show')) {
    moves.push({ act: 'no_show', label: 'No asistió', ariaLabel: `Marcar que ${who} no asistió`, Icon: UserX,
      tone: 'hover:bg-coral-50 hover:text-coral-600',
      run: () => (s === 'attended'
        ? onNote({ booking, act: 'no_show', title: 'Corregir: no asistió', confirmLabel: 'Marcar no asistió', message: `La visita de ${who} está marcada como «Asistió». Indique por qué se corrige.` })
        : onAct(booking, 'no_show')) });
  }
  if (canMove(s, 'cancelled')) {
    moves.push({ act: 'cancel', label: 'Cancelar', ariaLabel: `Cancelar la reserva de ${who}`, Icon: X, danger: true,
      tone: 'hover:bg-coral-50 hover:text-coral-600', run: () => onCancel(booking) });
  }
  if (canMove(s, 'confirmed') && isMarked) {
    // Undo an attendance marked by mistake (QA 2026-11-24), last in the list:
    // back to «Confirmada» with a note, and no «visita confirmada» email again.
    moves.push({ act: 'confirm', label: 'Deshacer asistencia', ariaLabel: `Deshacer la asistencia de ${who}`, Icon: RotateCcw,
      tone: 'hover:bg-brand-50 hover:text-brand-600',
      run: () => onNote({ booking, act: 'confirm', notify: false, title: 'Deshacer asistencia', confirmLabel: 'Volver a «Confirmada»',
        message: `La visita de ${who} volverá a «Confirmada». Indique por qué se corrige. La familia no recibe ningún correo.` }) });
  }
  // «Deshacer cancelación» (owner 2026-11-26) replaces «Reabrir» (to «Pendiente»,
  // silent): straight back to «Confirmada», and the family hears it is back.
  // Only while the visit is still to come; the server refuses it after.
  if (s === 'cancelled' && !started && canMove(s, 'confirmed')) {
    moves.push({ act: 'uncancel', label: 'Deshacer cancelación', ariaLabel: `Deshacer la cancelación de ${who}`, Icon: RotateCcw,
      tone: 'hover:bg-brand-50 hover:text-brand-600', run: () => onUndo(booking) });
  }
  // Admisiones (owner 2026-11-26): a visit booked on the website had no case.
  // Last in the list: it is a follow-up, never the row's next step.
  const kase = booking.admissions_case;
  if (kase) {
    if (canOpen(user, '/admin/admisiones')) {
      moves.push({ act: 'case', label: 'Ver expediente', ariaLabel: `Ver el expediente de admisión de ${who}`, Icon: FolderOpen,
        tone: 'hover:bg-brand-50 hover:text-brand-600', run: () => navigate(`/admin/admisiones/${kase.id}`) });
    }
  } else {
    moves.push({ act: 'admissions', label: 'Pasar a Admisiones', ariaLabel: `Pasar a Admisiones la visita de ${who}`, Icon: FolderInput,
      tone: 'hover:bg-brand-50 hover:text-brand-600', run: () => onPass(booking) });
  }
  return (
    <RowMoves
      moves={moves}
      isLg={isLg}
      busy={busy}
      busyAct={busyAct}
      menuLabel={`Más acciones para la reserva de ${who}`}
    />
  );
}

/** One row move, shared by the reservations and the schedules tables. */
interface RowMove {
  act: string;
  label: string;
  ariaLabel: string;
  Icon: LucideIcon;
  /** Hover colors of the icon button. */
  tone: string;
  danger?: boolean;
  run: () => void;
}

const ROW_MOVE_BTN =
  'inline-flex min-h-[44px] w-full items-center gap-2 rounded-sm px-3 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:cursor-not-allowed disabled:opacity-50';

/** Primary move as an icon + the rest in «⋯» (lg+); every move labelled below lg. */
function RowMoves({ moves, isLg, busy, busyAct, menuLabel }: {
  moves: RowMove[];
  isLg: boolean;
  busy: boolean;
  busyAct?: string;
  menuLabel: string;
}) {
  if (moves.length === 0) return null;
  const icon = (m: RowMove) =>
    busyAct === m.act ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <m.Icon className="h-4 w-4" aria-hidden="true" />;
  if (!isLg) {
    return (
      <div className="flex flex-col gap-0.5">
        {moves.map((m) => (
          <button key={m.act} type="button" aria-label={m.ariaLabel} disabled={busy} onClick={m.run}
            className={`${ROW_MOVE_BTN} ${m.danger ? 'text-coral-700 hover:bg-coral-50' : 'text-ink hover:bg-cream-2'}`}>
            {icon(m)} {m.label}
          </button>
        ))}
      </div>
    );
  }
  // C13: a destructive move («Cancelar», «Eliminar») is never a bare icon
  // (the «×» beside «⋯» on every row): it goes in the menu with its words.
  const primary = moves[0].danger ? null : moves[0];
  const rest = primary ? moves.slice(1) : moves;
  if (!primary) {
    return (
      <div className="flex items-center gap-1">
        <span className="h-9 w-9 flex-shrink-0" aria-hidden="true" />
        <RowActionsMenu
          label={menuLabel}
          items={rest.map((m) => ({
            key: m.act, label: m.label, ariaLabel: m.ariaLabel, icon: m.Icon, danger: m.danger,
            onSelect: () => { if (!busy) m.run(); },
          }))}
        />
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <button type="button" title={primary.label} aria-label={primary.ariaLabel} disabled={busy}
        onClick={primary.run} className={`${ICON_BTN} ${primary.tone}`}>
        {icon(primary)}
      </button>
      {rest.length > 0 ? (
        <RowActionsMenu
          label={menuLabel}
          items={rest.map((m) => ({
            key: m.act, label: m.label, ariaLabel: m.ariaLabel, icon: m.Icon, danger: m.danger,
            // A save in flight on this row: the menu stays, the second click does nothing.
            onSelect: () => { if (!busy) m.run(); },
          }))}
        />
      ) : (
        // Keeps every primary icon in one column when a row has nothing else.
        <span className="h-9 w-9 flex-shrink-0" aria-hidden="true" />
      )}
    </div>
  );
}

/**
 * «Seguimiento» (owner 2026-11-25): the visits the menu counts. «Próximas» is
 * the red dot on Visitas (standing visits from today on), «Por cerrar» the line
 * under it (past visits nobody marked «Asistió» or «No asistió»). Same server
 * filter as those counts (`followup`), so the list matches the number.
 */
const FOLLOWUP_OPTIONS = [
  { value: 'proximas', label: 'Próximas' },
  { value: 'por_cerrar', label: 'Por cerrar (ya pasaron)' },
];
const FOLLOWUP_PARAM = new Map<string, NonNullable<AdminBookingsParams['followup']>>([
  ['proximas', 'upcoming'],
  ['por_cerrar', 'to_close'],
]);

function BookingsView() {
  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const filtered = useActiveFilters(['q', 'estado', 'tipo', 'origen', 'desde', 'hasta', 'seguimiento']);
  const sort = parseSort(get('orden'));
  const filters: Omit<AdminBookingsParams, 'page'> = {
    q: get('q') || undefined,
    status: get('estado') || undefined,
    type: get('tipo') || undefined,
    source: get('origen') || undefined,
    from: get('desde') || undefined,
    to: get('hasta') || undefined,
    followup: FOLLOWUP_PARAM.get(get('seguimiento') ?? ''),
    ordering: serializeSort(sort) || undefined,
  };
  const filterKey = JSON.stringify(filters);

  const { data, isLoading, isError, refetch } = useBookingsList({ page, ...filters });
  const rows = data?.results ?? [];
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, filterKey);
  const exporter = useBookingsExport();
  const bulk = useBookingsBulk();
  const action = useBookingAction();
  const [bulkAction, setBulkAction] = useState<BulkActionDef | null>(null);
  // Names of the rows on screen when a bulk action opens: the per-row results
  // keep them after the list refetches (a corrected row may leave the filter).
  const [bulkNames, setBulkNames] = useState<Map<RowKey, string>>(() => new Map());
  const openBulk = (a: BulkActionDef) => {
    setBulkNames(new Map(rows.map((b) => [b.id, bookingName(b)])));
    setBulkAction(a);
  };
  const [cancelFor, setCancelFor] = useState<Booking | null>(null);
  // Ticked by default; unticked cancels a repeated booking without an email
  // (2026-11-26: one family got three cancellation emails for duplicates).
  const [cancelNotify, setCancelNotify] = useState(true);
  const openCancel = (b: Booking) => { setCancelNotify(true); setCancelFor(b); };
  const [undoFor, setUndoFor] = useState<Booking | null>(null);
  const [passFor, setPassFor] = useState<Booking | null>(null);
  const [noteAsk, setNoteAsk] = useState<NoteAsk | null>(null);
  // 768 to 1439 px: contact folded under the tutor (BOOKING_COLUMNS_FOLDED).
  const isTable = useMediaQuery('(min-width: 768px)');
  const isWide = useMediaQuery('(min-width: 1440px)');
  const columns = isTable && !isWide ? BOOKING_COLUMNS_FOLDED : BOOKING_COLUMNS;

  const onSort = (next: SortState) => set({ orden: serializeSort(next), page: null });
  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exporter.mutateAsync({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });

  // Busy per row, not per mutation: «Confirmar» emails the family, and a
  // click on another row must not re-enable this row's button mid-request.
  const rowsInFlight = useRef(new Set<number>());
  const [busyRows, setBusyRows] = useState<Record<number, BookingAction>>({});
  const act = (b: Booking, a: BookingAction, note?: string, notify?: boolean) => {
    if (rowsInFlight.current.has(b.id)) return;
    rowsInFlight.current.add(b.id);
    setBusyRows((m) => ({ ...m, [b.id]: a }));
    action.mutateAsync({ id: b.id, act: a, note, notify })
      .then(() => {
        toast.success(a === 'uncancel' ? 'La visita volvió a «Confirmada».' : 'Reserva actualizada.');
        setCancelFor(null); setNoteAsk(null); setUndoFor(null);
      })
      .catch((e: unknown) => toast.error(apiErrorMessage(e, 'No fue posible actualizar la reserva.')))
      .finally(() => {
        rowsInFlight.current.delete(b.id);
        setBusyRows((m) => Object.fromEntries(Object.entries(m).filter(([id]) => Number(id) !== b.id)));
      });
  };

  return (
    <Card className="card--flush-phone">
      <InPageHeader slot="lista">
        <ExportMenu filenamePrefix="visitas" selectedCount={selection.count} fetch={fetchExport} />
      </InPageHeader>
      <DataTable<Booking>
        tableId="bookings"
        caption="Reservas de visitas"
        columns={columns}
        rows={rows}
        rowKey={(b) => b.id}
        rowLabel={(b) => `reserva de ${b.parent_name} del ${fmtDate(b.slot_date)}`}
        rowClassName={(b) => (b.status === 'cancelled' ? 'opacity-60' : '')}
        sort={sort}
        onSort={onSort}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="reservas"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        resizable
        pinFirstColumn
        selection={selection}
        rowActions={(b) => (
          <BookingRowActions
            booking={b}
            busyAct={busyRows[b.id]}
            onAct={act}
            onCancel={openCancel}
            onNote={setNoteAsk}
            onUndo={setUndoFor}
            onPass={setPassFor}
          />
        )}
        toolbar={(
          <FilterBar
            search={{ placeholder: 'Tutor, correo, teléfono o alumno…', label: 'Buscar reservas' }}
            tabs={{ paramKey: 'estado', options: BOOKING_STATUS_OPTIONS, allLabel: 'Todas', label: 'Filtrar por estado' }}
            selects={[
              { key: 'seguimiento', label: 'Seguimiento', options: FOLLOWUP_OPTIONS, allLabel: 'Todas las visitas' },
              { key: 'tipo', label: 'Tipo de visita', options: VISIT_TYPE_OPTIONS, allLabel: 'Todos los tipos' },
              { key: 'origen', label: 'Origen', options: BOOKING_SOURCE_OPTIONS, allLabel: 'Todos los orígenes' },
            ]}
            dateRange={{ idPrefix: 'visitas', label: 'Fecha de la visita' }}
          />
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            itemLabel="reservas"
            actions={BOOKING_BULK}
            onAction={openBulk}
            busy={bulk.isPending}
            exportMenu={<ExportMenu label="Exportar seleccionadas" filenamePrefix="visitas" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        empty={{ icon: CalendarClock, title: 'Sin reservas', description: 'Las visitas agendadas aparecerán aquí.' }}
        noResults={filtered.active ? { onClear: filtered.clear } : undefined}
      />

      <BulkConfirmDialog
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        action={bulkAction}
        entityLabel="reservas"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={(r) => { if (r.ok) selection.onClear(); }}
        rowName={(id) => bulkNames.get(id)}
      />

      {/* «Volver» / «Cancelar la visita»: two «Cancelar» buttons read as the
          same thing (QA 2026-11-24). */}
      <ConfirmDialog
        open={!!cancelFor}
        title="Cancelar la visita"
        confirmLabel="Cancelar la visita"
        cancelLabel="Volver"
        loading={action.isPending}
        onClose={() => setCancelFor(null)}
        onConfirm={() => cancelFor && act(cancelFor, 'cancel', undefined, cancelNotify)}
        message={cancelFor && (
          <>
            <p>
              Esto cancelará la visita de <span className="font-semibold text-ink">{cancelFor.parent_name}</span> del{' '}
              <span className="font-semibold text-ink">{format(parseISO(cancelFor.slot_date), "d 'de' MMM yyyy", { locale: es })}</span>{' '}
              a las {hhmm(cancelFor.slot_start_time)} y liberará el cupo.{' '}
              {visitStarted(cancelFor.slot_date, cancelFor.slot_start_time)
                ? 'La visita ya pasó: la familia no recibe ningún correo.'
                : cancelNotify ? 'La familia recibirá un correo con la cancelación.' : 'La familia no recibirá ningún correo.'}
            </p>
            {!visitStarted(cancelFor.slot_date, cancelFor.slot_start_time) && (
              <label className="mt-3 flex min-h-[44px] items-start gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 rounded-sm border-line text-purple focus:ring-purple/40"
                  checked={cancelNotify}
                  onChange={(e) => setCancelNotify(e.target.checked)}
                />
                <span>
                  Enviar a la familia el correo de cancelación
                  <span className="block text-xs text-muted">Quítelo para cancelar una reserva repetida sin avisar.</span>
                </span>
              </label>
            )}
          </>
        )}
      />

      <UndoCancelDialog
        key={undoFor ? `undo-${undoFor.id}` : 'undo-closed'}
        booking={undoFor}
        loading={action.isPending}
        onClose={() => setUndoFor(null)}
        onConfirm={(note, notify) => undoFor && act(undoFor, 'uncancel', note || undefined, notify)}
      />

      <PassToAdmissionsDialog bookingId={passFor?.id ?? null} parentName={passFor?.parent_name} bookingStatus={passFor?.status} onClose={() => setPassFor(null)} />

      <NoteDialog
        // A fresh note per booking and move: never carry the last motive over.
        key={noteAsk ? `${noteAsk.booking.id}-${noteAsk.act}` : 'closed'}
        open={!!noteAsk}
        title={noteAsk?.title ?? ''}
        message={noteAsk?.message ?? ''}
        confirmLabel={noteAsk?.confirmLabel ?? 'Guardar'}
        loading={action.isPending}
        onClose={() => setNoteAsk(null)}
        onConfirm={(note) => noteAsk && act(noteAsk.booking, noteAsk.act, note, noteAsk.notify)}
      />
    </Card>
  );
}

// ── Horarios ──────────────────────────────────────────────
const SLOT_COLUMNS: Column<AdminSlot>[] = [
  {
    id: 'date', header: 'Fecha', sortKey: 'date', hideable: false, minWidth: 130, className: 'whitespace-nowrap font-medium text-ink',
    cell: (s) => format(parseISO(s.date), 'EEE d MMM yyyy', { locale: es }),
  },
  { id: 'start', header: 'Horario', sortKey: 'start', minWidth: 110, className: 'whitespace-nowrap tabular-nums', cell: (s) => `${hhmm(s.start_time)}–${hhmm(s.end_time)}` },
  {
    id: 'active', header: 'Estado', minWidth: 100,
    cell: (s) => <Badge variant={s.is_active ? 'success' : 'neutral'}>{s.is_active ? 'Activo' : 'Inactivo'}</Badge>,
  },
  {
    id: 'booked', header: 'Reservados', sortKey: 'booked', align: 'right', minWidth: 110,
    cell: (s) => <span className={s.is_full ? 'font-semibold text-coral-700' : ''}>{s.booked_count}/{s.capacity}</span>,
  },
  { id: 'type', header: 'Tipo', sortKey: 'type', minWidth: 160, cell: (s) => <Badge variant="neutral" className="whitespace-nowrap">{VISIT_TYPE_LABEL[s.visit_type] ?? s.visit_type}</Badge> },
  { id: 'title', priority: 'low', header: 'Evento', minWidth: 140, className: 'text-muted', cell: (s) => (s.title ? <FitText text={s.title} max={220} /> : '') },
  { id: 'location', priority: 'low', header: 'Lugar', minWidth: 140, className: 'text-muted', cell: (s) => (s.location ? <FitText text={s.location} max={220} /> : '') },
  { id: 'capacity', header: 'Cupo', sortKey: 'capacity', align: 'right', minWidth: 80, defaultHidden: true, cell: (s) => s.capacity },
];

const SLOT_BULK: BulkActionDef[] = [
  { name: 'activate', label: 'Activar', icon: bulkIcon(Eye), planVerb: 'Se activarán' },
  { name: 'deactivate', label: 'Desactivar', icon: bulkIcon(EyeOff), planVerb: 'Se desactivarán' },
  { name: 'delete', label: 'Eliminar', icon: bulkIcon(Trash2), danger: true, planVerb: 'Se eliminarán' },
];

const ACTIVE_OPTIONS = [
  { value: 'true', label: 'Activos' },
  { value: 'false', label: 'Inactivos' },
];

const IMPORT_HEADERS = [
  { key: 'tipo', required: true },
  { key: 'fecha', required: true },
  { key: 'inicio', required: true },
  { key: 'fin', required: true },
  { key: 'cupo', required: true },
  { key: 'lugar' },
  { key: 'titulo' },
];

function SlotsView({ onFormDirty }: { onFormDirty?: (dirty: boolean) => void }) {
  const qc = useQueryClient();
  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const sort = parseSort(get('orden'));
  const active = get('activo');
  const filters: Omit<AdminSlotsParams, 'page'> = {
    q: get('q') || undefined,
    type: get('tipo') || undefined,
    active: active === 'true' || active === 'false' ? active : undefined,
    from: get('desde') || undefined,
    to: get('hasta') || undefined,
    ordering: serializeSort(sort) || undefined,
  };
  const filterKey = JSON.stringify(filters);

  const { data, isLoading, isError, refetch } = useSlotsList({ page, ...filters });
  const rows = data?.results ?? [];
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, filterKey);
  const exporter = useSlotsExport();
  const bulk = useSlotsBulk();
  const update = useSlotUpdate();
  const isLg = useMediaQuery('(min-width: 1024px)');
  const del = useSlotDelete();
  const [bulkAction, setBulkAction] = useState<BulkActionDef | null>(null);
  const [deleteFor, setDeleteFor] = useState<AdminSlot | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  const onSort = (next: SortState) => set({ orden: serializeSort(next), page: null });
  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exporter.mutateAsync({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });

  const toggle = (s: AdminSlot) =>
    update.mutate({ id: s.id, is_active: !s.is_active }, {
      onSuccess: () => toast.success(s.is_active ? 'Horario desactivado.' : 'Horario activado.'),
      onError: (e) => toast.error(apiErrorMessage(e, 'No se pudo actualizar el horario.')),
    });
  const remove = (s: AdminSlot) =>
    del.mutate(s.id, {
      onSuccess: () => { toast.success('Horario eliminado.'); setDeleteFor(null); },
      onError: (e) => { toast.error(apiErrorMessage(e, 'No se pudo eliminar el horario.')); setDeleteFor(null); },
    });

  return (
    <>
      <Card title="Publicar disponibilidad" subtitle="Elija el tipo: recorrido individual o evento de clase abierta.">
        <SlotGenerator onDirty={onFormDirty} onDone={() => { void invalidateEntity(qc, SLOTS_ENTITY, [BOOKINGS_ENTITY]); }} />
      </Card>

      <Card
        title="Horarios publicados"
        subtitle="Active, desactive, elimine o cargue horarios desde un archivo."
        action={(
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setImportOpen(true)}>
              <Upload size={16} aria-hidden="true" /> Cargar horarios
            </Button>
            <ExportMenu filenamePrefix="horarios_visita" selectedCount={selection.count} fetch={fetchExport} />
          </div>
        )}
      >
        <DataTable<AdminSlot>
          tableId="booking-slots"
          caption="Horarios de visita publicados"
          columns={SLOT_COLUMNS}
          rows={rows}
          rowKey={(s) => s.id}
          rowLabel={(s) => `horario del ${fmtDate(s.date)} a las ${hhmm(s.start_time)}`}
          rowClassName={(s) => (s.is_active ? '' : 'opacity-60')}
          sort={sort}
          onSort={onSort}
          page={page}
          count={count}
          onPage={setPage}
          itemLabel="horarios"
          isLoading={isLoading}
          isError={isError}
          onRetry={() => refetch()}
          columnControls
          resizable
          pinFirstColumn
          selection={selection}
          rowActions={(s) => {
            const when = `el horario del ${fmtDate(s.date)} a las ${hhmm(s.start_time)}`;
            const toggling = update.isPending && update.variables?.id === s.id;
            const verb = s.is_active ? 'Desactivar' : 'Activar';
            return (
              <RowMoves
                isLg={isLg}
                busy={toggling}
                busyAct={toggling ? 'toggle' : undefined}
                menuLabel={`Más acciones para ${when}`}
                moves={[
                  { act: 'toggle', label: verb, ariaLabel: `${verb} ${when}`, Icon: s.is_active ? EyeOff : Eye,
                    tone: 'hover:bg-brand-50 hover:text-brand-600', run: () => toggle(s) },
                  { act: 'delete', label: 'Eliminar', ariaLabel: `Eliminar ${when}`, Icon: Trash2, danger: true,
                    tone: 'hover:bg-coral-50 hover:text-coral-600', run: () => setDeleteFor(s) },
                ]}
              />
            );
          }}
          toolbar={(
            <FilterBar
              search={{ placeholder: 'Evento o lugar…', label: 'Buscar horarios' }}
              tabs={{ paramKey: 'activo', options: ACTIVE_OPTIONS, allLabel: 'Todos', label: 'Filtrar por estado' }}
              selects={[{ key: 'tipo', label: 'Tipo de visita', options: VISIT_TYPE_OPTIONS, allLabel: 'Todos los tipos' }]}
              dateRange={{ idPrefix: 'horarios', label: 'Fecha del horario' }}
            />
          )}
          bulkBar={(
            <BulkActionBar
              count={selection.count}
              allMatching={selection.allMatching}
              allMatchingCount={count}
              onSelectAllMatching={selection.onSelectAllMatching}
              onClear={selection.onClear}
              itemLabel="horarios"
              gender="m"
              actions={SLOT_BULK}
              onAction={setBulkAction}
              busy={bulk.isPending}
              exportMenu={<ExportMenu label="Exportar seleccionados" filenamePrefix="horarios_visita" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
            />
          )}
          empty={{ icon: CalendarClock, title: 'Sin horarios', description: 'Genere disponibilidad con el formulario de arriba o cargue un archivo.' }}
        />
      </Card>

      <BulkConfirmDialog
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        action={bulkAction}
        entityLabel="horarios"
        gender="m"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={(r) => { if (r.ok) selection.onClear(); }}
      />

      <ConfirmDialog
        open={!!deleteFor}
        title="¿Eliminar horario?"
        confirmLabel="Eliminar"
        loading={del.isPending}
        onClose={() => setDeleteFor(null)}
        onConfirm={() => deleteFor && remove(deleteFor)}
        message={(
          <>
            Se eliminará este horario de forma permanente. Los horarios con reservas no pueden eliminarse: use{' '}
            <span className="font-semibold text-ink">Desactivar</span> para ocultarlos sin perder el historial.
          </>
        )}
      />

      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Cargar horarios de visita"
        entity={SLOTS_ENTITY}
        related={[BOOKINGS_ENTITY]}
        api={slotsImportApi}
        headers={IMPORT_HEADERS}
        templatePrefix="plantilla_horarios"
        description={(
          <>
            Una fila por horario: <strong>tipo</strong> (individual o puertas abiertas), <strong>fecha</strong> (DD/MM/AAAA),{' '}
            <strong>inicio</strong> y <strong>fin</strong> (HH:MM), <strong>cupo</strong>, <strong>lugar</strong> y, opcional,{' '}
            <strong>titulo</strong>. Un horario que ya existe (mismo tipo, fecha y horas) se actualiza; nunca se duplica.
          </>
        )}
      />
    </>
  );
}

// ── page ──────────────────────────────────────────────────
const VIEWS: { value: View; label: string }[] = [
  { value: 'reservas', label: 'Reservas' },
  { value: 'horarios', label: 'Horarios' },
];

/**
 * /admin/visitas — reservas and published horarios on the Data Ops contracts:
 * every filter, the sort, the page and the view live in the URL (`?vista=`),
 * DataTable v2 with column controls, selection + bulk actions, CSV / Excel /
 * PDF export and, for horarios, the file import.
 */
export default function AdminBookings() {
  const { get, set, params } = useUrlFilters();
  const view: View = get('vista') === 'horarios' ? 'horarios' : 'reservas';
  // «Publicar disponibilidad» half filled in: leaving the page or the tab asks first.
  const [slotFormDirty, setSlotFormDirty] = useState(false);
  const leave = useLeaveGuard(slotFormDirty);
  const [askView, setAskView] = useState<View | null>(null);
  // A view switch starts clean: the two lists do not share filters.
  const switchTo = (next: View, force = false) => {
    if (next === view) return;
    if (!force && slotFormDirty) { setAskView(next); return; }
    const cleared: Record<string, null | string> = {};
    params.forEach((_v, k) => { cleared[k] = null; });
    set({ ...cleared, vista: next === 'reservas' ? null : next });
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Visitas"
        subtitle="Reservas de visitas individuales hechas en el sitio, eventos de Puertas Abiertas (solo agenda interna, sin reserva en línea) y los horarios publicados."
        secondary={<PageHeaderSlot name="lista" />}
      />
      <TabStrip label="Vista" activeKey={view}>
        {VIEWS.map((t) => (
          <Tab key={t.value} selected={view === t.value} onClick={() => switchTo(t.value)}>
            {t.label}
          </Tab>
        ))}
      </TabStrip>
      {view === 'reservas' ? <BookingsView /> : <SlotsView onFormDirty={setSlotFormDirty} />}
      <ConfirmDialog
        open={!!leave.pending || !!askView}
        title="¿Descartar los cambios?"
        message="Tiene cambios sin guardar en «Publicar disponibilidad». Si sale ahora, se perderán."
        confirmLabel="Descartar cambios"
        cancelLabel="Seguir editando"
        onConfirm={() => {
          if (askView) { const next = askView; setAskView(null); switchTo(next, true); }
          else leave.leave();
        }}
        onClose={() => { setAskView(null); leave.stay(); }}
      />
    </div>
  );
}
