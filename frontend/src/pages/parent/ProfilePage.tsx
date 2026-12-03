import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useUrlFilters } from '@/hooks/useUrlFilters';
import { portalApi } from '@/services/api';
import { Coffee, QrCode, Users, ShieldCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { Save, Bell, Shield, Info } from 'lucide-react';
import { useSelectedChildStore } from '@/store/selectedChildStore';
import toast from 'react-hot-toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { useAuthStore, type User } from '@/store/authStore';
import { AvatarUpload } from '@/components/portal/AvatarUpload';
import { MyChildren } from '@/components/portal/MyChildren';
import { SecurityPanel } from '@/components/portal/SecurityPanel';
import { authApi } from '@/services/api';
import { PasswordHelp } from '@/components/portal/PasswordHelp';
import { NotifyEmailCard } from '@/components/portal/NotifyEmailCard';
import { phoneProblem } from '@/lib/validators';
import { apiFieldErrors } from '@/lib/apiErrors';
import { pluralWord } from '@/lib/plural';
import { gradeLine } from '@/components/portal/gradeLabel';

const ROLE_LABEL: Record<string, string> = {
  admin: 'Administrador', staff: 'Personal', student: 'Alumno', parent: 'Padre/Tutor',
};
/** What a family login is, in the family's words (A3, live check 2026-12-02):
 *  families sign in with the child's school account, so «Alumno» misled. */
const ACCOUNT_LABEL: Record<string, string> = {
  student: 'Correo escolar del alumno', parent: 'Padre, madre o tutor',
};

/** A value the school keeps: text, not a grey input that looks editable (D12). */
function ReadOnlyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="mt-0.5 break-words text-base text-ink">{value}</dd>
      {hint && <dd className="mt-0.5 text-xs text-subtle">{hint}</dd>}
    </div>
  );
}

/** «Mi perfil»: name, WhatsApp, notification prefs (password is admin-managed). */
type Tab = 'perfil' | 'hijos' | 'seguridad' | 'avisos' | 'privacidad';
const TABS: { key: Tab; label: string }[] = [
  { key: 'perfil', label: 'Perfil' },
  { key: 'hijos', label: 'Mis hijos' },
  { key: 'seguridad', label: 'Seguridad' },
  { key: 'avisos', label: 'Avisos' },
  { key: 'privacidad', label: 'Privacidad' },
];

export default function ProfilePage() {
  const { user, setUser } = useAuthStore();
  const { get, set } = useUrlFilters();
  const isFamily = user?.role === 'parent' || user?.role === 'student';
  // «Mis hijos» is for family accounts only (staff and admins have no children here).
  const tabs = isFamily ? TABS : TABS.filter((t) => t.key !== 'hijos');
  const tab = (tabs.some((t) => t.key === get('tab')) ? get('tab') : 'perfil') as Tab;
  // Bitácora 10 (14/10/2026): families cannot edit their profile; the school keeps it.
  // The server enforces the same rule on PATCH /accounts/me/ and the avatar upload.
  const locked = isFamily;
  const { data: dash } = useQuery({
    queryKey: ['dashboard'],
    queryFn: async () => (await portalApi.getDashboard()).data as import('@/types').DashboardData,
    enabled: isFamily,
    staleTime: 60_000,
  });
  const children = dash?.children ?? [];
  const setChildId = useSelectedChildStore((st) => st.setChildId);
  // Profile completeness (BACKLOG P1-F4): the fields the school actually needs.
  const checks = [
    { ok: !!user?.first_name && !!user?.last_name, label: 'Nombre completo' },
    { ok: !!user?.whatsapp, label: 'WhatsApp para avisos' },
    { ok: !!user?.notif_prefs, label: 'Preferencias de avisos revisadas' },
    ...(isFamily ? [{ ok: children.length > 0, label: pluralWord(children.length, 'Alumno vinculado', 'Alumnos vinculados') }] : []),
  ];
  const completeness = Math.round((checks.filter((c) => c.ok).length / checks.length) * 100);
  const [firstName, setFirstName] = useState(user?.first_name ?? '');
  const [lastName, setLastName] = useState(user?.last_name ?? '');
  const [whatsapp, setWhatsapp] = useState(user?.whatsapp ?? '');
  const [whatsappError, setWhatsappError] = useState('');
  const [emailOn, setEmailOn] = useState(user?.notif_prefs?.email_enabled ?? true);
  const [inAppOn, setInAppOn] = useState(user?.notif_prefs?.in_app_enabled ?? true);
  const [pushOn, setPushOn] = useState(user?.notif_prefs?.push_enabled ?? true);
  const [catCaf, setCatCaf] = useState(user?.notif_prefs?.cat_cafeteria ?? true);
  const [catPay, setCatPay] = useState(user?.notif_prefs?.cat_payment ?? true);
  const [catInfo, setCatInfo] = useState(user?.notif_prefs?.cat_info ?? true);

  const mutation = useMutation({
    mutationFn: () => authApi.updateMe({
      first_name: firstName.trim(),
      last_name: lastName.trim(),
      whatsapp: whatsapp.trim(),
    }),
    onSuccess: ({ data }) => {
      setUser(data as User);
      toast.success('Información actualizada correctamente.');
    },
    onError: (err) => {
      const fields = apiFieldErrors(err);
      if (fields.whatsapp) setWhatsappError(fields.whatsapp);
      toast.error(fields.whatsapp ? 'Revise el número de WhatsApp.' : 'No se pudo guardar. Intente de nuevo.');
    },
  });

  const prefsMutation = useMutation({
    mutationFn: async () => {
      const { data } = await authApi.updateNotifPrefs({
        email_enabled: emailOn,
        in_app_enabled: inAppOn,
        push_enabled: pushOn,
        cat_cafeteria: catCaf,
        cat_payment: catPay,
        cat_info: catInfo,
      });
      // Best-effort device subscribe/unsubscribe when the push preference flips.
      const { isPushSupported, enablePush, disablePush } = await import('@/services/push');
      if (isPushSupported()) {
        if (pushOn) await enablePush().catch(() => false);
        else await disablePush().catch(() => false);
      }
      return data;
    },
    onSuccess: async () => {
      const { data } = await authApi.me();
      setUser(data as User);
      toast.success('Preferencias de aviso guardadas.');
    },
    onError: () => toast.error('No se pudieron guardar las preferencias.'),
  });

  const dirty =
    firstName !== (user?.first_name ?? '') ||
    lastName !== (user?.last_name ?? '') ||
    whatsapp !== (user?.whatsapp ?? '');

  const prefsDirty =
    emailOn !== (user?.notif_prefs?.email_enabled ?? true) ||
    inAppOn !== (user?.notif_prefs?.in_app_enabled ?? true) ||
    pushOn !== (user?.notif_prefs?.push_enabled ?? true) ||
    catCaf !== (user?.notif_prefs?.cat_cafeteria ?? true) ||
    catPay !== (user?.notif_prefs?.cat_payment ?? true) ||
    catInfo !== (user?.notif_prefs?.cat_info ?? true);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (locked || !firstName.trim() || !lastName.trim()) return;
    // The number saved before the phone rule is sent back as it is.
    const problem = phoneProblem(whatsapp, user?.whatsapp ?? '');
    if (problem) { setWhatsappError(problem); return; }
    mutation.mutate();
  };

  return (
    <>
      <PageHeader title="Mi perfil" subtitle="Sus datos, su familia, su seguridad y sus avisos." />
      <div className="mx-auto max-w-2xl space-y-4">
        <div role="tablist" aria-label="Secciones" className="flex gap-1 overflow-x-auto rounded-md bg-cream-2 p-1">
          {tabs.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => set({ tab: t.key === 'perfil' ? null : t.key })}
              className={`min-h-[44px] flex-1 whitespace-nowrap rounded-sm px-3 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${tab === t.key ? 'bg-white text-ink shadow-card' : 'text-muted hover:text-ink'}`}>
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'perfil' && (<>
        {!locked && <Card>
          <div className="mb-3 flex items-center justify-between gap-3">
            <p className="text-sm font-semibold text-ink">Perfil completo al {completeness}%</p>
            <span className="text-xs text-subtle">{checks.filter((c) => c.ok).length} de {checks.length}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-cream-2" role="progressbar" aria-valuenow={completeness} aria-valuemin={0} aria-valuemax={100} aria-label="Perfil completo">
            <div className="h-full rounded-full bg-green transition-[width]" style={{ width: `${completeness}%` }} />
          </div>
          {completeness < 100 && (
            <ul className="mt-3 space-y-1 text-xs text-muted">
              {checks.filter((c) => !c.ok).map((c) => <li key={c.label}>· Falta: {c.label}</li>)}
            </ul>
          )}
        </Card>}
        <Card>
          {!locked && <div className="mb-5 border-b border-line pb-5"><AvatarUpload /></div>}
          {locked && (
            <p className="mb-4 flex items-start gap-2 rounded-sm bg-cream px-3 py-2.5 text-sm text-muted" role="note">
              <Info size={16} className="mt-0.5 shrink-0 text-subtle" aria-hidden="true" />
              <span>
                Sus datos los actualiza el colegio. ¿Algo está mal?{' '}
                <a href={`mailto:info@interlaken.com.mx?subject=${encodeURIComponent('Corrección de mis datos en el portal')}`} className="font-semibold text-purple hover:underline">Solicitar corrección</a>.
              </span>
            </p>
          )}
          {locked ? (
            <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              <ReadOnlyField label="Nombre" value={`${firstName} ${lastName}`.trim() || 'Sin registrar'} />
              <ReadOnlyField label="Correo" value={user?.email ?? ''} />
              <ReadOnlyField label="WhatsApp" value={whatsapp || 'Sin registrar'} hint="Se usa para avisos y recordatorios del colegio." />
              <ReadOnlyField label="Tipo de cuenta" value={ACCOUNT_LABEL[user?.role ?? ''] ?? ROLE_LABEL[user?.role ?? ''] ?? ''} />
            </dl>
          ) : (
          <form onSubmit={submit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="pf-email">Correo</label>
                <input id="pf-email" className="input-field min-h-[44px] bg-cream text-base" value={user?.email ?? ''} disabled />
              </div>
              <div>
                <label className="label" htmlFor="pf-role">Rol</label>
                <input id="pf-role" className="input-field min-h-[44px] bg-cream text-base" value={ROLE_LABEL[user?.role ?? ''] ?? user?.role ?? ''} disabled />
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="pf-first">Nombre</label>
                <input id="pf-first" className="input-field min-h-[44px] text-base" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
              </div>
              <div>
                <label className="label" htmlFor="pf-last">Apellidos</label>
                <input id="pf-last" className="input-field min-h-[44px] text-base" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
              </div>
            </div>
            <div>
              <label className="label" htmlFor="pf-wa">WhatsApp</label>
              <input id="pf-wa" type="tel" inputMode="tel" className="input-field min-h-[44px] text-base" value={whatsapp} onChange={(e) => { setWhatsapp(e.target.value); setWhatsappError(''); }} placeholder="Ej. 5512345678"
                aria-invalid={whatsappError ? true : undefined} aria-describedby={whatsappError ? 'pf-wa-error' : undefined} />
              {whatsappError && <p id="pf-wa-error" className="mt-1.5 text-xs text-coral-600">{whatsappError}</p>}
              <p className="mt-1 text-xs text-subtle">Se usa para avisos y recordatorios del colegio.</p>
            </div>
            <div className="flex justify-end pt-1">
              <Button type="submit" variant="primary" loading={mutation.isPending} disabled={!dirty || !firstName.trim() || !lastName.trim()} className="min-h-[44px]">
                <Save size={16} aria-hidden="true" /> Guardar cambios
              </Button>
            </div>
          </form>
          )}
        </Card>
        {isFamily && (
          <Card>
            <div className="mb-3 flex items-center gap-2">
              <Users size={20} className="text-purple" aria-hidden="true" />
              <h2 className="font-head text-base font-semibold text-ink">Mi familia</h2>
            </div>
            {children.length === 0 ? (
              <p className="text-sm text-muted">Aún no hay alumnos vinculados a esta cuenta. Solicite la vinculación al colegio.</p>
            ) : (
              <ul className="divide-y divide-cream">
                {children.map((c) => (
                  <li key={c.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="text-sm font-medium text-ink">{c.name}</p>
                      <p className="text-xs text-subtle">{[gradeLine(c.grade, c.group), `Matrícula ${c.student_id}`].filter(Boolean).join(' · ')}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Link to={`/portal/cafeteria?hijo=${c.id}`} aria-label={`Ver cafetería de ${c.name}`} className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm bg-purple-light px-3 text-sm font-semibold text-purple hover:bg-purple-xlight"><Coffee size={16} aria-hidden="true" /> Ver cafetería</Link>
                      {/* The credential follows the shared child selection: pick this child first. */}
                      <Link to="/portal/credencial" onClick={() => setChildId(c.id)} aria-label={`Ver credencial de ${c.name}`} className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm bg-purple-light px-3 text-sm font-semibold text-purple hover:bg-purple-xlight"><QrCode size={16} aria-hidden="true" /> Ver credencial</Link>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-subtle">¿Un dato incorrecto? <a href={`mailto:${'info@interlaken.com.mx'}?subject=${encodeURIComponent('Corrección de datos del alumno')}`} className="font-semibold text-purple hover:underline">Solicitar corrección</a>.</p>
          </Card>
        )}
        </>)}

        {tab === 'seguridad' && (<>
        <Card>
          <PasswordHelp email={user?.email} />
        </Card>
        <SecurityPanel />
        <Card>
          <div className="mb-3 flex items-center gap-2">
            <ShieldCheck size={20} className="text-purple" aria-hidden="true" />
            <h2 className="font-head text-base font-semibold text-ink">Sesión</h2>
          </div>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Último acceso</dt><dd className="mt-0.5 text-ink">{user?.last_login ? new Date(user.last_login).toLocaleString('es-MX') : 'Esta sesión'}</dd></div>
            <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Acceso con Google</dt><dd className="mt-0.5 text-ink">{user?.has_usable_password === false ? 'Sí (sin contraseña local)' : 'Contraseña asignada por el colegio'}</dd></div>
          </dl>
        </Card>
        </>)}

        {tab === 'avisos' && (<>
        <NotifyEmailCard accountEmail={user?.email} />
        <Card>
          <div className="mb-3 flex items-center gap-2">
            <Bell size={20} className="text-purple" aria-hidden="true" />
            <h2 className="font-head text-base font-semibold text-ink">Avisos</h2>
          </div>
          <p className="mb-4 text-sm text-muted">Elija cómo recibir compras de cafetería, saldos bajos y comunicados.</p>
          <div className="space-y-3">
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>Correo electrónico</span>
              <input type="checkbox" className="h-5 w-5" checked={emailOn} onChange={(e) => setEmailOn(e.target.checked)} />
            </label>
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>En la aplicación</span>
              <input type="checkbox" className="h-5 w-5" checked={inAppOn} onChange={(e) => setInAppOn(e.target.checked)} />
            </label>
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>Notificaciones push (si están activadas en este dispositivo)</span>
              <input type="checkbox" className="h-5 w-5" checked={pushOn} onChange={(e) => setPushOn(e.target.checked)} />
            </label>
          </div>
          <p className="mb-2 mt-5 text-xs font-bold uppercase tracking-wide text-subtle">Qué avisos recibir</p>
          <div className="space-y-3">
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>Cafetería (compras, recargas, saldo)</span>
              <input type="checkbox" className="h-5 w-5" checked={catCaf} onChange={(e) => setCatCaf(e.target.checked)} />
            </label>
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>Pagos en línea</span>
              <input type="checkbox" className="h-5 w-5" checked={catPay} onChange={(e) => setCatPay(e.target.checked)} />
            </label>
            <label className="flex min-h-[44px] items-center justify-between gap-3 text-sm text-ink">
              <span>Comunicados y avisos del colegio</span>
              <input type="checkbox" className="h-5 w-5" checked={catInfo} onChange={(e) => setCatInfo(e.target.checked)} />
            </label>
            <p className="text-xs text-subtle">Las alertas urgentes (emergencias, saldo muy bajo) siempre se envían.</p>
          </div>
          <div className="mt-4 flex justify-end">
            <Button type="button" variant="primary" loading={prefsMutation.isPending} disabled={!prefsDirty} onClick={() => prefsMutation.mutate()} className="min-h-[44px]">
              Guardar avisos
            </Button>
          </div>
        </Card>
        </>)}

        {tab === 'hijos' && isFamily && <MyChildren />}

        {tab === 'privacidad' && (
        <Card>
          <div className="mb-3 flex items-center gap-2">
            <Shield size={20} className="text-purple" aria-hidden="true" />
            <h2 className="font-head text-base font-semibold text-ink">Privacidad y sus datos</h2>
          </div>
          <p className="mb-4 text-sm text-muted">
            Revise sus autorizaciones, descargue sus datos o pida al colegio que los consulte,
            corrija, elimine o deje de usarlos.
          </p>
          <Link
            to="/portal/privacidad"
            className="inline-flex min-h-[44px] items-center text-sm font-semibold text-purple hover:underline"
          >
            Abrir Privacidad
          </Link>
        </Card>
        )}
      </div>
    </>
  );
}
