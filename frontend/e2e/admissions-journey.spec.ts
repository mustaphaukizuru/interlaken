import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { DEV_ADMIN, login } from './helpers';
import { CYCLE_START, choose, makeCurp, next } from './fichaHelpers';

/**
 * The admission process end to end (Fase 5, «Expediente»), against the real
 * dev backend, in the school's six steps (2026-12): the office creates a
 * prospect, records the Informes outcome, links the visit the family booked
 * and records «Asistió y llena ficha de inscripción» (the private ficha link
 * opens: refused before that), copies the ficha link before any exam, adds a
 * beca in «Becas y descuentos» and continues; the family fills the ficha on a
 * 390 px phone; in «Ficha de inscripción y documentación» the office marks
 * the documents «Entregado en físico» and records the inscripción payment;
 * the exam gets a date and «Aceptado» (on to «Inscripción»); «Marcar como
 * inscrito»; and the ficha downloads in Excel and PDF.
 *
 * Synthetic people only, unique per run (phone, email, surname). The staff
 * side runs at iPad landscape width (the office's device).
 *
 * Isolation: the dev database is shared with the visual specs that run after
 * this one (public-pages /agendar-visita shows the open slots). The visit
 * slot this test needs is created beyond the public booking window
 * (AVAILABILITY_HORIZON_DAYS = 120 in bookings/views.py) and deactivated in
 * `finally`, so no public page ever lists it, even when the test fails
 * midway. Nothing else it creates (case, ficha, student, family logins) is
 * shown on a public page.
 */
/** Days ahead of the public availability window (bookings AVAILABILITY_HORIZON_DAYS). */
const PUBLIC_HORIZON_DAYS = 120;
const IPAD = { width: 1180, height: 820 };
const PHONE = { width: 390, height: 844 };

const CHILD_DOB = `${CYCLE_START - 6}-05-01`; // fits 1° Primaria in the running cycle
const CHILD_CURP = makeCurp(CHILD_DOB, 'M', 'LOVA', 'DF');
const MOTHER_CURP = makeCurp('1987-04-20', 'M', 'PEGM', 'PL');

test.use({ viewport: IPAD, serviceWorkers: 'block' });

async function token(request: APIRequestContext): Promise<string> {
  const res = await request.post('/api/v1/accounts/token/', { data: { email: DEV_ADMIN.email, password: DEV_ADMIN.password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()).access;
}

/** The stage chip of the Expediente header. */
const stageIs = (page: Page, label: string) => expect(page.getByTestId('case-stage')).toHaveText(label);

/** Open a stage card (if it is closed) through the StageBar. */
async function openCard(page: Page, stage: string, step: string) {
  const toggle = page.locator(`#etapa-${stage}-toggle`);
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await page.getByRole('navigation', { name: 'Etapas del proceso de admisión' }).getByRole('button', { name: new RegExp(`^${step}`) }).click();
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  return page.locator(`#etapa-${stage}`);
}

test('the office takes a prospect from the first call to «Inscrito»', async ({ page, browser, request }) => {
  test.setTimeout(300_000);
  const run = String(Date.now()).slice(-7);
  const phone = `55${run.padStart(8, '0').slice(-8)}`;
  const email = `expediente.${run}@ejemplo.test`;
  const surname = `Lozano${run}`;
  const child = `Valeria ${surname} Prueba`;
  const access = await token(request);
  const auth = { Authorization: `Bearer ${access}` };

  // A visit slot unique to this run and OUTSIDE the public booking window.
  const day = new Date();
  day.setDate(day.getDate() + PUBLIC_HORIZON_DAYS + 10 + (Number(run) % 200));
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const gen = await request.post('/api/v1/bookings/availability/', {
    headers: auth,
    data: { visit_type: 'individual', start_date: date, end_date: date, weekdays: [day.getDay()], window_start: '10:00', window_end: '10:30', interval_minutes: 30, capacity: 3 },
  });
  expect(gen.status(), await gen.text()).toBe(201);
  const slots = await (await request.get('/api/v1/bookings/admin/slots/', { headers: auth, params: { from: date, to: date, type: 'individual' } })).json();
  const slot = (slots.results ?? slots).find((s: { start_time: string }) => s.start_time.startsWith('10:00'));
  expect(slot, 'slot').toBeTruthy();

  try {
    // ── Nuevo prospecto ────────────────────────────────────────────────────
    await login(page);
    await page.goto('/admin/admisiones');
    await page.getByRole('button', { name: /Nuevo prospecto/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Nuevo prospecto' });
    await dialog.getByLabel('Nombre del alumno').fill(child);
    await dialog.getByLabel('Nombre del tutor').fill('Marta Prueba Gil');
    await dialog.getByLabel('Celular').fill(phone);
    await dialog.getByLabel('Correo (opcional)').fill(email);
    await dialog.getByLabel('Parentesco (opcional)').selectOption('Madre');
    await dialog.getByLabel('Grado al que ingresa').selectOption('1° Primaria');
    await dialog.getByLabel('Edad (opcional)').fill('6');
    await dialog.getByLabel('Colegio de procedencia (opcional)').fill('Colegio Ficticio');
    await choose(page, /ciclo en curso/);
    await dialog.getByRole('button', { name: 'Crear expediente' }).click();
    await expect(page).toHaveURL(/\/admin\/admisiones\/\d+$/);
    const caseId = Number(new URL(page.url()).pathname.split('/').pop());
    await expect(page.getByRole('heading', { level: 1, name: child })).toBeVisible();
    await stageIs(page, 'Informes');

    // ── 1 · Informes: continúa a visita ────────────────────────────────────
    const informes = page.locator('#etapa-informes');
    await informes.getByText('Continúa a visita guiada', { exact: true }).click();
    await informes.getByRole('button', { name: 'Guardar resultado' }).click();
    await stageIs(page, 'Visita guiada');

    // ── 2 · Visita: the family booked by phone; link it, mark it ───────────
    const booking = await request.post('/api/v1/bookings/', {
      data: { slot: slot.id, parent_name: 'Marta Prueba Gil', parent_email: email, parent_phone: phone, child_name: 'Valeria', child_grade: '1° Primaria', num_attendees: 1 },
    });
    expect(booking.status(), await booking.text()).toBe(201);
    const visita = await openCard(page, 'visita', '2.');
    await visita.getByRole('button', { name: /Vincular una visita/ }).click();
    const link = page.getByRole('dialog', { name: 'Vincular una visita' });
    await link.getByRole('button', { name: /Buscar/ }).click();
    await link.getByRole('radio').first().check();
    await link.getByRole('button', { name: 'Vincular visita' }).click();
    await expect(visita.getByRole('list', { name: 'Visitas vinculadas' })).toContainText('10:00');
    // The ficha is private: refused until the family decides to enrol.
    const early = await request.post(`/api/v1/admissions/admin/cases/${caseId}/actions/send-ficha-link/`, { headers: auth, data: { channel: 'whatsapp' } });
    expect(early.status(), await early.text()).toBe(409);
    expect((await early.json()).code).toBe('not_ready');
    await visita.getByText('Asistió y llena ficha de inscripción', { exact: true }).click();
    await visita.getByRole('button', { name: 'Guardar resultado' }).click();
    await stageIs(page, 'Becas y descuentos');
    // The slot is weeks ahead: the case moves on, but a visit that has not
    // happened yet is never marked «Asistió» (QA 2026-11-24).
    await expect(visita.getByRole('list', { name: 'Visitas vinculadas' })).not.toContainText('Asistió');

    // ── The ficha link right after the visit, before any exam, copied ──────
    await visita.getByRole('button', { name: /Enviar liga de la ficha/ }).click();
    const send = page.getByRole('dialog', { name: 'Enviar ficha de inscripción' });
    await send.getByRole('radio', { name: /Copiar liga/ }).check();
    await send.getByRole('button', { name: 'Copiar liga' }).click();
    await expect(send.getByRole('status')).toContainText(/Liga copiada|Copie el texto/);
    const message = (await send.locator('pre').first().textContent()) ?? '';
    const fichaUrl = new URL(message.match(/https?:\/\/\S+\/pre-registro\?\S+/)![0]);
    expect(fichaUrl.pathname).toBe('/pre-registro');
    await send.getByRole('button', { name: 'Listo' }).click();

    // ── 3 · Becas y descuentos: a beca, then «Continuar» ───────────────────
    const becas = await openCard(page, 'becas', '3.');
    await becas.getByRole('button', { name: /Agregar beca o descuento/ }).click();
    const beca = page.getByRole('dialog', { name: 'Agregar beca o descuento' });
    await beca.getByLabel('Porcentaje (%)').fill('20');
    await beca.getByLabel('Autorizó').fill('Dirección general');
    await beca.getByRole('button', { name: 'Agregar' }).click();
    await expect(becas.getByRole('list', { name: 'Becas y descuentos' })).toContainText('Beca 20% en colegiatura');
    await expect(becas.getByRole('button', { name: 'Sin beca: continuar' })).toBeDisabled();
    await becas.getByRole('button', { name: /^Continuar/ }).click();
    await stageIs(page, 'Ficha de inscripción y documentación');

    // ── The family fills the ficha on a phone ──────────────────────────────
    const family = await browser.newContext({ viewport: PHONE, serviceWorkers: 'block' });
    const f = await family.newPage();
    await f.goto(`${fichaUrl.pathname}${fichaUrl.search}`);
    await expect(f.getByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' })).toBeFocused();
    await expect(f.getByLabel('Apellido paterno')).toHaveValue(surname);
    await f.getByLabel('CURP', { exact: true }).fill(CHILD_CURP);
    await expect(f.getByLabel('Fecha de nacimiento')).toHaveValue(CHILD_DOB);
    // The file's «Colegio de procedencia» starts «Escuela anterior» (owner points C6).
    await expect(f.getByLabel('Escuela anterior', { exact: true })).toHaveValue('Colegio Ficticio');
    await next(f, 'Paso 2 de 7: Domicilio');
    await f.getByLabel('Calle', { exact: true }).fill('Calle Ficticia');
    await f.getByLabel('Núm. exterior').fill('7');
    await f.getByLabel('Colonia', { exact: true }).fill('Colonia Inventada');
    await f.getByLabel('Código postal').fill('54000');
    await f.getByLabel('Municipio o alcaldía').fill('Tlalnepantla');
    await f.getByLabel('Estado', { exact: true }).selectOption('Estado de México');
    await f.getByLabel('Entre calles', { exact: true }).fill('Calle Hidalgo y Calle Allende');
    await next(f, 'Paso 3 de 7: Información de salud');
    await choose(f, 'A+');
    await f.getByLabel('Estatura').fill('117');
    await f.getByLabel('Peso', { exact: true }).fill('21');
    await choose(f, 'No');
    await f.getByLabel(/Autorizo al Colegio Interlaken a tratar los datos de salud/).check();
    await next(f, 'Paso 4 de 7: Información del padre');
    await f.locator('label').filter({ has: f.getByRole('switch', { name: /No aplica/ }) }).click();
    await next(f, 'Paso 5 de 7: Información de la madre');
    await expect(f.getByLabel('Correo electrónico')).toHaveValue(email);
    await f.getByLabel('CURP (opcional)', { exact: true }).fill(MOTHER_CURP);
    await choose(f, 'Casado/a');
    await choose(f, 'Lic. / Ing.');
    await choose(f, 'Independiente');
    await next(f, 'Paso 6 de 7: Contacto de emergencia');
    await f.getByLabel('Nombre(s)').fill('Rosa');
    await f.getByLabel('Apellido(s)').fill('Gil Ramos');
    await f.getByLabel('Celular').fill('5577778888');
    await next(f, 'Paso 7 de 7: Revisión y firma');
    await f.getByLabel(/He leído y acepto el Aviso de Privacidad/).check();
    await f.getByLabel('Nombre completo de quien firma').fill('Marta Prueba Gil');
    await f.getByRole('button', { name: 'Enviar la ficha de inscripción' }).click();
    await expect(f.getByRole('heading', { level: 1, name: 'Recibimos su ficha de inscripción' })).toBeVisible();
    expect(await f.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await family.close();

    // ── 4 · Ficha de inscripción y documentación: documents and payment ────
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: child })).toBeVisible();
    const docs = await openCard(page, 'documentacion', '4.');
    await expect(docs).toContainText('Enviado');
    // Every document still missing arrives on paper.
    const physical = docs.getByRole('button', { name: 'Entregado en físico' });
    await expect(physical.first()).toBeVisible();
    for (let guard = 0; guard < 20 && (await physical.count()) > 0; guard += 1) {
      await physical.first().click();
      await page.getByRole('dialog', { name: 'Marcar como entregado en físico' }).getByRole('button', { name: 'Marcar entregado' }).click();
      await expect(page.getByRole('dialog', { name: 'Marcar como entregado en físico' })).toBeHidden();
    }
    await expect(docs.getByText('Documentos completos', { exact: true })).toBeVisible();
    await docs.getByRole('button', { name: /^Registrar pago$/ }).click();
    const pay = page.getByRole('dialog', { name: 'Registrar pago de inscripción' });
    await pay.getByLabel('Monto (MXN)').fill('9500');
    await pay.getByLabel('Referencia (opcional)').fill(`REF-${run}`);
    await pay.getByRole('button', { name: 'Registrar pago' }).click();
    await expect(docs.getByRole('list', { name: 'Pagos de inscripción' })).toContainText('9,500.00');

    // ── 5 · Examen: date, then «Aceptado» (no ficha box here any more) ─────
    const examen = await openCard(page, 'examen', '5.');
    await expect(examen.getByText('Ficha de inscripción', { exact: true })).toHaveCount(0);
    const exam = new Date();
    exam.setDate(exam.getDate() + 3);
    const examLocal = `${exam.getFullYear()}-${String(exam.getMonth() + 1).padStart(2, '0')}-${String(exam.getDate()).padStart(2, '0')}T09:00`;
    await examen.getByLabel('Fecha y hora del examen').fill(examLocal);
    await examen.getByRole('button', { name: 'Agendar examen' }).click();
    await expect(examen.getByRole('button', { name: 'Guardar cambios' })).toBeVisible();
    await stageIs(page, 'Examen');
    await expect(examen).toContainText('Pasa a «Inscripción».');
    await examen.getByText('Aceptado', { exact: true }).click();
    await examen.getByRole('button', { name: 'Guardar resultado' }).click();
    await stageIs(page, 'Inscripción');
    await expect(page.getByRole('group', { name: 'Siguiente paso' })).toContainText('Enviar resultado del examen');

    // ── 6 · Inscripción: the checks, then «Marcar como inscrito» ───────────
    const inscripcion = await openCard(page, 'inscripcion', '6.');
    await expect(inscripcion.getByRole('list', { name: 'Requisitos para inscribir' })).toContainText('Examen aceptado');
    await inscripcion.getByRole('button', { name: /Marcar como inscrito/ }).click();
    const enroll = page.getByRole('dialog', { name: /Marcar como inscrito/ });
    await enroll.getByLabel('Grupo (opcional)').fill('A');
    await enroll.getByRole('button', { name: 'Crear alumno y cuentas' }).click();
    const done = page.getByRole('dialog', { name: 'Alumno inscrito' });
    await expect(done.getByText(/Matrícula/)).toBeVisible();
    await expect(done.getByRole('list', { name: 'Cuentas de familia' })).toContainText(email);
    await done.getByRole('button', { name: 'Listo' }).click();
    await stageIs(page, 'Inscrito');

    // ── The ficha, in Excel and PDF ────────────────────────────────────────
    const detail = await (await request.get(`/api/v1/admissions/admin/cases/${caseId}/`, { headers: auth })).json();
    expect(detail.stage).toBe('inscrito');
    const fichaId = detail.ficha.id;
    for (const [fmt, label, type] of [['xlsx', 'Excel', 'spreadsheetml'], ['pdf', 'PDF', 'application/pdf']] as const) {
      await page.getByRole('button', { name: /Exportar ficha/ }).click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: new RegExp(label) }).click(),
      ]);
      expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${fmt}$`));
      const res = await request.get(`/api/v1/admissions/register/${fichaId}/ficha/export/`, { headers: auth, params: { fmt } });
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toContain(type);
      expect((await res.body()).byteLength).toBeGreaterThan(2_000);
    }
    // No horizontal scroll on the office's iPad.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  } finally {
    // Whatever happened above, the slot leaves the public calendar (a slot
    // with a booking cannot be deleted; an inactive one is never listed).
    await request.patch(`/api/v1/bookings/admin/slots/${slot.id}/`, { headers: auth, data: { is_active: false } });
  }
  const listed = await (await request.get('/api/v1/bookings/availability/', { params: { type: 'individual', from: date, to: date } })).json();
  expect((listed.results ?? listed).map((s: { id: number }) => s.id)).not.toContain(slot.id);
});
