import { Suspense, useState, useEffect, type ReactNode } from 'react';
import { lazyWithRetry } from '@/lib/chunkRetry';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AdmissionTemplatesCard } from '@/components/admin/AdmissionTemplatesCard';
import { AdmissionsPublicStartCard } from '@/components/admin/AdmissionsPublicStartCard';
import { SchoolCycleCard } from '@/components/admin/SchoolCycleCard';
import { CredentialPhotosCard } from '@/components/admin/CredentialPhotosCard';
import { CafeteriaAllergiesCard } from '@/components/admin/CafeteriaAllergiesCard';
import { BillingEmailsCard } from '@/components/admin/BillingEmailsCard';
import { EnrolledNoticeEmailsCard } from '@/components/admin/EnrolledNoticeEmailsCard';
import { SaveBar, SaveButton, UNSAVED_NOTE } from '@/components/admin/SaveBar';
import { SettingsIndex, SettingsJumpMenu, type SettingsGroup } from '@/components/admin/settings/SettingsIndex';
import { goToSection } from '@/lib/goToSection';
import toast from 'react-hot-toast';
import { Phone, Mail, MapPin, MessageCircle } from 'lucide-react';
import { Facebook, Instagram, Youtube } from '@/components/icons/brand-icons';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { PageHeader } from '@/components/layout/PageHeader';
import { contentApi } from '@/services/api';
import { apiFieldErrors } from '@/lib/apiErrors';
import { phoneProblem } from '@/lib/validators';
import { formatMxPhone, toDialNumber, toWhatsAppNumber } from '@/lib/phoneFormat';
import { socialEntries } from '@/lib/siteContact';
import type { SiteSettings } from '@/types/content';

// On demand: keeps the Expediente modules out of this route's preload list,
// which lives in the entry chunk every public visitor downloads.
const CaseTemplatesCard = lazyWithRetry(() => import('@/components/admin/admissions/CaseTemplatesCard'));

type SettingsForm = Omit<SiteSettings, 'updated_at' | 'menu'>;
type SepRow = NonNullable<SiteSettings['sep_incorporations']>[number];
type FieldErrors = Partial<Record<keyof SettingsForm, string>>;

const EMPTY: SettingsForm = {
  phone_display: '', phone_e164: '', whatsapp_number: '', contact_email: '',
  address: '', maps_url: '', office_hours: '', video_url: '', hero_video_url: '',
  facebook_url: '', instagram_url: '', youtube_url: '', sep_incorporations: [],
};

/**
 * The sections of this page that save the site's own fields, each with its own
 * button (C7: the header «Guardar» saved four of them at once and nobody knew
 * which). Each sends only its changed fields.
 */
type FormSection = 'contacto' | 'redes' | 'video' | 'sep';
const SECTION_FIELDS: Record<FormSection, (keyof SettingsForm)[]> = {
  contacto: ['phone_display', 'phone_e164', 'whatsapp_number', 'contact_email', 'address', 'maps_url', 'office_hours'],
  redes: ['facebook_url', 'instagram_url', 'youtube_url'],
  video: ['video_url', 'hero_video_url'],
  sep: ['sep_incorporations'],
};
const SAVE_LABEL: Record<FormSection, string> = {
  contacto: 'Guardar contacto',
  redes: 'Guardar redes sociales',
  video: 'Guardar videos',
  sep: 'Guardar incorporaciones',
};
const SAVED_TOAST: Record<FormSection, string> = {
  contacto: 'Contacto guardado. El sitio público se actualizará.',
  redes: 'Redes sociales guardadas. El sitio público se actualizará.',
  video: 'Videos guardados. El sitio público se actualizará.',
  sep: 'Incorporaciones guardadas. El sitio público se actualizará.',
};

/** The index of the page, in page order (#ciclo is SchoolCycleCard's own anchor). */
const GROUPS: SettingsGroup[] = [
  { label: 'Sitio público', sections: [
    { id: 'contacto', label: 'Contacto' },
    { id: 'redes', label: 'Redes sociales' },
    { id: 'video', label: 'Videos' },
    { id: 'sep', label: 'Incorporaciones SEP' },
    { id: 'vista-previa', label: 'Vista previa' },
  ] },
  { label: 'Ciclo y admisiones', sections: [
    { id: 'ciclo', label: 'Ciclo escolar' },
    { id: 'ficha', label: 'Ficha en línea' },
    { id: 'plantillas', label: 'Plantillas de admisiones' },
    { id: 'mensajes', label: 'Mensajes del expediente' },
  ] },
  { label: 'Correos del colegio', sections: [
    { id: 'avisos', label: 'Avisos de nuevos inscritos' },
    { id: 'facturas', label: 'Solicitudes de factura' },
  ] },
  { label: 'Portal de familias', sections: [
    { id: 'credencial', label: 'Fotos de la credencial' },
    { id: 'alergias', label: 'Alergias en la cafetería' },
  ] },
];
const SECTION_IDS = new Set(GROUPS.flatMap((g) => g.sections.map((s) => s.id)));

const FORM_KEYS = Object.keys(EMPTY) as (keyof SettingsForm)[];

/** First DRF field message per known settings key (shared mapper); ignores unknown keys. */
function settingsFieldErrors(err: unknown): FieldErrors {
  const all = apiFieldErrors(err);
  const out: FieldErrors = {};
  for (const key of FORM_KEYS) if (all[key]) out[key] = all[key];
  return out;
}

/** What a field's edit would store: phones in the shape their link needs, the rest as typed. */
function storedValue(key: keyof SettingsForm, edit: unknown, saved: SettingsForm): unknown {
  if (key === 'phone_e164') return toDialNumber(String(edit ?? ''));
  if (key === 'whatsapp_number') return toWhatsAppNumber(String(edit ?? ''), saved.whatsapp_number);
  return edit;
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');

const SOCIAL_ICONS = {
  facebook: Facebook,
  instagram: Instagram,
  youtube: Youtube,
} as const;

const FIELD = 'min-h-[44px] text-base';
const PHONE_EXAMPLE = 'Ej. (55) 5379-1188';

/** A titled part of the page: the index's anchor, below the sticky «Ir a la sección» menu. */
function Section({ id, children }: { id: string; children: ReactNode }) {
  return <section id={id} className="scroll-mt-24 outline-none xl:scroll-mt-4">{children}</section>;
}

function GroupTitle({ children }: { children: ReactNode }) {
  return <h2 className="pt-2 text-xs font-semibold uppercase tracking-wide text-subtle">{children}</h2>;
}

/** Live mock of public chrome driven by the form values (no invented fields). */
function SiteChromePreview({ form }: { form: SettingsForm }) {
  const socials = socialEntries(form);
  const phone = form.phone_display;
  const hasPreheader = socials.length > 0 || Boolean(phone) || Boolean(form.contact_email);

  return (
    <Card
      title="Vista previa del sitio"
      subtitle="Así verán las familias el contacto y las redes en el sitio público, con lo que tiene escrito arriba (aún sin guardar)."
    >
      <div className="max-w-xl overflow-hidden rounded-md bg-cream">
        {/* Preheader + accent (escritorio) */}
        <p className="px-3 pt-3 text-xs font-semibold uppercase tracking-wide text-subtle">
          Barra superior
        </p>
        {hasPreheader ? (
          <div className="mx-3 mt-1.5 rounded-sm bg-brand-800 px-3 py-2 text-xs text-white">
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
                  <span className="text-white/70">Sin redes configuradas</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 text-white/90">
                {phone && (
                  <span className="inline-flex items-center gap-1">
                    <Phone className="h-3 w-3" aria-hidden="true" />
                    {phone}
                  </span>
                )}
                {form.contact_email && (
                  <span className="inline-flex max-w-[220px] items-center gap-1 truncate">
                    <Mail className="h-3 w-3 shrink-0" aria-hidden="true" />
                    {form.contact_email}
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <p className="mx-3 mt-1.5 text-xs text-muted">
            Escriba teléfono, correo o redes para mostrar la barra superior.
          </p>
        )}
        <div className="accent-bar mx-3 mt-2 rounded-full" aria-hidden="true" />

        {/* Contact strip / footer bits */}
        <p className="px-3 pt-4 text-xs font-semibold uppercase tracking-wide text-subtle">
          Pie de contacto
        </p>
        <div className="mx-3 mt-1.5 mb-3 rounded-sm bg-dark px-3 py-3 text-xs text-white/80">
          <ul className="space-y-2">
            {phone ? (
              <li className="flex items-start gap-2">
                <Phone className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{phone}</span>
              </li>
            ) : null}
            {form.contact_email ? (
              <li className="flex items-start gap-2">
                <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="break-words">{form.contact_email}</span>
              </li>
            ) : null}
            {form.address ? (
              <li className="flex items-start gap-2">
                <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{form.address}</span>
              </li>
            ) : null}
            {form.office_hours ? (
              <li className="text-white/70">{form.office_hours}</li>
            ) : null}
            {!phone && !form.contact_email && !form.address && (
              <li className="text-white/70">Sin datos de contacto aún.</li>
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
          <p className="absolute left-3 top-2 text-xs font-semibold uppercase tracking-wide text-subtle">
            Botón de WhatsApp
          </p>
          {form.whatsapp_number ? (
            // A picture of the button, named as one (A10: an aria-label on a
            // plain div is ignored by screen readers, axe «serious»).
            <div
              role="img"
              aria-label="Vista previa del botón de WhatsApp"
              className="absolute bottom-3 right-3 flex h-12 w-12 items-center justify-center rounded-md bg-green-600 text-white shadow-green"
              title={`WhatsApp ${formatMxPhone(form.whatsapp_number)}`}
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
  // admin's edits; a background refetch can no longer clobber in-progress edits.
  const [edits, setEdits] = useState<Partial<SettingsForm>>({});
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const saved: SettingsForm = { ...EMPTY, ...data };
  const form: SettingsForm = { ...saved, ...edits };
  // Saving before the real settings arrive (or when the load failed) would
  // send blanks over the public phone, email, address and social links.
  const loaded = data !== undefined;

  /** The fields of a section whose edit would change what is stored. */
  const changedIn = (section: FormSection) =>
    SECTION_FIELDS[section].filter((k) => k in edits && !sameValue(storedValue(k, edits[k], saved), saved[k]));
  const dirtySections = new Set<string>((Object.keys(SECTION_FIELDS) as FormSection[]).filter((s) => changedIn(s).length > 0));
  const dirty = dirtySections.size > 0;

  // Leaving the page (tab close, reload) with pending edits would discard them
  // silently; the browser asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // /admin/ajustes#facturas and friends: open on that section once it exists.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (loaded && id !== 'ciclo' && SECTION_IDS.has(id)) goToSection(id);
  }, [loaded]);

  const sepRows: SepRow[] = form.sep_incorporations ?? [];
  const setSep = (rows: SepRow[]) => setEdits((f) => ({ ...f, sep_incorporations: rows }));
  const set = (k: keyof SettingsForm, v: string) => {
    setEdits((f) => ({ ...f, [k]: v }));
    setFieldErrors((prev) => (prev[k] ? { ...prev, [k]: undefined } : prev));
  };

  const save = useMutation({
    mutationFn: (section: FormSection) => {
      if (!loaded) return Promise.reject(new Error('settings-not-loaded'));
      const keys = changedIn(section);
      // The dialled and the WhatsApp numbers follow the site's phone rule; a
      // value saved before it is accepted as it is.
      const phoneErrors: FieldErrors = {};
      for (const key of ['phone_e164', 'whatsapp_number'] as const) {
        if (!keys.includes(key)) continue;
        const problem = phoneProblem(String(edits[key] ?? ''), formatMxPhone(saved[key]));
        if (problem) phoneErrors[key] = problem;
      }
      if (Object.keys(phoneErrors).length > 0) {
        setFieldErrors(phoneErrors);
        return Promise.reject(new Error('settings-invalid'));
      }
      setFieldErrors((prev) => {
        const next = { ...prev };
        for (const k of SECTION_FIELDS[section]) delete next[k];
        return next;
      });
      // Only this section's changed fields: fields owned by other sections or
      // screens (menu → Navegación, the ciclo, the e-mail lists) are never sent.
      const payload = Object.fromEntries(keys.map((k) => [k, storedValue(k, edits[k], saved)]));
      return contentApi.adminUpdateSettings(payload);
    },
    onSuccess: (res, section) => {
      // The saved values become the new baseline; the other sections keep their edits.
      const fresh = res?.data as Partial<SettingsForm> | undefined;
      if (fresh && typeof fresh === 'object') {
        qc.setQueryData<SettingsForm>(['admin-site-settings'], (prev) => ({ ...EMPTY, ...prev, ...fresh }));
      }
      setEdits((prev) => {
        const next = { ...prev };
        for (const k of SECTION_FIELDS[section]) delete next[k];
        return next;
      });
      qc.invalidateQueries({ queryKey: ['admin-site-settings'] });
      qc.invalidateQueries({ queryKey: ['site-settings'] });
      toast.success(SAVED_TOAST[section]);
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
        setFieldErrors((prev) => ({ ...prev, ...next }));
        toast.error('Revise los campos marcados e intente de nuevo.');
        return;
      }
      toast.error(apiFieldErrors(err).detail || 'No se pudieron guardar los ajustes.');
    },
  });

  /** The footer of a section of this page: «Cambios sin guardar» and its one button. */
  const sectionSave = (section: FormSection) => {
    const isDirty = dirtySections.has(section);
    return (
      <SaveBar note={isDirty ? UNSAVED_NOTE : undefined}>
        {isDirty && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-sm"
            onClick={() => {
              setEdits((prev) => {
                const next = { ...prev };
                for (const k of SECTION_FIELDS[section]) delete next[k];
                return next;
              });
              setFieldErrors({});
            }}
          >
            Descartar
          </Button>
        )}
        <SaveButton
          label={SAVE_LABEL[section]}
          dirty={isDirty}
          loading={save.isPending && save.variables === section}
          disabled={!loaded || save.isPending}
          onClick={() => save.mutate(section)}
        />
      </SaveBar>
    );
  };

  /** A phone field: shown as «(55) 5379-1188» whatever shape is saved. */
  const phoneValue = (k: 'phone_e164' | 'whatsapp_number') =>
    k in edits ? String(edits[k] ?? '') : formatMxPhone(saved[k]);

  return (
    <>
      <PageHeader
        title="Ajustes del sitio"
        subtitle="Contacto y redes del sitio público, ciclo escolar, admisiones, correos del colegio y opciones del portal de familias. Cada sección se guarda por separado."
      />

      {isError && !loaded ? (
        <Card>
          <ErrorState
            title="No se pudieron cargar los ajustes"
            description="Para no sobrescribir los datos publicados, no se puede guardar hasta que se carguen."
            onRetry={() => refetch()}
          />
        </Card>
      ) : isLoading ? (
        <div className="skeleton h-64 rounded-md" />
      ) : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_260px] xl:items-start">
          <div className="min-w-0 space-y-6">
            {/* Sticky on this wrapper: its parent is the whole column, so it stays in reach. */}
            <div className="sticky top-0 z-sticky -mx-1 bg-cream/95 px-1 py-2 backdrop-blur-sm xl:hidden">
              <SettingsJumpMenu groups={GROUPS} unsaved={dirtySections} />
            </div>

            <GroupTitle>Sitio público</GroupTitle>

            <Section id="contacto">
              <Card title="Contacto" subtitle="Se muestra en la barra superior, el pie de página y la página Contacto.">
                <div className="grid gap-5 sm:grid-cols-2">
                  <Input
                    label="Teléfono que se muestra"
                    className={FIELD}
                    value={form.phone_display}
                    onChange={(e) => set('phone_display', e.target.value)}
                    placeholder={PHONE_EXAMPLE}
                    hint="Así aparece escrito en el sitio."
                    error={fieldErrors.phone_display}
                  />
                  <Input
                    label="Teléfono para llamar"
                    className={FIELD}
                    value={phoneValue('phone_e164')}
                    onChange={(e) => set('phone_e164', e.target.value)}
                    placeholder={PHONE_EXAMPLE}
                    inputMode="tel"
                    autoComplete="off"
                    hint="El número que marca el celular al tocar el teléfono. 10 dígitos; la lada +52 se agrega sola."
                    error={fieldErrors.phone_e164}
                  />
                  <Input
                    label="WhatsApp"
                    className={FIELD}
                    value={phoneValue('whatsapp_number')}
                    onChange={(e) => set('whatsapp_number', e.target.value)}
                    placeholder={PHONE_EXAMPLE}
                    inputMode="tel"
                    autoComplete="off"
                    hint="El botón flotante del sitio abre este WhatsApp. 10 dígitos; la lada se agrega sola."
                    error={fieldErrors.whatsapp_number}
                  />
                  <Input
                    label="Correo de contacto"
                    type="email" inputMode="email" autoComplete="email"
                    className={FIELD}
                    value={form.contact_email}
                    onChange={(e) => set('contact_email', e.target.value)}
                    placeholder="Ej. informes@interlaken.com.mx"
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
                    label="Liga de Google Maps"
                    type="url"
                    className={FIELD}
                    value={form.maps_url}
                    onChange={(e) => set('maps_url', e.target.value)}
                    placeholder="Ej. https://maps.app.goo.gl/…"
                    error={fieldErrors.maps_url}
                  />
                  <Input
                    label="Horario de oficina"
                    className={FIELD}
                    value={form.office_hours}
                    onChange={(e) => set('office_hours', e.target.value)}
                    placeholder="Ej. Lunes a viernes 7:30 a 15:00"
                    error={fieldErrors.office_hours}
                  />
                </div>
                {sectionSave('contacto')}
              </Card>
            </Section>

            <Section id="redes">
              <Card title="Redes sociales" subtitle="Deje un campo vacío para ocultar ese ícono en el sitio.">
                <div className="grid gap-5 sm:grid-cols-2">
                  <Input
                    label="Facebook"
                    type="url"
                    className={FIELD}
                    value={form.facebook_url}
                    onChange={(e) => set('facebook_url', e.target.value)}
                    placeholder="Ej. https://facebook.com/…"
                    error={fieldErrors.facebook_url}
                  />
                  <Input
                    label="Instagram"
                    type="url"
                    className={FIELD}
                    value={form.instagram_url}
                    onChange={(e) => set('instagram_url', e.target.value)}
                    placeholder="Ej. https://instagram.com/…"
                    error={fieldErrors.instagram_url}
                  />
                  <Input
                    label="YouTube"
                    type="url"
                    className={FIELD}
                    value={form.youtube_url}
                    onChange={(e) => set('youtube_url', e.target.value)}
                    placeholder="Ej. https://youtube.com/…"
                    error={fieldErrors.youtube_url}
                  />
                </div>
                {sectionSave('redes')}
              </Card>
            </Section>

            <Section id="video">
              <Card title="Videos" subtitle="Los dos videos de la página de inicio.">
                <div className="space-y-5">
                  <Input
                    label="Video institucional (YouTube o Vimeo)"
                    type="url"
                    className={FIELD}
                    value={form.video_url}
                    onChange={(e) => set('video_url', e.target.value)}
                    placeholder="Ej. https://www.youtube.com/watch?v=…"
                    hint="Aparece en la sección «Conócenos en video». Si lo deja vacío, la sección no se muestra."
                    error={fieldErrors.video_url}
                  />
                  <Input
                    label="Video de fondo de la portada"
                    type="url"
                    className={FIELD}
                    value={form.hero_video_url ?? ''}
                    onChange={(e) => set('hero_video_url', e.target.value)}
                    placeholder="Ej. https://…/campus.mp4"
                    hint="La liga directa a un archivo de video .mp4 o .webm (no de YouTube). Se reproduce sin sonido en pantallas grandes; en el celular se ve la foto. Si lo deja vacío, la portada muestra solo la foto."
                    error={fieldErrors.hero_video_url}
                  />
                </div>
                {sectionSave('video')}
              </Card>
            </Section>

            <Section id="sep">
              <Card title="Incorporaciones SEP">
                <p className="mb-3 text-sm text-subtle">
                  El texto oficial de cada registro, tal como aparece en el documento de la SEP. Se muestra en Admisiones,
                  en la página de cada nivel y en las páginas que muestran las incorporaciones. Si no hay ninguno, el sitio
                  usa los textos del folleto.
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
                      <Input label="Texto oficial" className={FIELD} value={r.label} onChange={(e) => setSep(sepRows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
                      <Button type="button" size="sm" variant="ghost" className="text-sm" aria-label={`Quitar el registro ${i + 1}`} onClick={() => setSep(sepRows.filter((_, j) => j !== i))}>Quitar</Button>
                    </li>
                  ))}
                </ul>
                {fieldErrors.sep_incorporations && <p className="mt-2 text-sm text-coral-600">{fieldErrors.sep_incorporations}</p>}
                <Button type="button" size="sm" variant="secondary" className="mt-3 text-sm" disabled={sepRows.length >= 6} onClick={() => setSep([...sepRows, { level: 'Preescolar', label: '' }])}>Agregar registro</Button>
                {sectionSave('sep')}
              </Card>
            </Section>

            <Section id="vista-previa">
              <SiteChromePreview form={form} />
            </Section>

            <GroupTitle>Ciclo y admisiones</GroupTitle>

            <SchoolCycleCard value={data?.admissions_next_from_month} loaded={loaded} />

            <Section id="ficha">
              <AdmissionsPublicStartCard value={data?.admissions_public_start} loaded={loaded} />
            </Section>

            <Section id="plantillas">
              <AdmissionTemplatesCard />
            </Section>

            <Section id="mensajes">
              <Suspense fallback={<Card title="Mensajes del expediente"><div className="skeleton h-48 rounded-md" role="status" aria-label="Cargando mensajes" /></Card>}>
                <CaseTemplatesCard />
              </Suspense>
            </Section>

            <GroupTitle>Correos del colegio</GroupTitle>

            <Section id="avisos">
              <EnrolledNoticeEmailsCard value={data?.enrolled_notice_emails} loaded={loaded} />
            </Section>

            <Section id="facturas">
              <BillingEmailsCard value={data?.billing_emails} loaded={loaded} />
            </Section>

            <GroupTitle>Portal de familias</GroupTitle>

            <Section id="credencial">
              <CredentialPhotosCard value={data?.families_upload_photos} loaded={loaded} />
            </Section>

            <Section id="alergias">
              <CafeteriaAllergiesCard value={data?.cafeteria_shows_allergies} loaded={loaded} />
            </Section>
          </div>

          <aside className="hidden xl:sticky xl:top-4 xl:block">
            <SettingsIndex groups={GROUPS} unsaved={dirtySections} />
          </aside>
        </div>
      )}
    </>
  );
}
