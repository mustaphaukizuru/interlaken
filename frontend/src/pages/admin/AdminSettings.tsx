import { lazy, Suspense, useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AdmissionTemplatesCard } from '@/components/admin/AdmissionTemplatesCard';
import { AdmissionsPublicStartCard } from '@/components/admin/AdmissionsPublicStartCard';
import { SchoolCycleCard } from '@/components/admin/SchoolCycleCard';
import { CredentialPhotosCard } from '@/components/admin/CredentialPhotosCard';
import { CafeteriaAllergiesCard } from '@/components/admin/CafeteriaAllergiesCard';
import { BillingEmailsCard } from '@/components/admin/BillingEmailsCard';
import { EnrolledNoticeEmailsCard } from '@/components/admin/EnrolledNoticeEmailsCard';
import toast from 'react-hot-toast';
import {
  Save, Phone, Mail, MapPin, MessageCircle,
} from 'lucide-react';
import { Facebook, Instagram, Youtube } from '@/components/icons/brand-icons';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { PageHeader } from '@/components/layout/PageHeader';
import { contentApi } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';
import { phoneProblem } from '@/lib/validators';
import { socialEntries } from '@/lib/siteContact';
import type { SiteSettings } from '@/types/content';

// On demand: keeps the Expediente modules out of this route's preload list,
// which lives in the entry chunk every public visitor downloads.
const CaseTemplatesCard = lazy(() => import('@/components/admin/admissions/CaseTemplatesCard'));

type SettingsForm = Omit<SiteSettings, 'updated_at' | 'menu'>;
type SepRow = NonNullable<SiteSettings['sep_incorporations']>[number];
type FieldErrors = Partial<Record<keyof SettingsForm, string>>;

const EMPTY: SettingsForm = {
  phone_display: '', phone_e164: '', whatsapp_number: '', contact_email: '',
  address: '', maps_url: '', office_hours: '', video_url: '', hero_video_url: '',
  facebook_url: '', instagram_url: '', youtube_url: '', sep_incorporations: [],
};

const FORM_KEYS = Object.keys(EMPTY) as (keyof SettingsForm)[];

/** First DRF field message per known settings key (shared mapper); ignores unknown keys. */
function settingsFieldErrors(err: unknown): FieldErrors {
  const all = apiFieldErrors(err);
  const out: FieldErrors = {};
  for (const key of FORM_KEYS) if (all[key]) out[key] = all[key];
  return out;
}

const SOCIAL_ICONS = {
  facebook: Facebook,
  instagram: Instagram,
  youtube: Youtube,
} as const;

const FIELD = 'min-h-[44px] text-base';

/** Live mock of public chrome driven by the form values (no invented fields). */
function SiteChromePreview({ form }: { form: SettingsForm }) {
  const socials = socialEntries(form);
  const hasPreheader =
    socials.length > 0 || Boolean(form.phone_display) || Boolean(form.contact_email);

  return (
    <Card
      title="Vista previa del sitio"
      subtitle="Así verán las familias el contacto y las redes en el sitio público."
    >
      <div className="overflow-hidden rounded-md bg-cream">
        {/* Preheader + accent (escritorio) */}
        <p className="px-3 pt-3 text-[11px] font-semibold uppercase tracking-wide text-subtle">
          Barra superior
        </p>
        {hasPreheader ? (
          <div className="mx-3 mt-1.5 rounded-sm bg-brand-800 px-3 py-2 text-[11px] text-white">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {socials.length > 0 ? socials.map(({ key, label }) => {
                  const Icon = SOCIAL_ICONS[key];
                  return (
                    <span
                      key={key}
                      title={label}
                      className="flex h-6 w-6 items-center justify-center rounded-sm bg-white/10 text-white/85"
                    >
                      <Icon className="h-3 w-3" aria-hidden="true" />
                    </span>
                  );
                }) : (
                  <span className="text-white/50">Sin redes configuradas</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 text-white/90">
                {form.phone_display && (
                  <span className="inline-flex items-center gap-1">
                    <Phone className="h-3 w-3" aria-hidden="true" />
                    {form.phone_display}
                  </span>
                )}
                {form.contact_email && (
                  <span className="inline-flex max-w-[180px] items-center gap-1 truncate">
                    <Mail className="h-3 w-3 shrink-0" aria-hidden="true" />
                    {form.contact_email}
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <p className="mx-3 mt-1.5 text-xs text-muted">
            Configure teléfono, correo o redes para mostrar la barra superior.
          </p>
        )}
        <div className="accent-bar mx-3 mt-2 rounded-full" aria-hidden="true" />

        {/* Contact strip / footer bits */}
        <p className="px-3 pt-4 text-[11px] font-semibold uppercase tracking-wide text-subtle">
          Pie de contacto
        </p>
        <div className="mx-3 mt-1.5 mb-3 rounded-sm bg-dark px-3 py-3 text-xs text-white/70">
          <ul className="space-y-2">
            {form.phone_display ? (
              <li className="flex items-start gap-2">
                <Phone className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{form.phone_display}</span>
              </li>
            ) : null}
            {form.contact_email ? (
              <li className="flex items-start gap-2">
                <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="break-all">{form.contact_email}</span>
              </li>
            ) : null}
            {form.address ? (
              <li className="flex items-start gap-2">
                <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{form.address}</span>
              </li>
            ) : null}
            {form.office_hours ? (
              <li className="text-white/50">{form.office_hours}</li>
            ) : null}
            {!form.phone_display && !form.contact_email && !form.address && (
              <li className="text-white/45">Sin datos de contacto aún.</li>
            )}
          </ul>
          {socials.length > 0 && (
            <div className="mt-3 flex items-center gap-2 border-t border-white/10 pt-3">
              {socials.map(({ key, label }) => {
                const Icon = SOCIAL_ICONS[key];
                return (
                  <span
                    key={key}
                    title={label}
                    className="flex h-8 w-8 items-center justify-center rounded-sm bg-white/5 text-white/70"
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {/* WhatsApp float mock */}
        <div className="relative mx-3 mb-3 h-20 overflow-hidden rounded-sm border border-dashed border-line bg-white">
          <p className="absolute left-3 top-2 text-[11px] font-semibold uppercase tracking-wide text-subtle">
            Botón de WhatsApp
          </p>
          {form.whatsapp_number ? (
            <div
              className="absolute bottom-3 right-3 flex h-12 w-12 items-center justify-center rounded-md bg-green-600 text-white shadow-green"
              title={`wa.me/${form.whatsapp_number.replace(/\D/g, '')}`}
              aria-label="Vista previa del botón de WhatsApp"
            >
              <MessageCircle className="h-6 w-6" aria-hidden="true" />
            </div>
          ) : (
            <p className="absolute inset-x-3 bottom-3 text-xs text-muted">
              Sin número de WhatsApp: el botón flotante no se muestra.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

export default function AdminSettings() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin-site-settings'],
    queryFn: async () => (await contentApi.adminGetSettings()).data as SettingsForm,
  });
  // The form is derived during render: loaded server values overlaid with the
  // admin's edits — replaces the old state-sync effect, and a background
  // refetch can no longer clobber in-progress edits.
  const [edits, setEdits] = useState<Partial<SettingsForm>>({});
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const form: SettingsForm = { ...EMPTY, ...data, ...edits };
  const dirty = Object.keys(edits).length > 0;
  // Saving sends the WHOLE form: before the real settings arrive (or when the
  // load failed) it is only the EMPTY defaults, and a save would blank the
  // public phone, email, address and social links.
  const loaded = data !== undefined;

  // Leaving the page (tab close, reload) with pending edits would discard them
  // silently; the browser asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const sepRows: SepRow[] = form.sep_incorporations ?? [];
  const setSep = (rows: SepRow[]) => setEdits((f) => ({ ...f, sep_incorporations: rows }));
  const set = (k: keyof SettingsForm, v: string) => {
    setEdits((f) => ({ ...f, [k]: v }));
    setFieldErrors((prev) => (prev[k] ? { ...prev, [k]: undefined } : prev));
  };

  const save = useMutation({
    mutationFn: () => {
      if (!loaded) return Promise.reject(new Error('settings-not-loaded'));
      // The dialled and the WhatsApp numbers follow the site's phone rule; a value
      // saved before it is sent back as it is (the whole form is sent).
      const phoneErrors: FieldErrors = {};
      for (const key of ['phone_e164', 'whatsapp_number'] as const) {
        const problem = phoneProblem(form[key] ?? '', data?.[key]);
        if (problem) phoneErrors[key] = problem;
      }
      if (Object.keys(phoneErrors).length > 0) {
        setFieldErrors(phoneErrors);
        return Promise.reject(new Error('settings-invalid'));
      }
      setFieldErrors({});
      // Fields owned by other screens (menu → /admin/navegacion, school_year →
      // /admin/nuevo-ciclo) are never sent: PATCHing the fetched snapshot
      // silently reverted whatever was saved there in the meantime.
      const payload = Object.fromEntries(
        Object.entries(form).filter(([k]) => !['menu', 'school_year', 'updated_at'].includes(k)),
      ) as Partial<SettingsForm>;
      return contentApi.adminUpdateSettings(payload);
    },
    onSuccess: (res) => {
      // The saved values become the new baseline: no stale "Cambios sin
      // guardar" banner, no leave warning for edits that already landed.
      const saved = res?.data as Partial<SettingsForm> | undefined;
      if (saved && typeof saved === 'object') {
        qc.setQueryData<SettingsForm>(['admin-site-settings'], (prev) => ({ ...EMPTY, ...prev, ...saved }));
      }
      setEdits({});
      qc.invalidateQueries({ queryKey: ['admin-site-settings'] });
      qc.invalidateQueries({ queryKey: ['site-settings'] });
      toast.success('Ajustes guardados. El sitio público se actualizará.');
    },
    onError: (err: unknown) => {
      if (err instanceof Error && err.message === 'settings-not-loaded') {
        toast.error('Espere a que carguen los ajustes.');
        return;
      }
      if (err instanceof Error && err.message === 'settings-invalid') {
        toast.error('Revise los campos marcados e intente de nuevo.');
        return;
      }
      const next = settingsFieldErrors(err);
      if (Object.keys(next).length > 0) {
        setFieldErrors(next);
        toast.error('Revise los campos marcados e intente de nuevo.');
        return;
      }
      toast.error(apiFieldErrors(err).detail || 'No se pudieron guardar los ajustes.');
    },
  });

  return (
    <>
      <PageHeader
        title="Ajustes del sitio"
        subtitle="Datos de contacto y redes que se muestran en el sitio público."
        actions={
          <Button
            onClick={() => save.mutate()}
            loading={save.isPending}
            disabled={!loaded}
            title={loaded ? undefined : 'Disponible cuando carguen los ajustes actuales'}
            className="min-h-[44px] w-full sm:w-auto"
          >
            <Save className="h-4 w-4" /> Guardar
          </Button>
        }
      />

      {dirty && loaded && (
        // Sticky save: on a phone the header button scrolls out of view within
        // one swipe, and the accumulated edits are only in memory.
        <div className="sticky top-16 z-sticky mb-4 flex items-center justify-between gap-3 rounded-md border border-purple/30 bg-purple/5 px-4 py-2.5 text-sm">
          <span className="text-ink">Cambios sin guardar</span>
          <Button size="sm" onClick={() => save.mutate()} loading={save.isPending}>
            <Save className="h-4 w-4" /> Guardar
          </Button>
        </div>
      )}
      {isError && !loaded ? (
        <Card>
          <ErrorState
            title="No se pudieron cargar los ajustes"
            description="Para no sobrescribir los datos publicados, Guardar queda desactivado hasta que se carguen."
            onRetry={() => refetch()}
          />
        </Card>
      ) : isLoading ? (
        <div className="skeleton h-64 rounded-md" />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(280px,360px)] lg:items-start">
          <div className="space-y-6">
            <Card title="Contacto">
              <div className="grid gap-5 sm:grid-cols-2">
                <Input
                  label="Teléfono (visible)"
                  className={FIELD}
                  value={form.phone_display}
                  onChange={(e) => set('phone_display', e.target.value)}
                  placeholder="Ej. (55) 5379-1188"
                  error={fieldErrors.phone_display}
                />
                <Input
                  label="Teléfono con lada (+52…)"
                  className={FIELD}
                  value={form.phone_e164}
                  onChange={(e) => set('phone_e164', e.target.value)}
                  placeholder="+5255…"
                  inputMode="tel"
                  error={fieldErrors.phone_e164}
                />
                <Input
                  label="WhatsApp"
                  className={FIELD}
                  value={form.whatsapp_number}
                  onChange={(e) => set('whatsapp_number', e.target.value)}
                  placeholder="52155…"
                  inputMode="tel"
                  hint="Solo dígitos; aparece como botón flotante en el sitio."
                  error={fieldErrors.whatsapp_number}
                />
                <Input
                  label="Correo de contacto"
                  type="email" inputMode="email" autoComplete="email"
                  className={FIELD}
                  value={form.contact_email}
                  onChange={(e) => set('contact_email', e.target.value)}
                  error={fieldErrors.contact_email}
                />
                <div className="sm:col-span-2">
                  <Input
                    label="Dirección"
                    className={FIELD}
                    value={form.address}
                    onChange={(e) => set('address', e.target.value)}
                    error={fieldErrors.address}
                  />
                </div>
                <Input
                  label="URL de Google Maps"
                  type="url"
                  className={FIELD}
                  value={form.maps_url}
                  onChange={(e) => set('maps_url', e.target.value)}
                  placeholder="https://maps.app.goo.gl/…"
                  error={fieldErrors.maps_url}
                />
                <Input
                  label="Horario de oficina"
                  className={FIELD}
                  value={form.office_hours}
                  onChange={(e) => set('office_hours', e.target.value)}
                  placeholder="Lunes a Viernes 7:30 - 15:00"
                  error={fieldErrors.office_hours}
                />
              </div>
            </Card>

            <SchoolCycleCard value={data?.admissions_next_from_month} loaded={loaded} />

            <AdmissionsPublicStartCard value={data?.admissions_public_start} loaded={loaded} />

            <CredentialPhotosCard value={data?.families_upload_photos} loaded={loaded} />

            <CafeteriaAllergiesCard value={data?.cafeteria_shows_allergies} loaded={loaded} />

            <BillingEmailsCard value={data?.billing_emails} loaded={loaded} />

            <AdmissionTemplatesCard />

            <EnrolledNoticeEmailsCard value={data?.enrolled_notice_emails} loaded={loaded} />

            <Suspense fallback={<Card title="Mensajes del expediente"><div className="skeleton h-48 rounded-md" role="status" aria-label="Cargando mensajes" /></Card>}>
              <CaseTemplatesCard />
            </Suspense>

            <Card title="Incorporaciones SEP">
              <p className="mb-3 text-sm text-subtle">
                Texto oficial de cada registro, tal como aparece en el documento de la SEP. Se muestra en Admisiones, en cada nivel y en los bloques del CMS. Vacío = valores integrados del flyer.
              </p>
              <ul className="space-y-2">
                {sepRows.map((r, i) => (
                  <li key={i} className="grid items-end gap-2 sm:grid-cols-[150px_1fr_auto]">
                    <div>
                      <label className="label" htmlFor={`sep-level-${i}`}>Nivel</label>
                      <select id={`sep-level-${i}`} className="input-field" value={r.level} onChange={(e) => setSep(sepRows.map((x, j) => (j === i ? { ...x, level: e.target.value as SepRow['level'] } : x)))}>
                        {(['Preescolar', 'Primaria', 'Secundaria'] as const).map((l) => <option key={l} value={l}>{l}</option>)}
                      </select>
                    </div>
                    <Input label="Texto oficial" value={r.label} onChange={(e) => setSep(sepRows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
                    <Button type="button" size="sm" variant="ghost" aria-label="Quitar registro" onClick={() => setSep(sepRows.filter((_, j) => j !== i))}>Quitar</Button>
                  </li>
                ))}
              </ul>
              {fieldErrors.sep_incorporations && <p className="mt-2 text-sm text-coral-600">{fieldErrors.sep_incorporations}</p>}
              <Button type="button" size="sm" variant="secondary" className="mt-3" disabled={sepRows.length >= 6} onClick={() => setSep([...sepRows, { level: 'Preescolar', label: '' }])}>Agregar registro</Button>
            </Card>

            <Card title="Video institucional">
              <p className="mb-4 text-sm text-subtle">
                Se muestra en la página de inicio, en la sección «Conócenos en video».
              </p>
              <Input
                label="URL del video (YouTube o Vimeo)"
                type="url"
                className={FIELD}
                value={form.video_url}
                onChange={(e) => set('video_url', e.target.value)}
                placeholder="https://www.youtube.com/watch?v=…"
                hint="Vacío = la sección no se muestra en el sitio."
                error={fieldErrors.video_url}
              />
              <Input
                label="Video de fondo del hero (MP4/WebM directo)"
                type="url"
                className={FIELD}
                value={form.hero_video_url ?? ''}
                onChange={(e) => set('hero_video_url', e.target.value)}
                placeholder="https://…/campus.mp4"
                hint="Se reproduce en silencio en pantallas grandes; en móvil se muestra la imagen. Vacío = imagen fija."
                error={fieldErrors.hero_video_url}
              />
            </Card>

            <Card title="Redes sociales">
              <p className="mb-4 text-sm text-subtle">
                Deje un campo vacío para ocultar ese ícono en el sitio.
              </p>
              <div className="grid gap-5 sm:grid-cols-2">
                <Input
                  label="Facebook"
                  type="url"
                  className={FIELD}
                  value={form.facebook_url}
                  onChange={(e) => set('facebook_url', e.target.value)}
                  placeholder="https://facebook.com/…"
                  error={fieldErrors.facebook_url}
                />
                <Input
                  label="Instagram"
                  type="url"
                  className={FIELD}
                  value={form.instagram_url}
                  onChange={(e) => set('instagram_url', e.target.value)}
                  placeholder="https://instagram.com/…"
                  error={fieldErrors.instagram_url}
                />
                <Input
                  label="YouTube"
                  type="url"
                  className={FIELD}
                  value={form.youtube_url}
                  onChange={(e) => set('youtube_url', e.target.value)}
                  placeholder="https://youtube.com/…"
                  error={fieldErrors.youtube_url}
                />
              </div>
            </Card>
          </div>

          <div className="lg:sticky lg:top-4">
            <SiteChromePreview form={form} />
          </div>
        </div>
      )}
    </>
  );
}
