# Client corrections record, v2 (Rene, Colegio Interlaken, 28 Nov to 1 Dec 2026)

**Sources, all re-read page by page:**
- PDF «Observaciones de la plataforma para admisiones» (pages 1 to 11; page 11 is blank).
- 11 WhatsApp screenshots (28 Nov to 1 Dec).

**Method:**
- Every point is listed once, and duplicates are merged and cross-referenced in the traceability table (section G), so nothing is left out.
- Every «Today» line was checked in the code (master 78b06517) and, where data matters, in production with read-only queries. Nothing was changed.

**Client priority:** «I need to finish first the portal, correct everything, add what we find that is missing» (WhatsApp 3:28 PM). Admissions (sections A, B, C) goes first.

**Legend:**
- Type: BUG (wrong today), CHANGE (built as agreed, the school now wants it different), NEW (does not exist).
- Priority: P1 (before more families use admissions), P2 (soon), P3 (when convenient).
- Roles: BE backend, FE frontend, UX copy and layout, QA tests.
- All new copy is in es-MX «usted», without em-dashes.

---

## A. Visit booking (public page /agendar-visita and «Pasar a Admisiones»)

### A1. Child's name and grade mandatory (CHANGE, P1)
- **Source:** PDF p.1, «Cambiar campos nombre del alumno y grado a que sean OBLIGATORIOS».
- **Today:**
  - «Nombre del alumno (opcional)» and «Grado de interés (opcional)»; the grade is free text.
    - FE: `frontend/src/cms/sections/visita.tsx` schema L117-123, input L397.
    - BE: `bookings/models.py` L112-117, `BookingCreateSerializer`.
  - Production: 4 of 13 bookings have no child name.
- **How:**
  - FE: both required. The grade becomes a **select** with the school's grades (Maternal, 1°-3° Preescolar, 1°-6° Primaria, 1°-3° Secundaria), the same list the Expediente uses (`GRADE_OPTIONS`). Remove «(opcional)» from both labels.
  - BE: `child_name` required, and `child_grade` must be a value of `GRADE_LEVEL`. Apply the same rule to the open-school («Puertas Abiertas») signup and the WhatsApp bot, which asks for them in the chat.
- **Why:** admissions must know who is coming and for which grade, and free text cannot be read reliably (see A3).
- **Done when:** a booking cannot be confirmed without a name and a listed grade; the stored grade is canonical, e.g. «4° Primaria».

### A2. Birth date when the grade is preescolar (NEW, P1)
- **Source:** PDF p.1, «En caso de ser preescolar solicitar fecha de nacimiento».
- **Today:** the booking never asks for a birth date. It exists only in the ficha and in `PreRegistration.child_dob`.
- **How:**
  - When the chosen grade is Maternal or 1°-3° Preescolar, show a required «Fecha de nacimiento».
  - BE: an additive `Booking.child_dob`.
  - «Pasar a Admisiones» copies it into the file.
  - Next to it, show the C3 age note as information; it never blocks the booking.
- **Done when:** the field shows only for those grades, is stored, and reaches the Expediente.

### A3. «Pasar a Admisiones» does not fill in the grade (BUG, P1)
- **Source:** PDF p.2, «Cuando traspaso un alumno de VISITAS a ADMISIONES, NO SE LLENA automáticamente el grado, corregir esto». The screenshot shows «Elija el grado» and «Al agendar escribió «4 PRIM»».
- **Today:** `normalize_grade` (`admissions/ficha_schema.py` L131-144) only knows the whole words «preescolar», «primaria» and «secundaria». Real production texts it misses: «4 PRIM», «1 sec», «Preescolar», «KINDER2».
- **How:**
  - Extend `normalize_grade`:
    - abbreviations: prim, pri, prima, sec, secu, prees, pre, kinder, kínder, k1-k3, mat, maternal;
    - ordinal words: primero to sexto, «cuarto de primaria»;
    - «2 de kinder».
  - Unit tests built from the real production samples.
  - A1 prevents it for new bookings; this fixes existing bookings and the WhatsApp path.
- **Done when:**
  - «4 PRIM» gives «4° Primaria», «1 sec» gives «1° Secundaria», and «KINDER2» gives «2° Preescolar».
  - A text with no grade number («Preescolar») stays empty and the hint still shows.

---

## B. Admissions file (Expediente): process, becas, emails, documents

### B1. New step order (CHANGE, P1, the largest item)
- **Sources:**
  - PDF p.4, «BECAS Y DESCUENTOS TIENE QUE IR … ENTRE 2. VISITA GUIADA Y 3. EXAMEN».
  - PDF p.6, «Cambiar [4. Documentación y acuerdos por] Ficha de Inscripción y documentación» and «MOVER BECAS DESPUÉS DE AGENDAR VISITA».
  - PDF p.7, «PAGO DE INSCRIPCIÓN DEBE IR EN EL MISMO ESPACIO DE FICHA DE INSCRIPCIÓN».
  - PDF p.8, «DESPUÉS DE FICHA DE INSCRIPCIÓN SE PONE EL PASO DE EXAMEN».
- **Today:**
  - `STAGE_ORDER = [Informes, Visita guiada, Examen, Documentación y acuerdos, Inscrito]` (`admissions/process.py` L71).
  - Becas and «Otros acuerdos» sit in Documentación (`DocumentacionCard.tsx` L150-164).
  - «Pago de inscripción» sits in «5. Inscripción» (`InscripcionCard.tsx` L77-107).
  - An exam «Aceptado» moves the file to Documentación.
  - Production: 9 files (2 Examen, 3 Documentación, 4 closed).
- **New order and content:**

  | # | Step | Contains |
  |---|---|---|
  | 1 | Informes | unchanged |
  | 2 | Visita guiada | unchanged, new results (B2) |
  | 3 | Becas y descuentos | the beca editor + «Otros acuerdos con la familia» |
  | 4 | Ficha de inscripción y documentación | ficha, documents checklist and «Pago de inscripción» |
  | 5 | Examen | date, emails and result, **without** the ficha box (B3) |
  | 6 | Inscripción | the «Marcar como inscrito» checks |

- **How:**
  - BE:
    - add a new `Stage` value for Becas;
    - rename Documentación to «Ficha de inscripción y documentación»;
    - update `STAGE_ORDER`, `OPEN_STAGES`, `advance_to` (forward only), `update_examen` (Aceptado → step 6, No aceptado → closed), `enroll_gates`, `next_action`, the legacy `status` sync, pipeline, exports and analytics (`portal/analytics.py`).
  - Data migration: move the 9 production files, keeping exam results, fichas and payments, and never moving a file backwards in a way that loses information.
  - FE:
    - reorder and renumber the cards in `AdminCase.tsx`;
    - move `DiscountEditor` and the agreements box into card 3, and the payment block into card 4;
    - update pipeline (Kanban) columns, `caseStages.ts` labels, stage counts, and the Examen hint «Pasa a «Documentación y acuerdos» y habilita la ficha…».
  - QA: every transition, the migration run on a copy of production data, exports, badges and analytics.
- **Why:** this is the school's real process. Visit, agree the beca, the family fills the ficha, uploads documents and pays, then the exam.
- **Open question Q1:** is «Becas y descuentos» a step the file must pass through, or only a card in that position? Recommended: a step that can be left with one click («Sin beca: continuar»), so the pipeline shows who is waiting for a beca decision.

### B2. Visit result options (CHANGE, P1)
- **Source:** PDF p.3:
  - «En RESULTADO DE VISITA AGREGAR UNA OPCIÓN QUE DIGA ASISTIÓ Y QUEDA PENDIENTE»;
  - «Cambiar Asistió [y agenda examen] por Asistió y llena ficha de inscripción (activar ficha de inscripción para enviar)».
- **Today:**
  - The options are «Asistió y agenda examen» (moves to Examen), «Asistió, no le interesa» (closes) and «No asistió» (reschedule or close).
    - `PreRegistration.VisitOutcome`, `process.update_visita` L312-360, `VisitaCard.tsx` L121-139.
  - Visitas › «Resultado de la visita» uses its own list (Interesada / Se inscribirá / No por ahora / No le interesó), mapped by `apply_booking_outcome`.
- **New options:**

  | Option | Effect |
  |---|---|
  | «Asistió y llena ficha de inscripción» | moves to step 3 and **enables the ficha link** (B3) |
  | «Asistió, queda pendiente» (new) | stays in «Visita guiada», not closed |
  | «Asistió, no le interesa» | closes the file (unchanged) |
  | «No asistió» | reschedule or close (unchanged) |

- **How:**
  - New enum values, plus migrating the stored `agenda_examen` to «llena ficha».
  - New hint texts under each option.
  - Align Visitas: «Se inscribirá» means «llena ficha»; «Interesada» and «No por ahora» mean «queda pendiente».
- **Done when:** each option moves the file as described, the old value is migrated, and the history reads correctly.

### B3. The ficha no longer waits for the exam (CHANGE, P1; follows B1 and B2)
- **Sources:** PDF p.3 («activar ficha de inscripción para enviar») and PDF p.8 («QUITAR» the «Ficha de inscripción» box shown inside the Examen card).
- **Today:**
  - The ficha link is locked until the exam is «Aceptado»: `process.ficha_link_gate`, `MSG_NOT_ADMITTED`, and `check_ficha_link` with an admin override that needs a reason.
  - FE: the lock appears in `ExamenCard.tsx` L178-208, `DocumentacionCard.tsx` and `SendDialog.tsx`.
- **How:**
  - The ficha link is allowed once the visit result is «Asistió y llena ficha de inscripción», or whenever the file is in step 3 or 4.
  - Remove the ficha box from the Examen card, and the «Aceptado» override flow and its texts.
  - Closed and enrolled files never get a link (kept).
- **Done when:** staff send the ficha right after the visit, the Examen card has no ficha box, and tests cover the new rule.

### B4. Becas y descuentos: new type and an Excel report (NEW, P1)
- **Sources:**
  - PDF p.5, «EN TIPOS DE DESCUENTO AGREGAR BECA EN GASTOS ADMINISTRATIVOS».
  - PDF p.4, «I NEED TO BE ABLE TO GET AN EXCEL REPORT OF ALL THE BECAS AND DESCUENTOS I GAVE AND TO WHOM».
- **Today:**
  - `AdmissionDiscount.Kind` has only inscripción, beca en colegiatura and descuento en colegiatura.
  - There is no report; only the technical admin panel lists them.
  - Production has 3 becas.
- **How:**
  - Add the type «Beca en gastos administrativos».
  - New export (Excel, plus PDF and CSV), audited like every export:
    - columns: alumno, grado, ciclo, tutor, tipo, porcentaje o monto, duración y meses, autorizó, nota, registrado por y fecha, estado (vigente / anulada y motivo);
    - filters: cycle, type, dates, status.
  - FE: an «Exportar becas y descuentos» button in Admisiones.
- **Done when:** the Excel lists every beca, whom it went to, its value and duration, and who authorised it. Voided ones are marked, not hidden.

### B5. Printed ficha shows the beca at the top (NEW, P1)
- **Source:** PDF p.7, «La ficha de inscripción se debe poder imprimir … TENGA UN CUADRO DONDE AUTOMÁTICO SE LLENE CON LA BECA ASIGNADA Y POR CUÁNTO TIEMPO» and «Poner automáticamente en la parte de arriba de la ficha».
- **Today:**
  - The ficha prints as the school's 2021 Excel form and an identical PDF (`ficha_export/`, three Letter pages, protected by a fingerprint test).
  - There is no beca anywhere on it.
- **How:**
  - A box at the top of page 1, «Beca / descuento asignado», filled from the file's active becas: type, value, duration in words («1 ciclo, agosto 2027 a junio 2028») and who authorised it.
  - With no beca, it reads «Sin beca ni descuento».
  - Update `cellmap.py`, the template and the fingerprint on purpose. Excel and PDF stay identical, and the rest of the form does not move.
- **Done when:** printing a ficha with a beca shows it at the top.

### B6. Edit any Expediente message before sending (NEW, P1)
- **Source:** PDF p.9, «I NEED TO BE ABLE TO EDIT THIS TEXT BEFORE SENDING IT» (the «Fecha del examen de admisión» email).
- **Today:**
  - Not possible: `SendDialog.tsx` shows only an intro and the channel.
  - The text comes from the global templates in Ajustes › «Mensajes del expediente».
- **How:**
  - The send dialog shows this family's message in an editable box, with a preview and «Restablecer».
  - The edited text goes to this family only; the template is unchanged.
  - The history keeps what was actually sent.
  - BE: `ActionSerializer` accepts an optional `text`, sanitised; the link and button stay controlled by the app.
  - Applies to all five messages: cuotas, liga de visita, ficha, fecha de examen, resultado.
- **Done when:** staff edit the exam-date email, the family receives the edited version, and the Ajustes template is unchanged.

### B7. Exam result email: new ending and a documents button (CHANGE, P1)
- **Source:** PDF p.10, «Quitar la parte seleccionada y cambiarla por»:
  - «Recuerda que debes cubrir el costo de inscripción y gastos administrativos durante los próximos 15 días para poder respetar la promoción asignada.»
  - «En lugar de un botón para llenar la ficha de inscripción, un botón que los lleve a DOCUMENTACIÓN, donde puedan subir la información.»
  - The selected part covers: «Para continuar con la inscripción, llene su ficha … (vence el …)», «Si tiene dudas, con gusto le ayudamos», the «Llenar la ficha de inscripción» button and the fallback link.
- **Today:** the accepted text invites the family to fill the ficha (link valid 14 days), with that button (`process_messages.send_exam_result` L541-589, `DEFAULTS` L89-93).
- **How:**
  - Keep the congratulations line.
  - Replace the selected part with «Recuerde que debe cubrir el costo de inscripción y gastos administrativos durante los próximos 15 días para poder respetar la promoción asignada.»
  - Add a «Subir documentación» button that opens the family's documents page with a single-use link (the same link as B9).
  - The not-accepted email is unchanged. Editable before sending (B6).
- **Open questions:**
  - Q2: «usted» (recommended, like the whole site) or «tú», as written?
  - Q3: when there is no beca or promotion, use «para asegurar su lugar». Recommended.
  - Q4: keep a short closing such as «Si tiene dudas, con gusto le ayudamos». Recommended.

### B8. Copy the enrolment notice to teachers and sections (NEW, P2)
- **Source:** PDF p.10, «Tener la opción para reenviar el correo a profesores o secciones del colegio que requieran saber quién ya está inscrito».
- **Today:** emails go only to the family; there is no copy or forward.
- **How:**
  - Ajustes gets a new list «Avisos de nuevos inscritos» per level (Preescolar, Primaria, Secundaria, Dirección…), with one or more school addresses each.
  - In the result email and when marking «Inscrito», add «Enviar copia a:» with that level's sections preselected and editable.
  - The copy is an internal notice («Nuevo inscrito: alumno, grado, ciclo»). It never contains the family's private links.
- **Done when:** the chosen sections receive the notice, and the family's link is never in it.

### B9. Button to send parents the documents upload link (NEW, P1)
- **Source:** WhatsApp 6:26 PM, «We need a button to send parents a link to where they can upload the files». The screenshot shows the Expediente document checklist.
- **Today:**
  - Only «Recordatorio de faltantes» exists (`DocumentChecklist.tsx` L145-160). It is disabled until the family submits the ficha, and when nothing is missing.
  - Two older endpoints (`documents-link`, `request-docs`) are not used by any screen.
- **How:**
  - A visible «Enviar liga para subir documentos» button in step 4 and in the checklist: by email, WhatsApp or copy, with the single-use link.
  - Allowed as soon as a ficha record exists, even before submission. With no ficha yet, it says so and offers to send the ficha link.
  - Reuse one endpoint and remove the unused one.
- **Done when:** staff send the link at any time once the ficha has started, and the family lands on their child's documents page.

### B10. Cuotas PDF: inscripción and gastos administrativos as separate lines (CHANGE, P1)
- **Source:** PDF p.2, «INFORMES: en el botón de enviar cuotas de nuevo [ingreso] (…/admissions/cuotas/secundaria.pdf): desglosar Inscripción de nuevo ingreso / Gastos administrativos».
- **Today:**
  - `cuotas_pdf.py` L155-166 prints a single «Inscripción nuevo ingreso» row with the summed amount; the split only appears in small detail text.
  - Both figures already exist in Costos y precios (`EnrollmentFee.cuota`, `.gastos_administrativos`).
- **How:**
  - Two rows with their own amounts, «Inscripción de nuevo ingreso» and «Gastos administrativos», plus «Total de inscripción».
  - Check the public Costos page shows the same.
- **Open question Q5:** should the reinscription bono «Sigue con nosotros» be split the same way?

### B11. WhatsApp option: link to copy (CHANGE, P2; confirm the screen)
- **Source:** PDF p.2, «Cuando aparece esta pantalla en la opción de whats … poner la liga para copiarla».
- **Today:** after choosing WhatsApp, the result screen already shows the message and the bare link, each with a copy button (`SendDialog.tsx` SendDone L281-335). Before choosing, the link is not visible.
- **How:** show the link with «Copiar liga» on the dialog itself, before choosing a channel, for the cuotas and the visit link.
- **Open question Q6:** which screen Rene meant; a screenshot would settle it.

---

## C. Ficha de inscripción (the family's online form)

### C1. Parents' data optional except the name (CHANGE, P1)
- **Source:** WhatsApp 6:03 PM, «ALL THIS INFORMATION HAS TO BE OPTIONAL … SOMETIMES THERE IS A FATHER, BUT IT'S NOT PRESENT, SO WE REGISTER THE NAME AND WHATEVER INFORMATION WE HAVE … BOTH FOR MOTHER AND FATHER». The screenshot highlights Contacto: Celular, Correo electrónico, Teléfono de oficina, Extensión.
- **Today:**
  - In each parent block (`ficha_schema._guardian` L419-482), these are required: Celular, Correo, Fecha de nacimiento, Sexo, Estado civil, Grado académico, Ocupación, and the CURP when born in México.
  - Each block has «No aplica», and at least one parent or tutor is required.
- **How:**
  - Only «Nombre(s)» and «Apellido paterno» stay required in each parent block. Everything else becomes optional, still format-checked when typed.
  - Keep «No aplica» and the «at least one parent or tutor» rule.
  - The family remains reachable: the «Celular» of the person filling the ficha stays required.
- **Open question Q7:** Rene circled the Contacto box, but his message says «whatever information we have». Recommended: the whole parent block optional except the name.

### C2. CURP never blocks (CHANGE, P1)
- **Sources:**
  - WhatsApp 6:04 PM, «REMOVE ANY PROHIBITION TO THE CURP, SO IT WON'T LOCK TO ADVANCE IF IT RECOGNIZES A CURP DIFFERENT THAN EXPECTED».
  - WhatsApp 5:55 PM, «SOMETIMES KIDS HAVE 2 OR 3 CURPS … THE RIGHT ONE IS NOT ALLOWING TO WRITE IT HERE». Read as «should NOT have lock»; the screenshot shows the error «El último dígito de la CURP no corresponde a los demás».
- **Today:**
  - The CURP format, check digit and agreement with the birth date and sex **block** saving and advancing, for families and staff alike.
  - Code: `validators.py` L139-218, `ficha.py` L201-236 and L547-553, `lib/curp.ts`, `CurpField`.
- **How:**
  - Every CURP check becomes a visible warning, never an error, both in the server and in the form.
  - The CURP is stored as typed (uppercase, spaces removed).
  - Auto-filling the birth date, sex and state from a valid CURP stays.
  - The Expediente shows «CURP con advertencia» so staff review it.
- **Open question Q8:** accept a CURP of the wrong length, with a warning? Recommended: yes.

### C3. Age rule only for preescolar (CHANGE, P1)
- **Sources:**
  - WhatsApp 5:52 PM, «The condition should only be on Preescolar: Maternal 2 years old before December 31; 1 Preescolar 3; 2 Preescolar 4; 3 Preescolar 5».
  - WhatsApp 5:50 PM, «KIDS HAVE DIFFERENT AGES IN PRIMARIA AND SECUNDARIA, WE CAN'T HAVE THIS LOCK».
- **Today:**
  - `eligibility.py` requires an exact age for every grade, Maternal 2 through 3° Secundaria 14.
  - It blocks the family's submit, shows a warning on the form, and blocks the old public pre-registro.
- **How:**
  - The rule applies to Maternal and 1°-3° Preescolar only: «must have turned 2 / 3 / 4 / 5 by 31 December of the cycle's first year».
  - Primaria and Secundaria have no age rule.
  - Apply the same everywhere: ficha, old pre-registro, imports and the booking note (A2).
- **Open questions:**
  - Q9: is the preescolar age a minimum (an older child is allowed) or exact? Recommended: minimum, as «before December 31» reads.
  - Q10: the screenshot also circles «La fecha de nacimiento no es válida» for «16 ene 1982». That check only rejects impossible dates for a child (older than 25, or in the future). Recommended: keep it, but word it as «Revise la fecha de nacimiento del alumno».

### C4. «Entre calles» mandatory (CHANGE, P2)
- **Source:** WhatsApp 6:00 PM, «THIS FIELD HAS TO BE MANDATORY» (Domicilio › Entre calles).
- **Today:** optional (`ficha_schema` L350).
- **How:** required (the schema drives both the form and the server). Fichas already sent are not invalidated.

### C5. «Estatura» and «Peso» mandatory (CHANGE, P2)
- **Source:** WhatsApp 6:01 PM, «MANDATORY» (Datos generales › Estatura, Peso).
- **Today:** optional (L374-375), range-checked and stored encrypted.
- **How:** required, keeping the ranges and the encryption.

### C6. «Escuela de procedencia» mandatory (CHANGE, P2)
- **Source:** PDF p.7, «En la ficha de inscripción poner obligatorio escuela de procedencia o anterior».
- **Today:**
  - «Escuela anterior» is optional, «Sólo si aplica.» (L313).
  - The file's «Colegio de procedencia» (Informes) is never copied into the ficha.
- **How:** required, prefilled from the file's «Colegio de procedencia».
- **Open question Q11:** add the option «Primer ingreso escolar (no tiene escuela anterior)» for children who never attended school? Recommended.

### C7. Mobile phone missing on the ficha (BUG, P2)
- **Source:** PDF p.7, «En la ficha falta teléfono celular».
- **Today:**
  - The online ficha collects the «Celular» of the person filling it (required) and each parent's «Celular».
  - The printed 2021 form has **no cell for that contact celular** (`cellmap.py`), so it is missing on paper.
- **How:** print the family's celular on the printed ficha, and show it in the Expediente header.
- **Open question Q12:** confirm whether he meant the printed ficha (recommended) or a mobile for the student (no such field exists).

---

## D. Cafetería and payments

### D1. Caja: search by name too (CHANGE, P1; asked 3 times)
- **Sources:**
  - WhatsApp 10:37 PM, «Remember that on caja add the option to search by name». The screenshot shows «No encontramos ninguna cuenta activa con ese código».
  - WhatsApp 7:34 PM (sent twice), «Is it possible that in the search box we can use matrícula, scan ID or search by name».
- **Today:**
  - The search box matches exact codes only: credential barcode, matrícula or Loyverse code (`caja.lookup` L101).
  - Name search was left out on purpose, so the wrong child (same name, sibling) can't be loaded.
- **How:**
  - The same box takes a code or a name: 3 letters or more, ignoring accents and capitals, matching first and last names.
  - A name search **never selects by itself**. It lists matches with photo, grade and group, matrícula and balance, and staff click the right one.
  - A code still selects automatically on a single exact match.
  - Staff wallets appear, marked «Personal».
  - The audit records whether the account was found by code or by name.
- **Done when:** typing «Olivia» lists every Olivia with grade and photo, and nothing is recorded until one is chosen.

### D2. Printable income report: day, week, month or dates (CHANGE, P1)
- **Sources:**
  - WhatsApp 7:37 PM, «Can we have a range of dates from x day to y day».
  - WhatsApp 7:38 PM, «What I need is not the corte de caja, it's more a report that I can print with what amount we have on a day, week, month or specific dates». Both were sent twice, with the corte de caja screenshot.
- **Today:**
  - «Corte de caja» covers one person and one day, and is printable.
  - «Ingresos de cafetería» has «Mes» and «Rango de fechas» and exports Excel, PDF and CSV, but has **no print button or print layout** and no day or week presets (`AdminIngresos.tsx`).
- **How:**
  - «Ingresos» gets the presets «Hoy», «Esta semana», «Este mes», «Mes anterior» and «Rango de fechas», plus an «Imprimir» button.
  - The print layout has:
    - the school header, the period, and who printed it and when;
    - totals by channel: Portal; Recepción efectivo, tarjeta and liga de pago; Caja de cafetería (POS);
    - the number of top-ups, one row per day, and the notes (pending load in Loyverse, por verificar).
  - The Caja screen links to it. The daily corte de caja stays as it is, for counting cash.
- **Open question Q13:** should Caja-only staff see it? Recommended: a desk-only printable version by date range for Caja; the full report stays with Cafetería and admins.

### D3. Banorte holds the sibling's same-amount payment (NEW, P1, money path)
- **Sources:**
  - WhatsApp 6:37 PM: Banorte approves both $100 payments but deposits one, and holds the other «as if it is a duplicate». «Is it possible to make kind of a shopping cart … and at the end just make 1 payment?»
  - WhatsApp 6:39 PM: or make the second one $100.10.
  - WhatsApp 6:42 PM, Banorte's advice: «número de control único por transacción (MATRICULA1-NOV26 y MATRICULA2-NOV26). Nunca reutilices el mismo ID de pedido».
- **Today:**
  - Every attempt already has a unique control number: `IK{payment}{10 random}`, unique in the database, 58 of 58 unique in production. Banorte's advice is already met.
  - The child's matrícula is already sent in `customerRef2`.
  - So the hold comes from Banorte's own duplicate rule: same card, same amount, minutes apart. Production shows 2 such sibling pairs in 45 days, all approved (25 Nov $100 + $100, 22 Nov $50 + $50).
  - Today one payment covers one child (`TopUpRequestCreateView`; `Payment.related_topup` links one top-up).
- **How (recommended), «Recargar a varios hijos en un solo pago»:**
  - In the top-up wizard, the family picks several children with an amount each and makes **one** Banorte charge for the total.
  - After approval, the app creates one top-up per child and loads each into Loyverse separately, through the existing Loyverse-first path.
  - BE:
    - an additive link from one payment to several top-ups;
    - MultiCobros verification stays per payment;
    - the receipt lists each child;
    - refunds are defined: all at once, or per child as a ledger adjustment.
  - FE: the step «Alumno y monto» becomes a list with an amount per child and a total.
  - QA: the full money suite, plus partial Loyverse failures (one child loaded, another waiting) and Ingresos counting.
  - Also add the matrícula and month to the control number as Banorte suggests, within 30 characters, e.g. `IK-{matrícula}-{payment}`.
- **Not recommended:** adding cents to the second payment. It changes what the family loads, confuses balances, and Banorte may still flag it.
- **Open question Q14:** ask Banorte when retained payments are released (an operations question, not code).

### D4. Daily email lists attempts that were not approved (CHANGE, P1)
- **Source:** WhatsApp 8:04-8:06 AM, «I receive daily the mail with pending students to verify with MultiCobros, but I receive also pending tries … what were declined. Can the failed payments be verified automatically? Or not send mail for this since they were not approved». The screenshot lists «reemplazado por un nuevo intento sin respuesta de Banorte (pudo haberse cobrado)» and «expiró sin respuesta de Banorte».
- **Today:**
  - These are **not** declined payments. They are attempts where Banorte never answered, so the card may have been charged.
  - `banorte_pending_report` emails the admins hourly when new ones appear, with a reminder every 24 h for up to 72 h (stages expire, supersede, bank_timeout).
  - Nothing resolves them automatically. The MultiCobros upload only pre-fills them as «por conciliar».
  - Production: 18 open (13 superseded, 5 expired). Only 4 were followed by an approved payment of the same child and amount.
- **How:**
  1. **Auto-resolve from the MultiCobros report upload.**
     - Once a report covers the attempt's date plus a settlement window (e.g. 2 business days) and the control number is **not** in it, close the attempt as «No cobrado (no aparece en MultiCobros)».
     - If it **is** in it as approved, settle it through the existing reconcile path, so the child gets the money.
     - Audited, with a summary after each upload.
  2. **Quieter, clearer email.**
     - Two sections: «Aprobadas por verificar» and «Intentos sin respuesta del banco (pueden haberse cobrado)».
     - A resolved attempt is never listed again, and there is at most one reminder.
     - The email says that declined payments are never listed.
  3. The manual «Conciliar» stays for what the report cannot decide.
- **Done when:** after the daily MultiCobros upload, attempts that never reached the bank leave the list and the email by themselves.

---

## E. Decisions recorded (no build)
- E1. The front-desk permission is called «Caja». Done; live since 27 Nov.
- E2. The front desk records top-ups only in the platform. Live, and the rule is communicated.
- E3. Payment links are generated in Banorte's platform and used «just for emergencies». The platform will not generate links.
  - The Caja form already records the method: Efectivo / Tarjeta en recepción / Liga de pago. Portal card payments are recorded automatically.
  - **Open question Q15:** in «select that it was paid with cash, payment link, online or card at front desk», does «online» mean the portal (already automatic) or a bank transfer (SPEI) the front desk must record? If it's SPEI, add «Transferencia» as a fourth Caja method.

## F. Found by the team while reviewing (not requested; for approval)
- F1 (P3). Names in emails appear exactly as typed, e.g. «alexander de alba maya» (PDF p.9-10). Format names with capitals in emails and documents, without changing the stored data.
- F2 (P3). The exam-date send dialog says it includes the results date «si ya la tiene», but the template does not use `{fecha_resultados}`. Add it, or remove that sentence from the dialog.
- F3 (P2). After B1, the 15-day payment term in B7 could show as «Fecha límite de pago» in the Expediente, so staff see who is close to losing the promotion.

---

## G. Traceability (every source → item)

**PDF:**

| Page | Content | Item |
|---|---|---|
| 1 | Name and grade mandatory | A1 |
| 1 | Birth date for preescolar | A2 |
| 2 | Pasar a Admisiones grade | A3 |
| 2 | Cuotas breakdown | B10 |
| 2 | WhatsApp copy link | B11 |
| 3 | Visit results | B2, B3 |
| 4 | Becas between Visita and Examen | B1 |
| 4 | Excel report of becas | B4 |
| 5 | «Beca en gastos administrativos» | B4 |
| 6 | Rename to «Ficha de inscripción y documentación» | B1 |
| 6 | Move becas after the visit | B1 |
| 7 | Printable ficha with beca box at the top | B5 |
| 7 | Escuela de procedencia mandatory | C6 |
| 7 | Missing celular | C7 |
| 7 | Payment in the same space as the ficha | B1 |
| 8 | Exam after the ficha | B1 |
| 8 | Remove the ficha box from Examen | B3 |
| 9 | Edit text before sending | B6 |
| 10 | New result-email text and documents button | B7 |
| 10 | Copy to teachers and sections | B8 |
| 11 | (blank) | — |

**WhatsApp:**

| Time | Content | Item |
|---|---|---|
| 3:28-3:30 PM | Priority, «finish the portal first»; the PDF to follow | Header |
| 3:34-3:35 PM | Decisions | E1, E2, E3 + Q15 |
| 5:50 PM | No age lock in primaria and secundaria | C3 + Q10 |
| 5:52 PM | Preescolar ages | C3 |
| 5:55 PM | CURP | C2 |
| 6:00 PM | Entre calles | C4 |
| 6:01 PM | Estatura and peso | C5 |
| 6:03 PM | Parents optional | C1 |
| 6:04 PM | CURP | C2 |
| 6:26 PM | Documents link button | B9 |
| 6:37, 6:39, 6:42 PM | Banorte sibling payments | D3 |
| 7:34 PM (×2) | Caja name search | D1 |
| 7:37 PM (×2) | Date range | D2 |
| 7:38 PM (×2) | Printable report | D2 |
| 8:03-8:07 AM | Daily email | D4 |
| 10:37 PM | Caja name search | D1 |

## H. Open questions (recommendation in brackets)
1. Q1: Becas as a step with «Sin beca: continuar»? (yes)
2. Q2: Result email in «usted»? (yes)
3. Q3: With no beca, «para asegurar su lugar»? (yes)
4. Q4: Keep a short closing line in the result email? (yes)
5. Q5: Split the reinscription bono in the cuotas PDF too? (Rene decides)
6. Q6: Which WhatsApp screen needs the copy link? (Rene confirms)
7. Q7: The whole parent block optional except the name? (yes)
8. Q8: Accept a CURP of the wrong length, with a warning? (yes)
9. Q9: Preescolar age as a minimum? (yes)
10. Q10: Keep the «impossible birth date» check with softer wording? (yes)
11. Q11: Add «Primer ingreso escolar» for the escuela de procedencia? (yes)
12. Q12: «Falta celular» means the printed ficha? (yes)
13. Q13: Caja-only staff get a desk-only printable report? (yes)
14. Q14: Ask Banorte when retained payments are released. (Rene asks)
15. Q15: Does «online» at the desk mean SPEI transfer? (Rene confirms)

## H2. Resolved (2026-12-01, the user: «try to understand what he means, if not use your recommendations»)
- **Q1, yes.** «Becas y descuentos» is step 3, which a file leaves with «Continuar» or «Sin beca: continuar». Rene places it in the flow («entre 2 y 3», «después de agendar visita»).
- **Q2, «usted».** The whole site speaks «usted», and Rene's «Recuerda que debes» is a draft.
- **Q3, yes.** With no active beca or descuento, the sentence ends «para asegurar su lugar».
- **Q4, remove it, as Rene literally asked.** He circled «Si tiene dudas, con gusto le ayudamos» inside «la parte seleccionada». The email keeps the signature «Equipo de Admisiones».
- **Q5, split both.** He asked for inscripción vs gastos administrativos; the «Sigue con nosotros» bono uses the same two concepts, so both are shown the same way.
- **Q6, both places.** He works on an iPad, where WhatsApp opens in another app. Show the link with «Copiar liga» on the channel step (before choosing) and keep it on the result screen.
- **Q7, yes.** «We register the name and whatever information we have»: only Nombre(s) and Apellido paterno are required per parent.
- **Q8, yes.** A wrong length is a warning too («remove any prohibition to the CURP»).
- **Q9, minimum age.** «have to be 2 years old before December 31». An older child is allowed, and staff decide.
- **Q10, keep the impossible-date check, softer.** It only rejects a future date or a child older than 25 (his «16 ene 1982» was a test). New text: «Revise la fecha de nacimiento del alumno».
- **Q11, yes.** Add «Primer ingreso escolar (no tiene escuela anterior)».
- **Q12, the printed ficha and the Expediente header.** The online ficha already asks for it.
- **Q13, yes.** Caja-only staff get a desk-only printable report; the full report stays with Cafetería and admins.
- **Q14, operations.** Rene asks Banorte when held payments are released (in the message to Rene, not code).
- **Q15, add «Transferencia».** In «cash, payment link, online or card at front desk», portal card payments are already recorded automatically. The front-desk «online» case not covered today is a bank transfer (SPEI), so Caja gets a 4th method, «Transferencia», with a required reference. The report shows it as its own channel, and it is verified like card and link payments.
- **F1 to F3, approved** («build … all above listed»).

## I. Build order (each a separate tested PR; live only with explicit OK)
1. PR 1, process reorder: B1, B2, B3 + the data migration.
2. PR 2, ficha rules: C1 to C7 + B5.
3. PR 3, messages and documents: B6 to B11 (+ F1, F2 if approved).
4. PR 4, visit booking and becas report: A1, A2, A3 + B4.
5. PR 5, Caja: D1, D2 (+ «Transferencia» if Q15 = SPEI).
6. PR 6, payments email: D4.
7. PR 7, multi-child single payment: D3 (money path, on its own).

**Production facts behind this record (read-only, 2026-12-01):**
- 13 bookings; 4 without a child name.
- Unrecognised grade texts: «4 PRIM», «1 sec», «Preescolar», «KINDER2».
- 9 admissions files: 2 Examen, 3 Documentación, 4 closed.
- 3 becas.
- 18 unanswered card attempts; 4 later retried with success.
- 2 sibling same-amount pairs in 45 days.
- 58 of 58 control numbers unique.
