/**
 * auditLabels.ts — Spanish words for core.AuditLog rows, once.
 *
 * The audit page, the dashboard's «Actividad reciente» and the per-person
 * Historial (AuditTimeline) read the same entries; they used to print the raw
 * codes («update · studentprofile #12», «system», «cafeteria.wallet»,
 * «balance_after: 120.00»). C6/C32 (2026-12-02): object types, fields,
 * contexts, actors and values all read in plain Spanish here. Unknown codes
 * fall back to a neutral word, never to the code itself; the row drawer keeps
 * the technical code for support.
 */
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { formatMXN } from '@/lib/format';
import { STUDENT_STATUS } from '@/lib/studentStatus';
import { TX_TYPE } from '@/lib/status/cafeteria';
import type { BadgeVariant } from '@/lib/status/importRow';

export const ACTION_LABEL: Record<string, string> = {
  create: 'Creación',
  update: 'Modificación',
  delete: 'Eliminación',
  permission: 'Permisos',
  export: 'Exportación',
  import: 'Importación',
};

/** Past-tense verb for a feed line: «Ana López modificó un alumno». */
const ACTION_VERB: Record<string, string> = {
  create: 'creó',
  update: 'modificó',
  delete: 'eliminó',
  permission: 'cambió permisos de',
  export: 'exportó',
  import: 'importó',
};

export const ACTION_VARIANT: Record<string, Exclude<BadgeVariant, 'neutral'>> = {
  create: 'success',
  update: 'info',
  delete: 'error',
  permission: 'warning',
  export: 'info',
  import: 'info',
};

export const actionLabel = (action: string, display?: string) =>
  display || ACTION_LABEL[action] || 'Cambio';

// ── objects ───────────────────────────────────────────────────────────────────

type Noun = [singular: string, plural: string, article: 'un' | 'una'];

/** Model name → its noun. */
const MODEL: Record<string, Noun> = {
  studentprofile: ['alumno', 'alumnos', 'un'],
  parentprofile: ['tutor', 'tutores', 'un'],
  user: ['usuario', 'usuarios', 'un'],
  family: ['familia', 'familias', 'una'],
  passwordrequest: ['solicitud de contraseña', 'solicitudes de contraseña', 'una'],
  preregistration: ['pre-registro', 'pre-registros', 'un'],
  registration: ['inscripción', 'inscripciones', 'una'],
  registrationdocument: ['documento', 'documentos', 'un'],
  registrationdocumentstate: ['estado de documentos', 'estados de documentos', 'un'],
  requireddocument: ['documento requerido', 'documentos requeridos', 'un'],
  admissiondiscount: ['beca o descuento', 'becas o descuentos', 'una'],
  enrollmentpayment: ['pago de inscripción', 'pagos de inscripción', 'un'],
  booking: ['visita', 'visitas', 'una'],
  availabilityslot: ['horario de visita', 'horarios de visita', 'un'],
  payment: ['pago', 'pagos', 'un'],
  cafeteriabalance: ['saldo de cafetería', 'saldos de cafetería', 'un'],
  cafeteriatransaction: ['movimiento de cafetería', 'movimientos de cafetería', 'un'],
  topuprequest: ['recarga', 'recargas', 'una'],
  balanceadjustment: ['ajuste de saldo', 'ajustes de saldo', 'un'],
  loyversesyncstate: ['sincronización con Loyverse', 'sincronizaciones con Loyverse', 'una'],
  contactmessage: ['mensaje', 'mensajes', 'un'],
  arcorequest: ['solicitud ARCO', 'solicitudes ARCO', 'una'],
  announcement: ['comunicado', 'comunicados', 'un'],
  page: ['página del sitio', 'páginas del sitio', 'una'],
  form: ['formulario', 'formularios', 'un'],
  formsubmission: ['respuesta de formulario', 'respuestas de formulario', 'una'],
  media: ['archivo', 'archivos', 'un'],
  testimonial: ['testimonio', 'testimonios', 'un'],
  sitesettings: ['ajustes del sitio', 'ajustes del sitio', 'un'],
};

/** What an export or an import was about (`export:<name>`, `import:<name>`). */
const DATASET: Record<string, string> = {
  students: 'alumnos',
  personal: 'personal',
  ficha: 'ficha de inscripción',
  payments: 'pagos',
  'payments.family': 'pagos de la familia',
  multicobros: 'MultiCobros',
  loyverse: 'Loyverse',
  'cafeteria.balances': 'saldos de cafetería',
  'cafeteria.topups': 'recargas',
  'cafeteria.reconcile': 'conciliación con Loyverse',
  'cafeteria.family_transactions': 'movimientos de la familia',
};

const capital = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const modelOf = (type: string): Noun | undefined => MODEL[type.split('.').pop()?.toLowerCase() ?? ''];

/** `noun` for a model or a bulk action on one; `dataset` for an export or an import. */
type Parsed = { kind: 'model' | 'bulk' | 'export' | 'import'; noun?: Noun; dataset?: string };

function parseType(objectType: string): Parsed {
  const [prefix, ...rest] = objectType.split(':');
  const tail = rest.join(':');
  if (rest.length && prefix === 'bulk') return { kind: 'bulk', noun: modelOf(tail) };
  if (rest.length && (prefix === 'export' || prefix === 'import')) {
    return { kind: prefix, dataset: DATASET[tail.split(' ')[0]] ?? '' };
  }
  return { kind: 'model', noun: modelOf(objectType) };
}

/** «Movimiento de cafetería», «Acción masiva: alumnos», «Exportación: pagos». */
export function objectTypeLabel(objectType: string): string {
  const t = parseType(objectType);
  if (t.kind === 'export') return t.dataset ? `Exportación: ${t.dataset}` : 'Exportación';
  if (t.kind === 'import') return t.dataset ? `Importación: ${t.dataset}` : 'Importación';
  if (t.kind === 'bulk') return t.noun ? `Acción masiva: ${t.noun[1]}` : 'Acción masiva';
  return t.noun ? capital(t.noun[0]) : 'Registro';
}

/** «Movimiento de cafetería #123» (the Objeto column). */
export function objectRef(objectType: string, objectId: string | number | null | undefined): string {
  const id = objectId == null ? '' : String(objectId).trim();
  return id && parseType(objectType).kind === 'model' ? `${objectTypeLabel(objectType)} #${id}` : objectTypeLabel(objectType);
}

/** `app.model` (or the bare model name) → «un alumno», «una recarga». */
export function objectLabel(objectType: string): string {
  const t = parseType(objectType);
  if (t.kind === 'export' || t.kind === 'import') return t.dataset || 'datos';
  if (t.kind === 'bulk') return t.noun ? `${t.noun[1]} (acción masiva)` : 'registros (acción masiva)';
  return t.noun ? `${t.noun[2]} ${t.noun[0]}` : 'un registro';
}

/** «modificó un alumno», «eliminó alumnos (acción masiva)», «exportó pagos». */
export function activitySentence(action: string, objectType: string): string {
  return `${ACTION_VERB[action] ?? 'cambió'} ${objectLabel(objectType)}`;
}

/** The record types staff filter by («Más filtros» on the audit page). */
export const OBJECT_TYPE_OPTIONS = [
  'accounts.studentprofile', 'accounts.user', 'accounts.family',
  'cafeteria.cafeteriabalance', 'cafeteria.cafeteriatransaction', 'cafeteria.topuprequest', 'cafeteria.balanceadjustment',
  'payments.payment', 'admissions.preregistration', 'admissions.registration', 'admissions.registrationdocumentstate',
  'bookings.booking', 'bookings.availabilityslot', 'core.contactmessage', 'content.page', 'content.sitesettings',
].map((value) => ({ value, label: objectTypeLabel(value) }));

// ── actors ────────────────────────────────────────────────────────────────────

/** The actor of a row: empty, «system» or «system:<job>» (cron, webhook, signal) is the system. */
export const actorLabel = (label: string | null | undefined) => {
  const value = label?.trim() ?? '';
  return !value || /^(system|sistema)(:|$)/i.test(value) ? 'Sistema' : value;
};

// ── contexts ──────────────────────────────────────────────────────────────────

/** The technical `context` tags as the office reads them (first match wins). */
const CONTEXT: [RegExp, string][] = [
  [/^import:loyverse/, 'Importación desde Loyverse'],
  [/^import:personal/, 'Importación de personal'],
  [/^import:students/, 'Importación de alumnos'],
  [/^import:/, 'Importación de archivo'],
  [/^export:/, 'Exportación'],
  [/^system:sync_roster/, 'Sincronización con Loyverse'],
  [/^student\.personal$/, 'Ficha del alumno'],
  [/^student\.medical$/, 'Datos médicos'],
  [/^account\.permission$/, 'Acceso al portal'],
  [/^accounts\.(staff_)?set_password$/, 'Contraseña'],
  [/^accounts\.change_own_password$/, 'Cambio de la propia contraseña'],
  [/^accounts\.temporary_password_retired$/, 'Contraseña temporal retirada'],
  [/^accounts\.notify_email$/, 'Correo para avisos'],
  [/^cafeteria\.wallet$/, 'Monedero de cafetería'],
  [/^cafeteria\.adjust$/, 'Ajuste de saldo'],
  [/^cafeteria\.caja\.corte$/, 'Corte de caja'],
  [/^cafeteria\.caja/, 'Caja de recepción'],
  [/^cafeteria\.topup\.loyverse_push$/, 'Recarga cargada en Loyverse'],
  [/^cafeteria\.topup/, 'Recarga de cafetería'],
  [/^cafeteria\.refund/, 'Devolución en cafetería'],
  [/^cafeteria\.phantom_reversal$/, 'Corrección de una recarga duplicada'],
  [/^cafeteria\.(relink|reseed)$/, 'Vínculo con Loyverse'],
  [/^payments\.banorte\.multicobros_upload$/, 'Archivo de MultiCobros'],
  [/^payments\.banorte\.(verify|reconcile)$/, 'Verificación con Banorte'],
  [/^payments/, 'Pagos'],
  [/^guardian\.merge$/, 'Fusión de tutores'],
  [/^school-year\.rollover$/, 'Cambio de ciclo escolar'],
  [/^retention\.purge$/, 'Depuración de datos'],
  [/^(cms\.|content\.settings$|header-v3)/, 'Contenido del sitio'],
  [/^portal\.announcement$/, 'Comunicados'],
  [/^contact\.handled$/, 'Mensaje atendido'],
  [/^contact\.facturacion_confirmada$/, 'Facturación confirmada'],
  [/^legal\.arco/, 'Solicitud ARCO'],
  [/^legal\.notice/, 'Aviso de privacidad'],
  [/^notifications\./, 'Avisos'],
  [/^portal$/, 'Portal'],
];

/**
 * A context in words. A tag that names a screen («portal: edición de alumno»,
 * «admissions: expediente: examen») keeps its own words without the area
 * code; anything else unknown is left out rather than shown raw.
 * `hideBulk`: a timeline whose badge already says what the bulk action did.
 */
export function contextLabel(context: string | null | undefined, { hideBulk = false } = {}): string {
  if (!context) return '';
  const bulk = /^bulk:([^:]+)/.exec(context);
  if (bulk) {
    if (hideBulk) return '';
    const noun = modelOf(bulk[1]);
    return noun ? `Acción masiva: ${noun[1]}` : 'Acción masiva';
  }
  for (const [pattern, label] of CONTEXT) if (pattern.test(context)) return label;
  const screen = /^[\w-]+: (.+)$/.exec(context);
  if (screen) return capital(screen[1]);
  return context.includes(' ') ? context : '';
}

// ── fields and values ─────────────────────────────────────────────────────────

/** `changes` keys as the office reads them. Unknown keys: words, not snake_case. */
export const FIELD_LABEL: Record<string, string> = {
  reason: 'Motivo', note: 'Nota', amount: 'Monto', balance: 'Saldo', balance_after: 'Saldo después',
  transaction_type: 'Tipo de movimiento', status: 'Estado', state: 'Estado', bulk: 'Acción masiva', deleted: 'Eliminados',
  is_active: 'Puede entrar', archived: 'Archivado', via: 'Vía', outcome: 'Resultado',
  first_name: 'Nombre', last_name: 'Apellidos', name: 'Nombre', email: 'Correo', role: 'Rol',
  is_staff: 'Consola', is_superuser: 'Superusuario', staff_areas: 'Áreas', staff_title: 'Puesto', puesto: 'Puesto', tipo: 'Tipo',
  password: 'Contraseña', sessions_revoked: 'Sesiones cerradas', notify_email: 'Correo para avisos', attached_login: 'Acceso vinculado',
  student_id: 'Matrícula', loyverse_id: 'Loyverse', grade: 'Grado', group: 'Grupo', family: 'Familia', student: 'Alumno', students: 'Alumnos',
  birth_date: 'Nacimiento', curp: 'CURP', emergency_phone: 'Tel. de emergencia', enrollment_date: 'Ingreso',
  // The site's contact data (Ajustes), by the names its own form uses: Auditoría read «Phone display», «Phone e164».
  phone_display: 'Teléfono', phone_e164: 'Teléfono (marcado)', whatsapp_number: 'WhatsApp', contact_email: 'Correo de contacto',
  address: 'Dirección', maps_url: 'Enlace de Google Maps', office_hours: 'Horario de oficina',
  video_url: 'Video institucional', hero_video_url: 'Video del hero', sep_incorporations: 'Incorporaciones SEP',
  blood_type: 'Tipo de sangre', allergies: 'Alergias', has_allergies: 'Tiene alergias', medical_notes: 'Notas médicas',
  chronic_conditions: 'Condiciones crónicas', peso: 'Peso', estatura: 'Estatura',
  payment: 'Pago', gateway_tx_id: 'Referencia de la pasarela', referencia: 'Referencia', reference: 'Referencia', folio: 'Folio',
  banorte_verified: 'Verificada en Banorte', verified: 'Verificada', applied_via: 'Aplicada por', desk_method: 'Forma de pago',
  loyverse_before: 'Loyverse antes', loyverse_after: 'Loyverse después', loyverse_points: 'Puntos en Loyverse',
  loyverse_gap: 'Diferencia con Loyverse', source_transaction: 'Movimiento revertido', found_by: 'Encontrada por',
  errors: 'Errores', linked: 'Vinculados', created: 'Creados', renamed: 'Renombrados', skipped: 'Omitidos', updated: 'Actualizados',
  unchanged: 'Sin cambios', absorbed: 'Absorbidos', replayed: 'Reaplicados', conflicts: 'Conflictos', stale_links: 'Vínculos caducos',
  pending: 'Pendientes', credited: 'Acreditados', failed: 'Fallidos', pushed: 'Cargados', waiting: 'En espera', ok: 'Correctos',
  requested: 'Solicitados', added: 'Agregados', merged: 'Unificados', duplicates: 'Duplicados', rows: 'Filas', counts: 'Conteos',
  possible_leavers: 'Posibles bajas', unlinked_customers: 'Clientes sin vincular', unmatched_students: 'Alumnos sin cliente',
  last_roster_sync_at: 'Última sincronización', draft_blocks: 'Bloques en borrador', dry_run: 'Prueba sin guardar',
  sent: 'Envío', channel: 'Canal', email_sent: 'Correo enviado', to: 'Para', confirmation_sent_to: 'Confirmación enviada a',
  family_code_sent: 'Código de familia enviado', family_notified: 'Familia avisada', invite: 'Invitación', template: 'Plantilla',
  stage: 'Etapa', registration: 'Inscripción', pre_registration: 'Pre-registro', case: 'Expediente', case_created: 'Expediente creado',
  document: 'Documento', visit_outcome: 'Resultado de la visita', informes_outcome: 'Resultado de informes',
  exam_at: 'Fecha del examen', exam_results_at: 'Entrega de resultados', exam_result: 'Resultado del examen', exam_notes: 'Notas del examen',
  summary: 'Resumen', booking: 'Visita', reschedule: 'Reprogramación', visit_type: 'Tipo de visita', capacity: 'Cupo',
  location: 'Lugar', weekdays: 'Días', start_date: 'Fecha inicial', end_date: 'Fecha final', interval_minutes: 'Minutos entre horarios',
  window: 'Periodo', windows_days: 'Días de retención', retention_purge: 'Depuración',
  title: 'Título', slug: 'Dirección', seo: 'SEO', published_version: 'Versión publicada', order: 'Orden', is_handled: 'Atendido',
  fmt: 'Formato', filters: 'Filtros', payload: 'Datos', code: 'Código', level: 'Nivel', grade_applying: 'Grado solicitado',
};

/** Sections of the ficha («madre.email» → «Madre: correo»). */
const SECTION: Record<string, string> = {
  alumno: 'Alumno', madre: 'Madre', padre: 'Padre', salud: 'Salud', domicilio: 'Domicilio', emergencia: 'Emergencia',
};
const SUBFIELD: Record<string, string> = {
  given_names: 'nombre(s)', paternal_surname: 'apellido paterno', maternal_surname: 'apellido materno', dob: 'nacimiento',
  sex: 'sexo', curp: 'CURP', email: 'correo', mobile: 'celular', occupation: 'ocupación', birth_state: 'estado de nacimiento',
  birth_country: 'país de nacimiento', marital_status: 'estado civil', education_level: 'escolaridad', not_applicable: 'no aplica',
  address_street: 'calle', address_ext_number: 'número exterior', address_postal_code: 'código postal',
  address_municipality: 'municipio', address_neighborhood: 'colonia', address_state: 'estado',
  emergency_rel: 'parentesco', emergency_mobile: 'celular', emergency_surnames: 'apellidos', emergency_given_names: 'nombre(s)',
  child_sex: 'sexo', child_birth_state: 'estado de nacimiento', child_dob: 'nacimiento', child_curp: 'CURP',
  child_birth_country: 'país de nacimiento', grade_applying: 'grado solicitado', blood_type: 'tipo de sangre',
  has_allergies: 'tiene alergias', consent_medical_data: 'consentimiento de datos médicos',
};

export function fieldLabel(key: string): string {
  if (FIELD_LABEL[key]) return FIELD_LABEL[key];
  const [section, sub] = key.split('.');
  if (sub && SECTION[section]) return `${SECTION[section]}: ${SUBFIELD[sub] ?? sub.replace(/_/g, ' ')}`;
  return capital(key.replace(/[_.]/g, ' '));
}

const MONEY_KEYS = new Set(['amount', 'balance', 'balance_after', 'loyverse_before', 'loyverse_after', 'loyverse_points', 'loyverse_gap']);

/** Codes stored as values, in words (statuses, roles, outcomes, methods). */
const VALUE_LABEL: Record<string, string> = {
  ...Object.fromEntries(Object.entries(STUDENT_STATUS).map(([k, v]) => [k, v.label])),
  admin: 'Administrador', staff: 'Personal', student: 'Alumno', parent: 'Tutor',
  success: 'Pagado', refunded: 'Devuelto', pending: 'Pendiente', failed: 'Fallido', completed: 'Completado',
  cancelled: 'Cancelado', paid: 'Pagada', erased: 'Eliminado', restored: 'Restaurado',
  cash: 'Efectivo', card: 'Tarjeta', link: 'Liga de pago', transfer: 'Transferencia', email: 'Correo', whatsapp: 'WhatsApp',
};

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** One stored value in words: «$150.00», «Sí», «2 dic 2026, 10:30», «Baja definitiva». */
export function auditValueText(key: string, value: unknown, depth = 0): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (Array.isArray(value)) return value.length ? value.map((v) => auditValueText(key, v, depth + 1)).join(', ') : '—';
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return '—';
    if (depth > 0) return `${entries.length} ${entries.length === 1 ? 'dato' : 'datos'}`;
    return entries.map(([k, v]) => `${fieldLabel(k)}: ${auditValueText(k, v, depth + 1)}`).join(' · ');
  }
  const text = String(value);
  if (MONEY_KEYS.has(key) && text.trim() !== '' && Number.isFinite(Number(text))) return formatMXN(Number(text));
  if (key === 'transaction_type' && TX_TYPE[text]) return TX_TYPE[text].label;
  if (VALUE_LABEL[text]) return VALUE_LABEL[text];
  if (ISO_DATETIME.test(text) || ISO_DATE.test(text)) {
    const d = parseISO(text);
    if (!Number.isNaN(d.getTime())) return format(d, ISO_DATE.test(text) ? 'd MMM yyyy' : 'd MMM yyyy, HH:mm', { locale: es });
  }
  return text;
}

/** One row's `changes` in a line, the reason first: «Motivo: Pago en caja · Monto: $150.00». */
export function changesSummary(changes: unknown): string {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return '—';
  const obj = changes as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj.reason === 'string' && obj.reason) parts.push(`Motivo: ${obj.reason}`);
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'reason') continue;
    if (Array.isArray(value) && value.length === 2) {
      // A new record has no «before»: «Monto: $25.00», not «Monto: — → $25.00».
      const [before, after] = value.map((v) => (v === null || v === undefined || v === '' ? null : v));
      if (before === null && after === null) continue;
      parts.push(before === null
        ? `${fieldLabel(key)}: ${auditValueText(key, after, 1)}`
        : `${fieldLabel(key)}: ${auditValueText(key, before, 1)} → ${auditValueText(key, after, 1)}`);
    } else {
      parts.push(`${fieldLabel(key)}: ${auditValueText(key, value, 1)}`);
    }
  }
  return parts.length ? parts.join(' · ') : '—';
}

// ── the same words on the server ─────────────────────────────────────────────

/**
 * The tables above as plain data. The server's Auditoría export
 * (backend/apps/core/audit_labels.py) writes the same words as this page, from
 * a copy of this object in backend/apps/core/audit_labels.json.
 * auditLabels.shared.test.ts fails when the copy is out of date and says how
 * to refresh it; the server's tests replay the examples stored with it.
 */
export const AUDIT_LABEL_DATA = {
  action: ACTION_LABEL,
  model: MODEL,
  dataset: DATASET,
  context: CONTEXT.map(([pattern, label]) => [pattern.source, label] as [string, string]),
  field: FIELD_LABEL,
  section: SECTION,
  subfield: SUBFIELD,
  moneyKeys: [...MONEY_KEYS],
  value: VALUE_LABEL,
  txType: Object.fromEntries(Object.entries(TX_TYPE).map(([key, v]) => [key, v.label])),
};
