import { Fragment, useEffect, useState } from 'react';
import { TabStrip } from '@/components/ui/TabStrip';
import { useLocation, useNavigate, useParams, Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import StudentCard from '@/components/portal/StudentCard';
import { cafeteriaApi } from '@/services/api';
import type { CafeteriaCard } from '@/types';
import { Printer } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, ArrowLeft, Coffee, Pencil, ShieldCheck, ShieldOff } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { ErrorState } from '@/components/ui/ErrorState';
import { RecordNotFound } from '@/components/admin/RecordNotFound';
import { apiErrorStatus } from '@/lib/apiErrors';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { PageHeader } from '@/components/layout/PageHeader';
import { StudentGuardians } from '@/components/admin/StudentGuardians';
import { RestrictedAction } from '@/components/admin/RestrictedAction';
import { StudentFamily } from '@/components/admin/families/StudentFamily';
import { StudentFormModal } from '@/components/admin/StudentFormModal';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { ARCHIVE_ACTION, DELETE_ACTION, RESTORE_ACTION, removalPlanNote } from '@/components/admin/studentActions';
import { AuditTimeline } from '@/components/admin/AuditTimeline';
import { Badge } from '@/components/ui/Badge';
import { STUDENT_STATUS } from '@/lib/studentStatus';
import { studentDetailKey } from '@/hooks/queries/studentKeys';
import { useStudentsBulk } from '@/hooks/queries/students';
import { areasOf, isAdmin } from '@/lib/areas';
import { ConsoleAccessCell, GrantConsoleAccessModal, RemoveConsoleAccessDialog, type ConsolePerson } from '@/components/admin/ConsoleAccess';
import { consoleAction } from '@/lib/people';
import { StudentFichaDownload } from '@/components/admin/FichaDownloads';
import { useAuthStore } from '@/store/authStore';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { portalApi } from '@/services/api';
import type { BulkActionDef } from '@/services/api';
import type { StudentProfile } from '@/types';

/**
 * /admin/alumnos/:studentId — student file: identity, guardians, family
 * (hermanos), the cafetería shortcut and the Historial of changes, with Archivar / Restaurar and (admins)
 * Eliminar. (The app does not bill tuition, so there is no ledger.)
 *
 * /admin/personal/:studentId — the same file for a staff cafetería account
 * (2026-11-25): code and puesto instead of matrícula and grade, no guardians
 * or family, and its console access (admins give or take it away here).
 */
/** Full page at /admin/alumnos/:id, or embedded as the right pane of the 2xl two-pane roster (BACKLOG P1-B10). */
export default function AdminStudentDetail({ id, embedded = false, onDeleted }: { id?: number; embedded?: boolean; onDeleted?: () => void } = {}) {
  const params = useParams();
  const { pathname } = useLocation();
  const studentId = id ?? params.studentId;
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: studentDetailKey(studentId ?? ''),
    queryFn: async () => (await portalApi.getStudent(Number(studentId))).data as StudentProfile,
    enabled: !!studentId,
  });
  // Back to the list the person belongs to (the route says it until the file loads).
  const staff = data ? data.tipo === 'personal' : pathname.startsWith('/admin/personal');
  const list = staff ? { to: '/admin/personal', label: 'Personal' } : { to: '/admin/alumnos', label: 'Alumnos' };
  // Older links (audit, families, admissions) open everyone at /admin/alumnos/:id.
  // Once the file says who it is, move to its own list's address, so the
  // breadcrumb and the highlighted menu entry match («Personal» or «Alumnos»).
  const navigate = useNavigate();
  useEffect(() => {
    if (embedded || !data || !params.studentId) return;
    if (!pathname.startsWith(`${list.to}/`)) navigate(`${list.to}/${data.id}`, { replace: true });
  }, [embedded, data, params.studentId, pathname, list.to, navigate]);

  return (
    <>
      {!embedded && (
        <Link to={list.to} className="mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
          <ArrowLeft className="h-4 w-4" /> {list.label}
        </Link>
      )}

      {isLoading ? (
        <LoadingSpinner />
      ) : isError && apiErrorStatus(error) === 404 ? (
        <RecordNotFound backTo={embedded ? undefined : list.to} backLabel={`Volver a ${list.label}`} />
      ) : isError || !data ? (
        <ErrorState onRetry={() => refetch()} />
      ) : (
        <StudentDetailBody student={data} onDeleted={onDeleted} />
      )}
    </>
  );
}

/** Staff view of the digital credencial (BACKLOG P1-A9): preview + print. */
function CredencialCard({ studentId }: { studentId: number }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin-student-card', studentId],
    queryFn: async () => (await cafeteriaApi.getStudentCard(studentId)).data as CafeteriaCard[],
  });
  const card = data?.[0];
  return (
    <Card title="Credencial de cafetería" action={card ? (
      <button type="button" className="btn-outline print:hidden" onClick={() => window.print()}>
        <Printer size={16} aria-hidden="true" /> Imprimir
      </button>
    ) : undefined}>
      {isLoading ? <LoadingSpinner /> : isError || !card ? <ErrorState onRetry={() => refetch()} /> : (
        <div className="print-only-card">
          <StudentCard card={card} />
          {!card.linked && (
            <p className="mt-3 text-xs text-coral-600">Sin vínculo con Loyverse: el código mostrado es la matrícula. {card.student.tipo === 'personal' ? 'Vincule la cuenta' : 'Vincule al alumno'} desde Cafetería para que el POS lo reconozca.</p>
          )}
        </div>
      )}
    </Card>
  );
}

type Tab = 'datos' | 'tutores' | 'familia' | 'cafeteria' | 'historial';
// `short` keeps the five tabs on one phone-width row (the strip scrolls if it must).
const TABS: { key: Tab; label: string; short?: string }[] = [
  { key: 'datos', label: 'Datos' },
  { key: 'tutores', label: 'Tutores' },
  { key: 'familia', label: 'Familia' },
  { key: 'cafeteria', label: 'Cafetería y credencial', short: 'Cafetería' },
  { key: 'historial', label: 'Historial' },
];
// A staff member has no guardians and never joins a family (accounts/people.py).
const STAFF_TABS = TABS.filter((t) => t.key !== 'tutores' && t.key !== 'familia');

/** Destructive: red text on white with a red edge, filled red on hover. */
const DANGER =
  'btn-outline w-full border-coral-600 bg-white text-coral-700 hover:border-coral-700 hover:bg-coral-700 hover:text-white sm:w-auto';

/** Who changed this file and when (Auditoría rows for the file and its login). */
function StudentHistory({ studentId }: { studentId: number }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: [...studentDetailKey(studentId), 'history'],
    queryFn: async () => (await portalApi.getStudentHistory(studentId)).data,
  });
  return (
    <Card title="Historial de cambios">
      {isLoading ? <LoadingSpinner /> : isError || !data ? <ErrorState onRetry={() => refetch()} /> : (
        <AuditTimeline entries={data} empty="Este expediente no tiene cambios registrados todavía." />
      )}
    </Card>
  );
}

const isBlank = (value?: string | number | null) => value === null || value === undefined || String(value).trim() === '';

/**
 * A blank the school should fill (C34): «Falta» and an «Agregar» that opens
 * the edit form, instead of a bare «—» like any optional blank.
 */
function Missing({ what, onAdd }: { what: string; onAdd: () => void }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge variant="warning">Falta</Badge>
      <button type="button" onClick={onAdd} className="min-h-[44px] text-sm font-semibold text-purple underline underline-offset-2 hover:text-purple-mid sm:min-h-0">
        Agregar<span className="sr-only"> {what}</span>
      </button>
    </span>
  );
}

/** A labelled value; `onAdd` turns a blank into «Falta · Agregar». */
function Field({ label, value, onAdd }: { label: string; value?: string | number | null; onAdd?: () => void }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">{label}</dt>
      <dd className="mt-1 text-sm font-medium text-ink break-words">
        {!isBlank(value) ? value : onAdd ? <Missing what={label.toLowerCase()} onAdd={onAdd} /> : '—'}
      </dd>
    </div>
  );
}

/** An address that wraps only after «@» or a dot, never mid-word (C17). */
function EmailText({ email }: { email: string }) {
  // Break points: before «@», after each dot (no regex lookbehind: older iPad Safari lacks it).
  const parts: string[] = [];
  let cur = '';
  for (const ch of email) {
    if (ch === '@' && cur) { parts.push(cur); cur = ''; }
    cur += ch;
    if (ch === '.') { parts.push(cur); cur = ''; }
  }
  if (cur) parts.push(cur);
  // Plain text nodes between the <wbr>s: the address still reads (and copies) as one.
  return <>{parts.map((p, i) => <Fragment key={i}>{i > 0 && <wbr />}{p}</Fragment>)}</>;
}

function StudentDetailBody({ student, onDeleted }: { student: StudentProfile; onDeleted?: () => void }) {
  const [editOpen, setEditOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('datos');
  const [confirming, setConfirming] = useState<BulkActionDef | null>(null);
  const me = useAuthStore((s) => s.user);
  const canDelete = isAdmin(me);
  // The ficha download is an Admisiones endpoint: admins and staff with that area.
  const canFicha = !!student.registration && (isAdmin(me) || areasOf(me).has('admisiones'));
  const bulk = useStudentsBulk();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const archived = !!student.archived_at;
  const staff = student.tipo === 'personal';
  const tabs = staff ? STAFF_TABS : TABS;
  const [granting, setGranting] = useState<ConsolePerson | null>(null);
  const [removing, setRemoving] = useState<ConsolePerson | null>(null);
  const person: ConsolePerson = { userId: student.user.id, name: student.user.full_name, email: student.user.email };
  // Admins decide who uses the console (the API refuses everyone else).
  const consoleKind = staff && canDelete && !archived ? consoleAction(student.user) : null;
  const refreshFile = () => qc.invalidateQueries({ queryKey: studentDetailKey(student.id) });
  // C34: a student's missing emergency contact and blood type ask to be filled
  // (staff accounts and masked medical data never do).
  const prompt = !staff && !student.medical_masked;
  const allergiesOn = useSiteSettings().cafeteria_shows_allergies === true;
  const noEmergency = isBlank(student.emergency_name) && isBlank(student.emergency_phone) && isBlank(student.emergency_rel);
  const openEdit = () => setEditOpen(true);
  const ArchiveIcon = ARCHIVE_ACTION.icon!;
  const RestoreIcon = RESTORE_ACTION.icon!;
  const DeleteIcon = DELETE_ACTION.icon!;
  return (
    <>
      <StudentFormModal open={editOpen} onClose={() => setEditOpen(false)} student={student} />
      <GrantConsoleAccessModal person={granting} onClose={() => setGranting(null)} onDone={refreshFile} />
      <RemoveConsoleAccessDialog person={removing} onClose={() => setRemoving(null)} onDone={refreshFile} />
      <BulkConfirmDialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        action={confirming}
        payload={confirming?.payload}
        entityLabel={staff ? 'personas' : 'alumnos'}
        gender={staff ? 'f' : 'm'}
        ids={[student.id]}
        subject={student.user.full_name}
        execute={(body) => bulk.mutateAsync(body)}
        renderPlan={removalPlanNote(confirming)}
        onDone={(r) => {
          if (r.outcomes?.erased) {
            // The file is gone: leave the page (or close the two-pane panel).
            toast.success(staff ? 'Persona eliminada.' : 'Alumno eliminado.');
            setConfirming(null);
            if (onDeleted) onDeleted();
            else navigate(staff ? '/admin/personal' : '/admin/alumnos');
            return;
          }
          void refreshFile();
        }}
      />
      <PageHeader
        title={student.user.full_name}
        subtitle={staff
          ? `Código ${student.student_id} · ${student.puesto_label || 'Sin asignar'}`
          : `Matrícula ${student.student_id} · ${student.grade}${student.group ? ` ${student.group}` : ''}`}
        actions={(
          <>
            {/* C17: one main action, the everyday ones next to it, and the
                destructive one set apart at the end in red, never beside
                Archivar as an equal. */}
            <button type="button" className="btn-primary" onClick={() => setEditOpen(true)}>
              <Pencil size={16} aria-hidden="true" /> Editar
            </button>
            <Link to={`/admin/cafeteria/${student.id}`} className="btn-outline">
              <Coffee size={16} aria-hidden="true" /> Cafetería
            </Link>
            {canFicha && <StudentFichaDownload registrationId={student.registration!} />}
            {/* An archived file offers Restaurar in its banner, next to the explanation. */}
            {!archived && (
              <button type="button" className="btn-outline" onClick={() => setConfirming(ARCHIVE_ACTION)}>
                <ArchiveIcon size={16} aria-hidden="true" /> {ARCHIVE_ACTION.label}
              </button>
            )}
            <div data-testid="danger-zone" className="flex max-sm:mt-1 max-sm:basis-full max-sm:border-t max-sm:border-line max-sm:pt-3 sm:ml-2 sm:border-l sm:border-line sm:pl-4">
              {canDelete ? (
                <button type="button" className={DANGER} onClick={() => setConfirming(DELETE_ACTION)}>
                  <DeleteIcon size={16} aria-hidden="true" /> Eliminar
                </button>
              ) : (
                <RestrictedAction reason="Solo administradores" className={DANGER}>
                  <DeleteIcon size={16} aria-hidden="true" /> Eliminar
                </RestrictedAction>
              )}
            </div>
          </>
        )}
      />

      {archived && (
        <div role="status" className="mb-4 flex flex-col gap-3 rounded-md bg-cream-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-start gap-2.5 text-sm text-ink">
            <Archive className="mt-0.5 h-5 w-5 shrink-0 text-muted" aria-hidden="true" />
            <span>
              <strong>Archivado el {new Date(student.archived_at!).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}.</strong>{' '}
              No aparece en las listas ni puede entrar al portal; su historial y su saldo se conservan.
            </span>
          </p>
          <button type="button" className="btn-outline min-h-[44px] shrink-0 sm:min-h-[40px]" onClick={() => setConfirming(RESTORE_ACTION)}>
            <RestoreIcon size={16} aria-hidden="true" /> Restaurar
          </button>
        </div>
      )}

      {/* One row that scrolls with a cue, the chosen tab in view (A7: «Histo…» was cut on phones). */}
      <TabStrip label="Secciones del expediente" activeKey={tab} className="mb-4" listClassName="gap-1 rounded-md bg-cream-2 p-1">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)} aria-label={t.label}
            className={`min-h-[44px] whitespace-nowrap rounded-sm px-3 text-sm font-semibold transition-colors sm:min-h-[40px] sm:px-4 ${tab === t.key ? 'bg-white text-ink shadow-card' : 'text-muted hover:text-ink'}`}>
            {t.short ? <><span className="sm:hidden">{t.short}</span><span className="hidden sm:inline">{t.label}</span></> : t.label}
          </button>
        ))}
      </TabStrip>

      {tab === 'datos' && (<>
      <Card title={staff ? 'Datos del personal' : 'Datos del alumno'}>
        <dl className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">{staff ? 'Código' : 'Matrícula'}</dt>
            <dd className="mt-1 text-sm font-medium text-ink">{student.student_id || '—'}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Código Loyverse</dt>
            <dd className="mt-1 font-mono text-sm font-medium text-ink">{student.loyverse_code || student.student_id || '—'}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">{staff ? 'Puesto' : 'Grado y grupo'}</dt>
            <dd className="mt-1 text-sm font-medium text-ink">
              {staff ? student.puesto_label || 'Sin asignar' : <>{student.grade}{student.group ? ` · ${student.group}` : ''}</>}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Correo</dt>
            <dd className="mt-1 text-sm font-medium text-ink">
              {student.user.email ? <EmailText email={student.user.email} /> : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Ingreso</dt>
            <dd className="mt-1 text-sm font-medium text-ink">{student.enrollment_date || '—'}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Estado</dt>
            <dd className="mt-1"><Badge variant={STUDENT_STATUS[student.status ?? 'active']?.variant ?? 'neutral'}>{STUDENT_STATUS[student.status ?? 'active']?.label ?? 'Activo'}</Badge></dd>
          </div>
        </dl>
      </Card>

      {staff && (
        // Who of the staff uses the console, on this same login (2026-11-25).
        <Card title="Acceso a la consola" className="mt-6" action={consoleKind === 'grant' ? (
          <button type="button" className="btn-outline" onClick={() => setGranting(person)}>
            <ShieldCheck size={16} aria-hidden="true" /> Dar acceso a la consola
          </button>
        ) : consoleKind === 'remove' ? (
          <button type="button" className="btn-outline" onClick={() => setRemoving(person)}>
            <ShieldOff size={16} aria-hidden="true" /> Quitar acceso a la consola
          </button>
        ) : undefined}>
          <ConsoleAccessCell user={student.user} />
          <p className="mt-2 text-xs text-subtle">
            {student.user.role === 'student'
              ? 'Entra al portal solo a «Mi cafetería». Con acceso a la consola usa la misma cuenta y conserva su saldo.'
              : student.user.role === 'staff'
                ? 'Entra a la consola con su correo y conserva «Mi cafetería». Puesto y áreas se cambian en Usuarios.'
                : student.user.role === 'admin'
                  ? 'Administrador: usa toda la consola y conserva «Mi cafetería».'
                  : 'Su cuenta es de familia (tiene hijos en el colegio): no puede usar la consola con ella.'}
          </p>
        </Card>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card title="Datos personales">
          <dl className="grid gap-4 sm:grid-cols-2">
            <Field label="Fecha de nacimiento" value={student.birth_date} />
            <Field label="Edad" value={student.age != null ? `${student.age} años` : null} />
            <Field label="CURP" value={student.curp} />
          </dl>
        </Card>
        <Card title="Contacto de emergencia">
          {prompt && noEmergency ? (
            // Nothing at all: one clear line instead of three bare «—».
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <Badge variant="warning">Falta</Badge>
              <span className="text-ink">Sin contacto de emergencia.</span>
              <button type="button" onClick={openEdit} className="min-h-[44px] font-semibold text-purple underline underline-offset-2 hover:text-purple-mid sm:min-h-0">
                Agregar contacto de emergencia
              </button>
            </div>
          ) : (
            <dl className="grid gap-4 sm:grid-cols-3">
              <Field label="Nombre" value={student.emergency_name} onAdd={prompt ? openEdit : undefined} />
              <Field label="Teléfono" value={student.emergency_phone} onAdd={prompt ? openEdit : undefined} />
              <Field label="Parentesco" value={student.emergency_rel} />
            </dl>
          )}
        </Card>
        <Card title="Datos médicos (confidencial)" className="lg:col-span-2 border-coral/30">
          <dl className="grid gap-4 sm:grid-cols-3">
            <Field label="Tipo de sangre" value={student.blood_type} onAdd={prompt ? openEdit : undefined} />
            {/* Allergies are asked for only while the school has «Alergias en la
                cafetería» on (Ajustes); off on purpose, a blank stays a plain «—». */}
            <Field label="Alergias" value={student.allergies} onAdd={prompt && allergiesOn ? openEdit : undefined} />
            <Field label="Notas médicas" value={student.medical_notes} />
          </dl>
        </Card>
      </div>
      </>)}

      {tab === 'tutores' && <StudentGuardians studentId={student.id} />}

      {tab === 'familia' && <StudentFamily studentId={student.id} />}

      {tab === 'historial' && <StudentHistory studentId={student.id} />}

      {tab === 'cafeteria' && (
        <div className="space-y-6">
          <CredencialCard studentId={student.id} />
          <Link to={`/admin/cafeteria/${student.id}`} className="btn-outline"><Coffee size={16} aria-hidden="true" /> Abrir saldo y movimientos</Link>
        </div>
      )}
    </>
  );
}
