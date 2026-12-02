# Build prompt: owner corrections 2026-12-01 (admissions, ficha, Caja, payments)

> Paste this whole file as the instruction to the build session. It is self-contained; the requirements behind it are in `docs/OWNER-POINTS-2026-12-01.md` (items A1-F3, decisions in section H2). Read that file first.

---

## 0. Role and mission

You are a senior delivery team in one session: product lead, UX writer, backend (Django/DRF), frontend (React/Vite/TanStack Query, Tailwind), QA and release engineer. Your mission is to build, fix and refine **every item A1-F3** of `docs/OWNER-POINTS-2026-12-01.md` for Colegio Interlaken's live platform (interlaken.edu.mx), applying the resolved decisions of its section H2 exactly. You deliver **seven pull requests** (work packages WP1-WP7 below), each built, tested and real-browser-verified, with green CI, and you **never merge or deploy**: the user approves each deploy separately.

## 1. Non-negotiable rules

1. **Live app, do no harm.** Production (VPS `ssh interlaken`, Supabase Postgres) is never written to, migrated or reconfigured by this work. Read-only production queries are allowed only when a work package says so, without printing personal data. No merge, no deploy, no `.env` change.
2. **One branch and one worktree per work package**, created from the latest `origin/master`:
   - `git -C D:/Github/interlaken worktree add D:/Github/ik-w<N> -b <branch> origin/master`.
   - Link dependencies with junctions (PowerShell `New-Item -ItemType Junction`) for `frontend\node_modules` and `backend\venv`.
   - At the end, remove the junctions **non-recursively** (`[System.IO.Directory]::Delete(path, $false)`) before anything else, and leave the folder.
   - Never recurse-delete a folder that may contain a junction.
3. **Tooling.**
   - Run Vite/Vitest/tsc/ESLint/build from PowerShell with the uppercase path `D:\Github\ik-w<N>\frontend`.
   - Backend tests from `backend/` in Git Bash with: `DJANGO_SETTINGS_MODULE=config.settings.development SQLITE_LOCAL=1 SECRET_KEY=ci-test-secret-key-not-for-production DB_NAME=test_interlaken DB_HOST=127.0.0.1 PYTHONPATH= LOYVERSE_API_TOKEN= GOOGLE_CALENDAR_SA_KEY= GOOGLE_CALENDAR_ID=` and `./venv/Scripts/python.exe -m pytest <paths> -p no:cacheprovider -o addopts="" -W ignore` (no `-n`).
   - Run targeted suites locally; CI runs the full suites on SQLite and PostgreSQL.
4. **Data and migrations.**
   - Migrations are additive and reversible.
   - A data migration must be safe on the production shape: 9 admissions files (2 Examen, 3 Documentación, 4 closed), 3 becas, 13 bookings.
   - Write a test that loads that shape and checks nothing is lost.
5. **Money paths** (cafetería, payments, Loyverse) keep their guarantees:
   - Loyverse first (`loyverse_push.write_points_locked`);
   - lock order top-up then wallet;
   - credit exactly once;
   - never a silent debit;
   - every existing money test stays green, including `check_money_queries`.
6. **Security and privacy.**
   - Every new admin endpoint declares `admin_area` or joins `ADMIN_ONLY` (`core/test_areas.py`).
   - Personal and medical data stay masked where they are today.
   - Family links stay single-use and never appear in internal copies.
   - Exports are audited and throttled like the existing ones.
7. **Copy.**
   - es-MX, «usted», no em-dashes.
   - Use `lib/plural.ts` for counts.
   - Labels and errors are short and specific.
   - Every user-visible string a non-developer may want to change follows the existing pattern (Ajustes templates / CMS help) where one exists.
8. **Quality gates per PR**, all green before reporting:
   - ruff, Black on new files, `makemigrations --check`;
   - tsc, ESLint 0 errors;
   - relevant Vitest and pytest suites;
   - `npm run build`, `check:ui`, `check:sw`, `check:budgets`;
   - the CMS manifest regenerated when CMS copy changes (`UPDATE_CMS_MANIFEST=1 npx vitest run src/cms/manifest.test.ts`).
9. **Real-browser QA is mandatory** (the user's rule).
   - Use a throwaway SQLite through a QA settings module in the session scratchpad, modelled on `scratchpad/owner1125/vis/qa_settings_vis.py`: fresh DB, `migrate` and `seed_demo`, every external service off, file email backend.
   - For Loyverse, a fake in-memory customer store in a `--noreload` runserver wrapper, modelled on `scratchpad/owner1127caja/run_qa_server.py`.
   - Drive it in Edge with Playwright (`NODE_PATH=<worktree>/frontend/node_modules`, `channel: 'msedge'`).
   - Check 0 console errors, at iPad (1024 px) and phone (390 px) widths, and save screenshots to `scratchpad/<wp>/shots/`.
   - Afterwards stop every server and delete the QA database and mail folder. **No test data anywhere.**
10. **Reporting.**
    - Write the report into the PR body **and** `scratchpad/<wp>/REPORT.md` **before** watching CI.
    - Then `gh pr checks <n> --watch --interval 45` once, fix failures, and update both.
    - Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
    - Never merge.

## 2. Execution plan

| Wave | Work packages (run in parallel, at most 3 at a time) | Why this order |
|---|---|---|
| 1 | WP1 process, WP2 ficha rules, WP5 Caja | Independent areas; WP1 is the foundation for WP3 |
| 2 | WP4 booking + becas report, WP6 payments email | WP4 touches `DiscountEditor`, which WP1 moves: start after WP1's PR is open and rebase onto it, or after merge |
| 3 | WP3 messages and documents | Depends on WP1 (new steps, ficha gate) and WP2 (ficha fields) |
| 4 | WP7 multi-child payment | Money path; alone, after WP6 (both touch `apps/payments`) |

Ports for QA servers: WP`N` uses Django `878N`, Vite `520N`.

Shared files that several WPs touch, in which you keep edits minimal and rebase carefully:
- `frontend/src/components/layout/navConfig.ts`
- `frontend/src/lib/areas.ts`
- `frontend/src/routes/ConsoleRoutes.tsx`
- `frontend/src/services/api.ts`
- `backend/apps/core/areas.py`
- `admissions/process.py`
- `process_messages.py`

---

## 3. Work packages

### WP1. Admissions process reorder (items B1, B2, B3). Branch `feat/admissions-steps-v2`
**Goal:** the Expediente follows the school's real process.

**Spec:**
1. **Stages.**
   - Order: `Informes → Visita guiada → Becas y descuentos → Ficha de inscripción y documentación → Examen → Inscripción` (+ `Cerrado`).
   - BE: add `Stage.BECAS` (label «Becas y descuentos») and rename the label of `documentacion` to «Ficha de inscripción y documentación».
   - Update `STAGE_ORDER`, `OPEN_STAGES`, `advance_to` (forward only), `set_stage`, `sync_stage_with_status` (legacy `status`), `next_action`, `enroll_gates`, pipeline and Kanban columns, stage counts, exports, `portal/analytics.py` funnel, and badges.
2. **Becas step.**
   - Card 3 holds `DiscountEditor` and «Otros acuerdos con la familia», moved from Documentación.
   - It is left with «Continuar» (when becas or agreements exist) or «Sin beca: continuar» (records that no beca was given).
   - Both are audited and advance to step 4.
3. **Ficha y documentación (step 4).**
   - Ficha box, `DocumentChecklist`, «Dispensar documentos», and the **«Pago de inscripción»** block moved from Inscripción (same component, same model `EnrollmentPayment`).
4. **Examen (step 5).**
   - Remove the «Ficha de inscripción» box from `ExamenCard.tsx`.
   - «Aceptado» moves the file to step 6 «Inscripción» (`update_examen`); «No aceptado» closes it as today.
   - New hint: «Pasa a «Inscripción».»
5. **Inscripción (step 6).** The «Para marcar como inscrito» checks (exam accepted, ficha sent, documents complete or dispensed, payment registered) and «Marcar como inscrito».
6. **Visit results (B2).** `PreRegistration.VisitOutcome`:

   | Value | Label | Hint | Effect |
   |---|---|---|---|
   | `llena_ficha` | «Asistió y llena ficha de inscripción» | «Pasa a «Becas y descuentos» y habilita la ficha.» | advance to Becas + enable the ficha link |
   | `pendiente` | «Asistió, queda pendiente» | «Sigue en «Visita guiada».» | stays |
   | `no_interesa` | «Asistió, no le interesa» | (as today) | closes |
   | `no_asistio` | «No asistió» | (as today) | reschedule or close |

   - Migrate stored `agenda_examen` to `llena_ficha`.
   - Align `apply_booking_outcome` and Visitas `Booking.Outcome`: «Se inscribirá» = `llena_ficha`; «Interesada» and «No por ahora» = `pendiente`; «No le interesó» closes. Update the Visitas help text.
7. **Ficha gate (B3).**
   - Replace `ficha_link_gate` / `check_ficha_link` / `MSG_NOT_ADMITTED`: the ficha link is allowed when the visit result is `llena_ficha`, or the file is in step 3 or 4.
   - Never for closed or enrolled files.
   - Delete the «Aceptado» admin-override flow and its texts (BE, `SendDialog`, `ExamenCard`, `DocumentacionCard`, `bulk._invite_plan`, legacy invite endpoint).
   - Update `case_detail.ficha_link`.
8. **Data migration** for production's 9 files:
   - Examen files without a ficha stay in Examen; the ficha box is no longer there, but the step-4 card and the ficha link remain reachable.
   - Documentación files (exam already Aceptado) map to «Inscripción» if their exam is Aceptado, otherwise to step 4.
   - Closed files stay closed.
   - Record each move in the audit history (actor `system:migration`).
   - Test it with a fixture reproducing that shape.

**Acceptance:**
- **Card order:** the Expediente shows six numbered cards in the new order; becas and agreements are in card 3, and the payment block is in card 4.
- **Ficha timing:** staff send the ficha link right after «Asistió y llena ficha de inscripción», before any exam.
- **Transitions:** «Aceptado» leads to «Inscripción», and «No aceptado» closes the file.
- **Migration:** the 9-file migration test passes, and the pipeline and analytics counts add up.

**Real browser:** a file goes through Informes, Visita («Asistió y llena ficha»), Becas (add a beca), Ficha (send link, register payment), Examen (Aceptado), Inscripción («Marcar como inscrito»). A second file closes with «No le interesa», and a third stays «queda pendiente».

### WP2. Ficha rules and printed ficha (C1-C7, B5). Branch `feat/ficha-rules-v2`
**Spec** (rules live in `admissions/ficha_schema.py`, which drives both the server and the React form; keep it the single source):
1. **C1. Parents.** In `_guardian()`, only `first_names` and `last_name_paternal` stay required. Celular, correo, office phone and extension, birth date, sex, civil status, education, occupation and CURP become optional, keeping format validation when filled. Keep «No aplica», `GLOBAL_RULES` (at least one parent or tutor) and the required `contact_phone` of the person filling the ficha.
2. **C2. CURP never blocks.**
   - `normalize_curp` / `curp_agreement_errors` produce **warnings**: length, format, check digit, date and sex disagreement.
   - Save and submit succeed.
   - The CURP is stored uppercase without spaces.
   - Frontend `CurpField` shows the warning in amber with «Revise la CURP: …».
   - Auto-fill from a valid CURP stays.
   - Expose `curp_warnings` in the ficha and the Expediente: a «CURP con advertencia» marker.
   - Staff and families are both covered.
3. **C3. Age.**
   - `eligibility.py`: the rule applies only to Maternal (2), 1° Preescolar (3), 2° (4), 3° (5). It is a **minimum** age reached by 31 December of the cycle's first year.
   - No rule for Primaria or Secundaria.
   - Apply it everywhere it is used: ficha submit, old public pre-registro, imports, frontend hint, CMS `ageHint` copy.
   - Keep `_validate_child_dob` (future date, or older than 25) with the text «Revise la fecha de nacimiento del alumno».
4. **C4.** `address_between_streets` required.
5. **C5.** Estatura and peso required (keep ranges and encryption).
6. **C6.** `previous_school` required, with the option «Primer ingreso escolar (no tiene escuela anterior)» (stored as a flag plus empty text). Prefill it from the file's «Colegio de procedencia» when the ficha starts.
7. **C7.**
   - Print the family's celular (`contact_phone`) on the printed 2021 form: choose a free cell near the contact data in `ficha_export/cellmap.py`, and keep Excel = PDF.
   - Show it in the Expediente header.
8. **B5. Beca box.**
   - Top of page 1 of the printed ficha: «Beca / descuento asignado» with type, value («50 %» / «$1,500»), duration in words («1 ciclo, agosto 2027 a junio 2028»), «Autorizó».
   - Several lines if several becas; «Sin beca ni descuento» if none; voided ones are excluded.
   - Update the template and `ficha_fingerprint.json` deliberately, and keep the rest of the layout unchanged.
   - Tests prove the box content for 0, 1 and 2 becas.

Fichas already submitted are never invalidated by new required fields. Rules apply to saves after the deploy, and staff can still open old ones.

**Real browser:**
- Fill a ficha with only the mother's name (father «No aplica»).
- Enter a CURP with a wrong check digit and save (warning, not blocked).
- Choose 2° Primaria for a 9-year-old: no age block.
- Choose 1° Preescolar for a 2-year-old: blocked with the preescolar message.
- Leave «Entre calles», estatura and peso empty: required messages.
- Choose «Primer ingreso escolar».
- Download the PDF and Excel with a beca: box at the top, celular printed.

### WP3. Messages, documents, cuotas (B6-B11, F1-F3). Branch `feat/admissions-messages-v2`, start after WP1 is merged
1. **B6. Editable messages.**
   - `SendDialog` shows the rendered message for this family in an editable textarea, with a preview, «Restablecer», and a character counter.
   - The edited text is sent only to this family.
   - `ActionSerializer` gets optional `text` (sanitised, max length), and the history stores the sent text.
   - Links and buttons stay generated by the app: placeholders such as `{liga}` stay required, otherwise the link line is appended as today.
   - Applies to send-costs, send-visit-link, send-ficha-link, send-exam-date and send-exam-result.
2. **B7. Accepted result email.** Keep «¡Felicidades, {tutor}! {alumno} fue aceptado/a en el {colegio} para cursar {grado} en el ciclo {ciclo}.» Then:
   - With an active beca or descuento: «Recuerde que debe cubrir el costo de inscripción y gastos administrativos durante los próximos 15 días para poder respetar la promoción asignada.»
   - Without: «Recuerde que debe cubrir el costo de inscripción y gastos administrativos durante los próximos 15 días para asegurar su lugar.»
   - Remove the ficha paragraph, «Si tiene dudas, con gusto le ayudamos.», the «Llenar la ficha de inscripción» button and the fallback link.
   - Add the button **«Subir documentación»** with the single-use documents link (B9), and a fallback link line for it.
   - The not-accepted email is unchanged.
   - Update `DEFAULTS`, the Ajustes templates and `render_emails` previews.
3. **B8. Internal copy of enrolments.**
   - Ajustes card «Avisos de nuevos inscritos»: per level (Preescolar, Primaria, Secundaria) plus «Dirección», up to 5 school addresses each, validated.
   - When sending the result email and when «Marcar como inscrito», an «Enviar copia a» list pre-ticks that level's addresses.
   - The internal email «Nuevo inscrito: {alumno}, {grado}, ciclo {ciclo}» never contains family links. Audited.
4. **B9. Documents link.**
   - «Enviar liga para subir documentos» in step 4 and in the checklist header (email / WhatsApp / copy).
   - Allowed once a Registration (ficha) exists, submitted or not. If none exists, explain and offer «Enviar liga de la ficha».
   - Reuse `RegistrationDocumentsReminderView` / `send_family_documents_links` logic, keeping single-use tokens. Delete the dead `documents-link` and `request-docs` endpoints and their unused frontend helpers.
5. **B10. Cuotas PDF.**
   - `cuotas_pdf.level_document`: rows «Inscripción de nuevo ingreso» (`cuota`), «Gastos administrativos» (`gastos_administrativos`), «Total de inscripción».
   - The bono «Sigue con nosotros»: «Reinscripción» plus «Gastos administrativos» plus its total.
   - Same figures as the public Costos page; check that page shows the same split and adjust if needed.
6. **B11.** In `SendDialog`, show the link with «Copiar liga» on the channel step for cuotas and the visit link, and keep it on the result screen.
7. **F1.** Format names with capitals in every email and document greeting (`Paola Maya Cabello`, `Alexander de Alba Maya`, keeping Spanish particles «de», «del», «la», «y» lowercase inside names). The stored data is untouched.
8. **F2.** The exam-date template uses `{fecha_resultados}` when set: «Los resultados se entregan el {fecha_resultados}.»
9. **F3.** The Expediente shows «Fecha límite de pago: {fecha}» (result-email date plus 15 days) on files with an accepted exam and no payment registered, with an amber marker when 3 days or less remain.

**Real browser:**
- Edit and send the exam-date email; check the mail file.
- Send the accepted result with and without a beca; check the text and the «Subir documentación» link opens the documents page.
- Set Ajustes «Avisos de nuevos inscritos» and enrol; check the internal copy has no family link.
- Send the documents link before the ficha is submitted.
- Download the cuotas PDF.

### WP4. Visit booking and becas report (A1-A3, B4). Branch `feat/booking-grade-becas-report`
1. **A1.**
   - `visita.tsx`: «Nombre del alumno» and «Grado de interés» required; the grade is a `<select>` of `GRADE_OPTIONS`.
   - `BookingCreateSerializer`: `child_name` required, `child_grade` ∈ `GRADE_LEVEL`.
   - Open-school signup and the WhatsApp bot ask for the grade in their channel and normalise it (A3), never block on free text.
   - Update CMS copy and the manifest.
2. **A2.** For Maternal and 1°-3° Preescolar, a required «Fecha de nacimiento» appears. It is stored in the additive `Booking.child_dob`, and the minimum-age note from WP2 C3 shows as information. `_booking_prefill` and `AdminBookingAdmissionsView` copy it to `PreRegistration.child_dob`.
3. **A3.**
   - `normalize_grade` understands abbreviations, ordinals and «kinder N». Parametrised tests use the production samples: «4 PRIM» → «4° Primaria», «1 sec» → «1° Secundaria», «KINDER2» → «2° Preescolar», «4to de primaria», «2 SECUNDARIA», «1 PRIMARIA».
   - «Preescolar» alone stays empty.
4. **B4.**
   - `AdmissionDiscount.Kind` gets `beca_gastos_admin` «Beca en gastos administrativos», which also prints in the B5 box.
   - New audited export «Becas y descuentos» (xlsx default, pdf, csv), admins plus the `admisiones` area.
   - Columns: Alumno, Grado, Ciclo, Tutor, Tipo, Valor, Duración, Meses, Autorizó, Nota, Registrado por, Fecha, Estado, Motivo de anulación.
   - Filters: ciclo, tipo, rango de fechas, estado.
   - Button «Exportar becas y descuentos» in Admisiones.
   - If WP1 is not merged yet, rebase onto its branch for `DiscountEditor`.

**Real browser:**
- Book a visit for 2° Preescolar with a birth date.
- Try without a grade (blocked).
- Pass an old booking whose grade text was «4 PRIM» to Admisiones: the grade is prefilled.
- Add a «Beca en gastos administrativos», export the Excel and check the rows.

### WP5. Caja: name search, printable report, «Transferencia» (D1, D2, Q15). Branch `feat/caja-search-report`
1. **D1. Name search.**
   - `caja.lookup` accepts a code (as today, auto-select only on a single exact code match) **or** a name: 3+ characters, accent- and case-insensitive, matching first and last names, at most 20 results, active accounts only, staff marked «Personal».
   - Name matches never auto-select: the list shows photo, name, grade and group, matrícula and balance, and staff must choose one.
   - Placeholder «Escanee la credencial, escriba la matrícula o el nombre».
   - The audit records `found_by: code|name`.
2. **«Transferencia»** (Q15).
   - New desk method `transfer` «Transferencia», reference required («Folio o clave de rastreo»).
   - Verified like card and link («Por verificar»).
   - Counted as its own channel «Recepción · transferencia» in corte de caja, Ingresos and receipts.
   - Migration additive (choices).
3. **D2. Printable report.**
   - `AdminIngresos`: presets «Hoy», «Esta semana» (Monday to today), «Este mes», «Mes anterior», «Rango de fechas», plus an «Imprimir» button.
   - Print layout (`@media print`, Letter):
     - school header, title «Ingresos de cafetería», period, printed by and at;
     - totals by channel (Portal; Recepción efectivo / tarjeta / liga / transferencia; Caja de cafetería POS), number of top-ups, total;
     - the per-day table;
     - notes (pendiente de cargar en Loyverse, por verificar).
   - Caja screen gets a link «Reporte de ingresos».
   - Users with only the `caja` area get a **desk-only** version (their own recepción totals, by range, printable). The full report stays with admins and the `cafeteria` area (check `core/test_areas.py`).

**Real browser:**
- Search «olivia» (two matches, none auto-selected).
- Record a «Transferencia» with a folio.
- Open Ingresos «Esta semana» and «Imprimir»; check the print preview fits Letter.
- A Caja-only user prints their desk report.

### WP6. Payments email and automatic resolution (D4). Branch `feat/banorte-attempts-autoresolve`
1. **Auto-resolve on MultiCobros upload** (`payments/multicobros_report.py`):
   - For each unanswered attempt (`needs_review_q`) whose date plus 2 business days is covered by the uploaded report's date range:
     - not present (by control number or referencia): close as «No cobrado (no aparece en MultiCobros)» through a new `reconcile_not_charged` path (audited, actor = uploader);
     - present and approved: settle through the existing `reconcile_approved` path (credits the child exactly once).
   - Show a summary after the upload: «N intentos cerrados como no cobrados, M acreditados».
2. **Email** (`banorte_pending_report`):
   - Two sections, «Aprobadas por verificar en MultiCobros» and «Intentos sin respuesta del banco (pueden haberse cobrado)».
   - An item is reported once and reminded at most once after 24 h. Resolved items never appear again.
   - Footer: «Los pagos rechazados por el banco no aparecen en este correo.»
   - Never email when nothing is pending.
3. Tests: covered and not covered dates, present and absent, double upload idempotent, a later approved payment of the same child does not by itself close an attempt, email sections and reminder limits.

**Real browser:** upload a sample MultiCobros file in Depósitos; the attempts it doesn't contain close, the approved one credits, and the summary toast is correct.

### WP7. One payment for several children (D3). Branch `feat/multi-child-topup`, alone, after WP6
1. **Data.** An additive model linking one `Payment` to several `TopUpRequest` rows (e.g. `PaymentTopUp(payment, topup, amount)`), keeping `Payment.related_topup` for single-child payments (backward compatible). The sum of the parts equals `payment.amount`, enforced.
2. **Flow.**
   - Portal top-up wizard step «Alumno y monto» becomes «Alumnos y montos»: each linked child with an amount field (min $20, max the portal maximum per child), a running total, at least one child.
   - One Banorte checkout for the total.
   - On approval (`settlement`), each child's top-up is pushed to Loyverse independently through the existing push path.
   - The result page lists each child's outcome (loaded, waiting, failed). A failed child goes to «Por aplicar» like today.
3. **Control number.** `new_control_number` becomes `IK{payment.pk}-{matrícula or 'MULTI'}-{random}`, within Banorte's 30 characters, unique (DB constraint kept), following Banorte's «MATRICULA-…» advice. `customerRef2` is «VARIOS» for multi-child.
4. **Verification and refunds.**
   - MultiCobros verification stays per payment and marks all its top-ups.
   - A refund refunds the whole payment: each loaded child gets an unload or adjustment through the existing refund path.
   - Ingresos counts the payment once, under Portal.
5. **Hint.** When a family pays the same amount for a second child within 30 minutes, show «Para que el banco no retenga el segundo pago, recargue a varios hijos en un solo pago.»
6. **Tests:**
   - the full payments, cafetería and push suites;
   - multi-child approve, decline and expire;
   - partial Loyverse failure;
   - verify, refund;
   - Ingresos counts it once;
   - money-query budget.

**Real browser:** a parent with two children pays $100 + $100 in one checkout, using the Banorte sandbox simulation already used in tests or the fake gateway. Both balances rise, the fake Loyverse matches, and the receipt lists both.

---

## 4. Definition of done (every WP)
- Every item of the WP meets its acceptance criteria in `OWNER-POINTS-2026-12-01.md`.
- Quality gates green.
- Real-browser run complete with screenshots.
- No test data left.
- CI 7/7 green.
- PR open, not merged.

## 5. Final report (per WP, in the PR body and REPORT.md)
PR number and URL, branch, commit, items covered, files changed, migrations (and what the data migration does to production's records), test counts, real-browser checks with screenshot paths, open risks, and the exact deploy notes (migrations, settings, crontab, post-deploy steps). Then stop.

## 6. After all PRs (only with the user's explicit OK, one deploy per OK)
Back up the database (`backup-db.sh`), merge, deploy (`nohup setsid ./deploy.sh`), then verify read-only (health, money check, migrations, new screens live, 0 errors). Update `docs/OWNER-POINTS-2026-12-01.md` with what shipped and draft a short message to Rene in the user's voice («I», no em-dashes) including Q14 (ask Banorte when held payments are released).
