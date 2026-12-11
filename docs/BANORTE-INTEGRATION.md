# Banorte online payments

Banorte is the only payment gateway (decision of 2026-10-13; Global Payments was
removed). Families top up the cafetería wallet with a card inside Banorte's
**Ventana de Comercio Electrónico Cifrada** (VCE), integration manual v1.8
(24 March 2026; the encryption is unchanged since v1.7).
Card data, 3D Secure and the charge never touch our servers.

This document is the reference for engineers, for whoever runs the VPS and for
staff who verify payments.

## 1. How a payment flows

```
Parent          Our SPA                 Our API                       Banorte
  | Recargar ->  POST /cafeteria/topup/ -> Payment + BanorteCheckout
  |                                        params = RSA:::AES(JSON)  
  |             <- checkout{lightbox}  <-
  |             loads checkoutV2.js from multicobros.banorte.com
  |             Payment.startPayment(params) --------------------------> lightbox:
  |  card + 3DS inside Banorte's iframe ---------------------------->   charge
  |             <- onSuccess(response{data: AES(result)}) <---------------
  |             POST /payments/banorte/result/ -> decrypt data with stored key
  |                                              settle (top-up PAID, notify)
  |             -> /portal/cafeteria/recarga/retorno (shows the outcome)
  ...
Staff, 07:30 ->  type the amount into the student's Loyverse customer
  |             mirror_pos_topups (5 min / webhook) sees exactly that gap
  |                                              -> credit ledger, top-up COMPLETED, notify
```

**When the money reaches the wallet** (`CAFETERIA_TOPUP_APPLY_MODE`, default
`scheduled`, the school's rule since 2026-10-18). Loyverse points cannot be
written by API, so an approved card top-up does not touch the balance: it waits
as **Pagada · por aplicar** (`TopUpRequest.Status.PAID`) with the load time the
family was promised (`apply_due_at`: the next school day at
`CAFETERIA_TOPUP_APPLY_TIME`, 07:30; weekends, LFT statutory holidays and
school-wide "Suspensión de clases"/"Vacaciones" calendar entries are skipped;
a payment at least `CAFETERIA_TOPUP_APPLY_CUTOFF_MINUTES` before 07:30 on a
school day joins that same load). The family sees it under the balance as
"Recarga por aplicar" with the date, the folio (payment id) and a WhatsApp
button to `CAFETERIA_TOPUP_WHATSAPP` for same-day requests. The wallet is
credited once staff have typed it into the POS: the POS mirror applies it when
Loyverse shows exactly that amount, or staff press **Aplicar** (the server
first checks Loyverse holds it). Both use the same `topup-payment-<id>` ledger
key, so it is credited once. `instant` restores the previous behaviour (credit
on payment, load the POS afterwards). Code: `backend/apps/cafeteria/schedule.py`
and `apply_paid_topup` / `mirror_pos_topups` in `backend/apps/cafeteria/services.py`.

Code map:

| Piece | File |
|---|---|
| Envelope crypto (RSA-OAEP, PBKDF2, AES-CTR) | `backend/apps/payments/gateways/banorte_crypto.py` |
| Gateway: configuration, checkout, result interpretation | `backend/apps/payments/gateways/banorte.py` |
| One attempt per payment (control number, encrypted key, result) | `BanorteCheckout` in `backend/apps/payments/models.py` |
| Money movement (idempotent, locked) | `backend/apps/payments/settlement.py` |
| Result endpoint, staff verification and reconciliation endpoints | `backend/apps/payments/views.py` |
| What needs a MultiCobros check, "Conciliar con MultiCobros", the "Verificar en MultiCobros" rule (`verify_approval`) | `backend/apps/payments/multicobros.py` |
| "Subir reporte de MultiCobros" (parse the export, one outcome per row, verify the matches) | `backend/apps/payments/multicobros_report.py`, `frontend/src/components/admin/MulticobrosUploadDialog.tsx` |
| Lightbox loader | `frontend/src/lib/banorteCheckout.ts` |
| Parent top-up | `frontend/src/pages/parent/CafeteriaPage.tsx` |
| Staff verification (POS queue) and reconciliation (Depósitos) | `frontend/src/pages/admin/AdminCafeteria.tsx`, `frontend/src/components/admin/BanorteDialogs.tsx` |
| "Por aplicar" queue (apply / refund a paid top-up) | `frontend/src/components/admin/PaidTopUpQueue.tsx` |
| Paid top-ups to load into the POS (07:05 + hourly notice) | `manage.py topup_apply_report` |
| Config check and certificate expiry | `manage.py check_banorte` |
| Operations to look up in MultiCobros (hourly email) | `manage.py banorte_pending_report` |
| Card success-rate alert (runs inside the hourly report) | `check_card_success_rate` in `backend/apps/payments/ops_alerts.py` |
| `Idempotency-Key` on the card start endpoints | `backend/apps/payments/idempotency.py` |
| Daily dry run of the request Banorte receives | `dry_run_checkouts` in `backend/apps/payments/gateways/banorte.py`, run by `check_banorte` |

## 2. Security design

Two properties of Banorte's encryption scheme shape the integration. Both were
verified against the worked example printed in the manual (pages 17 to 27).

**Banorte reuses the AES keystream for its answer.** The request and the
response are encrypted with the same key and IV in CTR mode, and the browser
sees both ciphertexts. Wherever the response text is predictable, combining the
two reveals the request text at the same positions. In the manual's own example
this exposes the Payworks user and password, which sit at the start of the JSON.
Our serializer therefore puts `merchantId`, `name` and `password` last, behind
JSON whitespace, at byte 2048 or later (`BANORTE_CREDENTIAL_OFFSET`). A response
is under 1 KiB, so it can never cover them. `test_a_response_never_uncovers_the_password`
runs the attack and checks that it fails.

**The result has no integrity check and arrives through the browser.** Banorte
sends no server-to-server notification. CTR without a MAC can be altered by
someone who knows the plaintext layout. So:

- Only the server-side decryption of `data` decides. The cleartext fields
  (`bnteCode`, `decision`, `resultadoPayw` outside `data`) are stored for
  support and never trusted.
- A result is accepted only if it decrypts to JSON whose `numeroControl` and
  `idAfiliacion` match ours and, for an approval, carries a numeric `referencia`.
  Anything else leaves the payment pending, with the reason in
  `BanorteCheckout.last_error` and a warning in the log.
- A simulated approval (`mode` AUT/RND) is never credited while `PAYMENTS_LIVE=true`,
  and **a simulated top-up is never loaded into the POS**: no money moved. It
  stays out of the "Cargar en POS" queue, both "Cargado en Loyverse" actions
  refuse it, and the admin shows it as "Simulación (no cargar)".
- A real approval is credited to the local wallet so the family sees it, but
  **staff must verify it in MultiCobros before loading it into the POS**
  (section 6). The single and the bulk "Cargado en Loyverse" actions refuse an
  unverified Banorte approval. Verifying asks staff to type the referencia and
  the amount MultiCobros shows; both must match.

Other measures:

- The per-transaction AES material is stored with `EncryptedTextField`
  (Fernet, `FIELD_ENCRYPTION_KEY`) and wiped once the payment is final.
- Random values come from `secrets` (the manual's sample uses `System.Random`).
- Free text sent to Banorte is folded to its allowed characters (no accents,
  none of the characters the manual forbids); empty values are dropped as the
  manual requires.
- **`controlNumber` is letters and digits only, at most 30**
  (`IK{pago}{MATRÍCULA o MULTI}{6 al azar}`, e.g. `IK118CI09628Q7K2ZD`). Any
  other character, a hyphen included, and Banorte refuses the whole request
  inside its window after the family typed the card: `onError` id 3,
  `operationError : Revise parámetros de envío El campo controlNumber debe
  contener datos alfanumérico`. That happened to every card payment from
  2026-12-02 to 2026-12-04 (32 attempts, 7 families, no charge). Since then
  `check_params` refuses such a request before it leaves the server (the family
  is offered the cafetería desk, the admins get «los pagos con tarjeta no están
  disponibles»), an `operationError` closes the payment as «Error de
  configuración» (soft, nothing charged) and emails the admins, any other error
  in Banorte's window emails them too («error en la ventana de pago»), and the
  family's page never stays «Abriendo pago seguro…» after an error.
- **Not every `operationError` is ours.** Only a text that blames the request
  («Revise parámetros de envío», «El campo …») is «Error de configuración».
  `operationError : Por el momento no se pudo realizar la operación. Intente más
  tarde.` means Banorte could not run the operation at that moment: first seen
  2026-12-07, when a family left Banorte's window open 35 minutes before
  paying; their next attempt was approved 15 seconds later. It closes the
  payment as «Banorte no pudo procesar el pago en ese momento»
  (`bank_unavailable`, soft, nothing charged, hint `try_again`) and does not
  email the admins. An `operationError` text we have never seen closes the same
  way and emails them once («error en la ventana de pago»). If Banorte really is
  down, the hourly card success-rate alert says so.
- Only the payer's family or an admin may report a result for a payment;
  the endpoint is rate limited.
- CSP allows `https://multicobros.banorte.com` for scripts, styles, XHR, the
  iframe and the form the lightbox posts. No `unsafe-*` was added: Banorte's
  scripts load by URL and none of them uses `eval`.
- Configuration errors are logged, never shown to families. A merchant set-up
  error reported by Banorte (AUT-10, Payworks `R` such as PAYW-3008, Payworks
  `E`) also emails the active admins (`ops_alerts.alert_config_error`: once per
  distinct problem, then weekly; never credentials).

## 3. Configuration

Set in `deploy/.env` on the VPS (never in a local `.env`, never in chat):

| Banorte delivers | Setting |
|---|---|
| Afiliación (7 digits) | `BANORTE_MERCHANT_ID` |
| Usuario: the **Nick of the "usuario de motor"** (manual v1.8), created by the MultiCobros administrator in Administración → Administración de usuarios → Usuarios → Usuarios de motor. Not the administrator user. | `BANORTE_USER` |
| Contraseña of that engine user (8 to 12 characters) | `BANORTE_PASSWORD` (single-quoted if it has `$`) |
| TERMINAL_ID, exactly as in Banorte's welcome email. The Payworks terminal ID is **not necessarily** the afiliación number; a wrong one makes Payworks answer `R` with **PAYW-3008** ("terminal no existe"), which the admins get by email | `BANORTE_TERMINAL_ID` |
| Nombre de afiliación (max 25 characters) | `BANORTE_MERCHANT_NAME` |
| Municipio (max 40 characters) | `BANORTE_MERCHANT_CITY` |
| Certificate `.cer` (renewed within the first three months of each year) | `BANORTE_CERT`: the Base64 body on one line |

To produce `BANORTE_CERT` from the `.cer` file:

```bash
grep -v '^#' multicobros.cer | grep -v CERTIFICATE | tr -d '\r\n'
```

Modes:

| Stage | `PAYMENTS_LIVE` | `PAYMENTS_OPEN_TO_ALL` | Who sees card payment | Charges |
|---|---|---|---|---|
| Local development (no credentials) | `false` | – | everyone | `/pago/simulado` mock page |
| **Simulation** | `false` | – | only `PAYMENTS_TEST_EMAILS` | none: Payworks `BANORTE_MODE` (AUT approves, DEC declines, RND random) |
| **Certification** | `true` | `false` | only `PAYMENTS_TEST_EMAILS` (red "cargo real" banner) | real (`mode=PRD`) |
| **Open** | `true` | `true` | every family | real (`mode=PRD`) |

With `PAYMENTS_LIVE=true` and incomplete configuration or an expired
certificate the top-up refuses to open ("no disponible"). `PAYMENTS_OPEN_TO_ALL`
alone never opens the simulation to families.

The minimum top-up is **$20 for every account**, test accounts included,
enforced by the server (`TOPUP_MIN_AMOUNT`). The "$1 (prueba)" button that
`PAYMENTS_TEST_EMAILS` accounts had was removed on 2026-11-08 at the owner's
request. The list now only decides who sees card payment in the
**Simulation** and **Certification** stages; it has no effect once **Open**.

Staging always runs `PAYMENTS_LIVE=false` and `BANORTE_MODE=AUT`
(`deploy/docker-compose.staging.yml`).

After changing `.env`:

```bash
docker compose up -d app
docker compose exec app python manage.py migrate
docker compose exec app python manage.py check_banorte
```

`check_banorte` prints the mode, the missing settings and the certificate
expiry (never the password). It fails within 30 days of expiry. The daily cron
runs it with `--notify`, which emails the active admins (the VPS cannot mail
cron output): once when a problem appears or changes, then weekly while it
lasts.

Scheduled jobs (`deploy/crontab.example`; the VPS crontab must be reinstalled
by hand after changing it):

| Job | When | What |
|---|---|---|
| `expire_stale_payments` | every 15 minutes | fails checkouts older than `OPEN_CHECKOUT_TTL_MINUTES` (45) as a soft `expire` |
| `banorte_pending_report` | hourly at :20 | emails the operations to look up in MultiCobros (section 6) |
| `check_banorte --notify` | daily 06:15 | configuration and certificate expiry |
| `probe_banorte` | daily 06:25 | proves Banorte's window can open, without a transaction (section 10) |
| `payments_weekly_summary` | Mondays 08:00 (second chance 11:00) | emails last week's card payments summary, once per week (section 10) |

## 4. Testing before certification (no money moves)

1. Set the credentials and the current certificate, keep `PAYMENTS_LIVE=false`,
   `BANORTE_MODE=AUT`, and list the test accounts in `PAYMENTS_TEST_EMAILS`.
   In this mode Banorte approves every card, so a deployed server offers card
   payment ONLY to those accounts; families see "pago en caja" until live.
2. As a listed tester, top up a linked child online. Banorte's window must open.
   If it closes at once with an authentication error, `BanorteCheckout.last_error`
   says AUT-10: wrong credentials, or wrong or expired certificate.
3. Pay with any test card. The return page must show "Pago confirmado" and the
   balance must rise. The operation shows as "Modo prueba (AUT)" in the POS queue.
4. Repeat with `BANORTE_MODE=DEC` (declined) and cancel once inside the window.

### Values that break silently

- **`$` in the password.** Docker Compose expands `$` in `deploy/.env`. Wrap the
  value in single quotes (`BANORTE_PASSWORD='...'`) or Banorte receives a
  different password and answers AUT-10.
- **Spaces in a value.** `deploy.sh` reads `deploy/.env` with bash, so
  `BANORTE_MERCHANT_NAME=COLEGIO INTERLAKEN` aborts the deploy with
  `INTERLAKEN: command not found`. Single-quote it:
  `BANORTE_MERCHANT_NAME='COLEGIO INTERLAKEN'`, `BANORTE_MERCHANT_CITY='TLALNEPANTLA DE BAZ'`.
- **Merchant name.** Max 25 characters and none of the forbidden characters
  (no parentheses); longer or invalid text is folded and cut.

### AUT-10 (resolved 2026-10-14)

Banorte answered `AUT-10, Authentication failed` with `numeroControl: null` while
we used the certificate from `LlaveCifrada2025.zip` (expired 2026-02-21) and a
terminal ID with a typo. With the 2026 certificate from `Llave VCE CIFRADO
2026.zip` (CN `multicobros.unix.banorte.com`, a new key, valid until
2027-02-09) and the terminal ID from Banorte's welcome email, `authenticateV2`
answered HTTP 200 with a session token. That validates the envelope format,
the credential padding, the certificate and the engine user in one call.

If AUT-10 comes back: first the certificate (is it this year's?), then the
terminal ID and afiliación against the welcome email, then the engine user's
Nick and password (single quotes around a password with `$`).

## 5. Certification with Banorte

Banorte's Payworks lab certifies every in-house integration before production.
Charging cards before the certification letter means Banorte does not cover
integration failures, chargebacks or settlement of those sales.

Send to `L.Payworks_ComercioElectronico@banorte.com` (or through the bank
executive):

**Formato de Solicitud de Certificación**, suggested answers:

| Field | Answer |
|---|---|
| Número de afiliación / Nombre del comercio | 7069217 / COLEGIO INTERLAKEN |
| ¿Integración a través de proveedor o gateway? | NO (desarrollo propio) |
| Vencimiento del certificado TLS 1.2 | Let's Encrypt, renewed automatically every 90 days by Caddy; current one valid until 2026-11-19 (check with `openssl s_client` before sending) |
| URL de página de ventas | `https://interlaken.edu.mx/portal/cafeteria` |
| IP origen del servidor | Public IP of the Hostinger VPS |
| Servidor web y sistema operativo | Caddy + Gunicorn in Docker on Ubuntu 24.04 (Hostinger VPS) |
| Lenguajes y APIs | Python 3 / Django REST Framework (backend), React + TypeScript (frontend), `cryptography` library for RSA-OAEP / PBKDF2 / AES-CTR |
| Método de cifrado / descifrado (screenshot) | `build_envelope` and `decrypt_result` in `backend/apps/payments/gateways/banorte_crypto.py` |
| Normatividad MIT y CIT: ¿almacena datos de tarjetas o clientes? | NO. Card data is captured only inside Banorte's window; we store the Payworks result (referencia, autorización, card brand and type), never card numbers |
| Diagrama de esquema de conexión | The flow in section 1 of this document |
| Manual | Manual de Integración Ventana de Comercio Electrónico Cifrado_v1.8 (already marked in form v1.3) |
| Producto de pago | Ventana de Comercio Electrónico con 3D Secure (or "con Cybersource y 3D Secure" if contracted; see section 8) |
| Tipos de transacciones | Venta |

**Matriz de pruebas**: three transactions in `PRD` mode with real cards, in
the **certification** stage (`PAYMENTS_LIVE=true`, `PAYMENTS_OPEN_TO_ALL=false`,
your account in `PAYMENTS_TEST_EMAILS`, small amounts on the test student).
Families do not see card payment during this stage. After Banorte's
certification letter, set `PAYMENTS_OPEN_TO_ALL=true` and restart `app`:

| Row | How | Where to read the values |
|---|---|---|
| MasterCard, Venta | Top up with a Mastercard | POS queue row: Control, Ref., Aut.; date and time from the payment |
| Visa, Venta | Top up with a Visa | same |
| 423 (3D Secure) | Enter a card, press Continuar, then **Cancelar** in the 3D Secure window | Payment fails without a charge; Banorte reports status 3D Secure 423 (kept in `BanorteCheckout.status_3d`). A callback without encrypted `data` and `status3D` 423 is handled as a cancellation (soft: a later genuine approval would still be credited); the family sees "Cancelado". Confirm on the first run |

The matrix (Matriz de Pruebas Ventana de Comercio Electrónico Cifrado) asks for
afiliación, fecha y hora, monto, número de control, referencia Payworks and the
card's **first 8 and last 2 digits**. Banorte never sends card digits to us:
take them from the card used, or from MultiCobros (Transacciones Payworks 2). All three are also in Django admin →
Operaciones Banorte. Refund the two real sales from MultiCobros afterwards, then
use the cafetería "Devolver" action (confirming the MultiCobros refund) so the
wallet matches.

## 6. Daily operation for staff

**Automatic load into Loyverse (`CAFETERIA_TOPUP_LOYVERSE_PUSH`, off by
default).** Since 2026-11-21 the app can write a paid card top-up into the
student's Loyverse points itself (`backend/apps/cafeteria/loyverse_push.py`;
a live test that day proved the API accepts it). With `verified`, it does so
the moment staff press **Verificar en MultiCobros** (top-ups verified with the
report upload are written by the next 5-minute pass). With `instant`, it does
so right after the approval for amounts up to
`CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX` (by default the top-up maximum, `CAFETERIA_TOPUP_MAX`, MXN 1,000 since 2026-11-22, so every top-up loads at once) and staff verify
them afterwards (they still count in «Por verificar»); larger ones wait for
the verification. Either way the app reads the card, writes the full customer
record back with the new balance, reads it again and credits the wallet only
when Loyverse shows exactly the expected figure. Nothing is typed by hand, and
the rows simply never reach «Por aplicar» (or leave it on verification).

**The one rule for staff while it is on: never type into Loyverse a top-up the
app will load.** A manual load on top of the app's puts the money on the card
twice. The console, the verify dialog, the report upload and the 07:05 list
all say which ones are the app's («Se carga sola», «la app la carga sola en
Loyverse… No la cargue a mano»); only a row marked **CARGAR A MANO** (the app
gave up) is loaded by hand, after checking Loyverse does not already have it.

What staff still see:

- **«Carga automática en espera»** on a row: Loyverse and the app did not agree
  to the cent (a sale or a POS load in flight), so nothing was written. The
  5-minute pass tries again; after about two hours it gives up.
- **«No se cargó sola»** plus an email *Cargar a mano*: the write was refused,
  or Loyverse showed another figure afterwards. The app will not write it
  again. Check the card in Loyverse first: if the money is already there the
  app applies it within minutes by itself; if not, load it by hand as below.
- An email *Revisar en Loyverse*: a purchase of the same student reached
  Loyverse in the same second as the write. Check that the card's balance in
  Loyverse equals the app's; if Loyverse shows more, remove the difference
  there. The app leaves that student alone until both agree again.

**Every school day at 07:30** (and for anything the automatic load did not do). Paid card top-ups are listed in **Cafetería →
POS Loyverse → Por aplicar (carga de las 7:30)**, oldest promise first, with
the student's Loyverse customer code, the amount and the folio. At 07:05 (and
hourly until 14:40 while something is overdue) every admin gets the same list
as a portal notification and by email (`topup_apply_report`).

1. If a row says **Sin verificar**, press **Verificar en MultiCobros**. The
   dialog shows the date, the Referencia 1 (`PAGO<id>`) and the número de
   control. In MultiCobros go to Analítica → Reportes → Transacciones Payworks
   2, search it and confirm it is *Aprobada*. Type the referencia and the amount
   MultiCobros shows; the server checks both against the payment.
2. Type the amount into the student's customer in the Loyverse POS. Within a
   few minutes the app sees it and applies it by itself (the row disappears and
   the family is told the money is available). Or press **Aplicar**: the server
   checks that Loyverse holds the money before crediting it. If Loyverse does not
   show it yet (a purchase landed in between, or it was not loaded), the dialog
   says so with both numbers; **Aplicar sin verificar** requires a reason and
   leaves the top-up in **Cargar en POS** until it is marked loaded.
3. If the operation does not appear in MultiCobros, or the amount differs, do
   not load it and tell the direction.

**Many at once: «Subir reporte de MultiCobros»** (button in «Por aplicar» and
in Depósitos). In MultiCobros go to Analítica → Reportes → Transacciones
Payworks 2, choose the dates (at least the last 7 days, so the unanswered
attempts below can close) and export (`MovimientosPayworks_export_<n>.xlsx`, or
.csv). Upload it: the preview lists one result per operation before anything
changes. The confirm button (**Verificar N pagos**, or **Aplicar N cambios**
when there is more than verifying) does three things, each through the rule a
person would use (same checks, same lock, same audit row plus `via:
multicobros-upload`, the uploader as actor):

1. verifies the real (PRD) approved sales whose amount, referencia and
   authorization code equal ours (the rule of step 1), and applies at once the
   ones Loyverse already holds;
2. settles the approvals the app never received (*Se acreditará*: expired,
   replaced, bank timeout) through «Conciliar» (`reconcile_approved`) with the
   report's referencia, authorization and amount: credited exactly once and
   verified (owner points 2026-12-01, D4);
3. closes as not charged the unanswered attempts the file proves were never
   charged (*Se cerrará sin cargo*, `reconcile_not_charged`): listed declined
   and never approved, or not listed at all while the file runs from the
   attempt's date to at least **2 bank business days** after it (weekends and
   the CNBV bank holidays skipped, `payments/bank_days.py`). An attempt the
   file does not reach that far yet stays *Sigue abierto*; a later, wider
   report closes it.

Uploading the same file again changes nothing. Everything else is left for a
person:

- *Diferencia* (amount, referencia, authorization, PAGO id or state differ) and
  *No aprobada en MultiCobros*: never verified; do not load them and tell the
  direction.
- *Banorte no muestra* (`no_aparece`): an approval of ours inside the file's
  dates that the file does not list. Do not load it.
- *Requiere conciliación* (`por_conciliar` the upload could not settle: values
  the dialog would refuse, such as a referencia of another payment, or the
  15-second budget ran out): «Conciliar» opens the usual dialog pre-filled with
  the report's values.
- Refunds and cancellations of our payments, declined final payments, sales of
  other channels and simulations are listed for information only.

Closing an attempt is soft, like «No aparece» below: nothing moves in any
wallet, and if a genuine approval from Banorte still arrives it is credited
(staff can also still «Conciliar» it). A bank-timeout family is told the
payment was not charged. A later approved payment of the same child never
closes an attempt by itself: only the report decides.

The file is read in memory, never stored or logged; the answer carries at most
the last 4 card digits. A report of another afiliación is refused whole. Caps:
2 MB and 5,000 operations; .xls is refused (export .xlsx or .csv).
4. **Same-day requests.** A family that needs the money today sends its
   comprobante by WhatsApp. Search the folio in Depósitos (`folio 123` or just
   `123`), load it in Loyverse right away and it applies within minutes.
5. **Refund before it was applied.** Refund the charge in MultiCobros, then
   press **Devolver** in "Por aplicar": confirm the MultiCobros refund and that
   the amount is not in the POS (or was removed). The wallet does not move.

The mirror never credits a Loyverse gap as a cash recarga while a student has
a paid top-up waiting: an exact match (one or several of their paid top-ups) is
applied, anything else is held and counted in the 07:35 wallet check
(`check_wallet_drift`). "Corregir" in Reconciliación is refused for those
students until the top-up is applied. Like **Aplicar**, the mirror only applies
a real approval once it is verified (step 1): a **Sin verificar** top-up typed
into Loyverse is held, the 07:05 list marks it "SIN VERIFICAR" with its número
de control, and it is applied on the first pass after **Verificar en
MultiCobros**.

**Cargar en POS** keeps the card top-ups that are in the wallet but not yet in
Loyverse: those credited on payment (`instant` mode, or before 2026-10-18) and
those applied without the Loyverse check. Load them and press **Cargado en
Loyverse** (simulations never appear there).

**Refunds.** The card refund is made in MultiCobros. Then use **Devolver** on
the cafetería movement: for a card top-up the dialog asks to confirm that the
MultiCobros refund was already made (the server refuses it otherwise) and
records that confirmation in the refund's reason and the audit log. "Devolver"
only reverses the wallet and the POS queue; it never moves money on the card.

**Operations without a trustworthy answer.** A payment can stay **pending**
when the parent closed the window before Banorte answered, or when the answer
was not trustworthy (see `BanorteCheckout.last_error`). Pending checkouts expire
after 45 minutes (`expire_stale_payments`, every 15 minutes), and a new attempt
supersedes an open one. Any of these may hide a real charge. They are listed in
**Cafetería → Depósitos**, filter **Revisión: Por revisar en MultiCobros**, and
each has a **Conciliar con MultiCobros** button:

- If MultiCobros shows it **Aprobada**: choose "Aparece Aprobada" and type the
  referencia Payworks, the número de autorización and the amount. The payment is
  settled through the normal settlement path: the payment is recorded exactly
  once (the top-up becomes "Por aplicar", or is credited in `instant` mode), the
  operation is marked verified (it can go straight to the POS) and a later
  answer from the parent's browser changes nothing.
- If it does **not appear** (or appears declined): choose "No aparece" and write
  a note. It is closed as "No cobrado (no aparece en MultiCobros)" without
  moving money. If a genuine approval from Banorte still arrives later, it is
  recorded as paid. The report upload does the same by itself (above).

**Never fix these with a manual balance adjustment.** The adjustment left the
payment open, so a late answer from the browser credited the wallet a second
time.

`banorte_pending_report` runs hourly and emails the admins the real-money
operations of the last 72 hours, in two sections (owner points 2026-12-01, D4):
«Aprobadas por verificar en MultiCobros» (approvals received through the
browser, not verified yet) and «Intentos sin respuesta del banco (pueden
haberse cobrado)» (pending past the 45-minute window, an answer that was not
trusted, expired or superseded without an answer, or a bank timeout, Payworks
`T`). Declined payments, cancellations, authentication errors and operations
already closed (by staff or by the report upload) are never listed; the email
says so. Each operation is emailed once, plus at most one reminder 24 hours
later while it stays open; a resolved one never appears again, and nothing
pending means no email.

**Failure labels.** A failed payment says why, for staff and families:
Cancelado por el usuario (in Banorte's window or its 3D Secure step), Expirado,
Reemplazado por otro intento, Rechazado por el banco (Payworks `D`/`N`), Sin
respuesta del banco (`T`), Error de configuración (`R`/`E`, AUT-10, checkout not
opened) and No cobrado (no aparece en MultiCobros). An attempt the report
upload found declined reads Rechazado por el banco. The admin "Rechazados / reembolsados" tile
does not count cancelled, expired or superseded attempts.

## 7. Yearly certificate rotation

Banorte renews the merchant certificate within the first three months of each
year and the old key stops working (proven in 2026: the 2025 key gets AUT-10).
When `check_banorte` warns, or by mid-January:

1. Ask the Banorte executive for the new `Llave VCE CIFRADO <year>.zip`.
2. Replace `BANORTE_CERT` in `deploy/.env` (section 3), restart `app`, run
   `check_banorte`.
3. Make one AUT test top-up from a staging copy, or watch the first live
   top-up's `BanorteCheckout.last_error`.

Current: `Llave VCE CIFRADO 2026.zip`, valid until 2027-02-09.

## 8. Open points

- **Cybersource.** If the afiliación has Cybersource contracted, Banorte
  requires the cardholder's billing address and IP (`billTo*` fields, manual
  p. 9). Not implemented: it needs a billing step in the top-up form. Confirm
  with Banorte before certification.
- **American Express** needs a separate Amex affiliation; the notice says Visa
  and Mastercard only.
- **Months without interest (Q6)** is not offered (single sales only).

## 9. Reliability, retries and the frontend contract (2026-12-04)

Written after the 2026-12-03 incident (hyphens in `controlNumber`: Banorte
refused all 32 attempts, none was charged; fixed by #340).

### 9.1 Retry policy

1. **A charge is never retried automatically.** A Banorte sale is single-use
   per `controlNumber`. A new attempt is always a new `Payment` the family
   starts, and it supersedes the open one (`reuse_or_clear_cafeteria_checkout`).
   The portal may open a new Banorte window by itself after a temporary
   failure («Reintento seguro», 9.7), but the family still types the card and
   approves it: the platform never charges by itself.
2. **Only idempotent work is retried:** the result report (the frontend
   retries `POST /payments/banorte/result/`), reads, the server-side Loyverse
   load (`loyverse_push`) and emails.

### 9.2 The result endpoint is safe to replay

`POST /payments/banorte/result/` settles through `settlement.apply_event`
(row lock, unique `topup-payment-<id>[-<topup>]` ledger key). On top of that:

- On a **final** payment (approved, refunded, or declined/rejected by the
  bank) a replay writes nothing at all and answers `detail: already_processed`
  with the same `status` and `failure_reason`.
- On a **soft-failed** payment (cancelled, expired, superseded, 3-D Secure
  stop, setup error) only a genuine approval changes anything; it is credited
  once. Anything else is not written.
- `test_payments_reliability.py` replays every production callback shape
  (117 card payments up to 2026-12-04):

| Event | status3D | onError id | resultadoPayw | Outcome | `failure_reason` |
|---|---|---|---|---|---|
| success | 200 | 2 | A | approved, credited once | |
| success | 200 | 2 | D | failed (final) | `declined` |
| success | 200 | 2 | R | failed (final), admins alerted | `config_error` |
| error | | 3 | | failed (soft), admins alerted | `config_error` |
| cancel | | 1 | | failed (soft) | `cancelled` |
| success, no `data` | 423 | 2 | | failed (soft) | `auth_3ds` |
| success, no `data` | 438, 102 | 2 | | failed (soft) | `card_invalid` |
| success, no `data` | 451 | 2 | | failed (soft), admins alerted | `billing_incomplete` |
| no event | | | | expires after 45 min (soft) | `expired` |

**Late answers.** From opening Banorte to the answer: median 99 s, p90 264 s,
max 954 s, longer than the 15-minute access token. The frontend must refresh
the token and repeat the same POST; the endpoint accepts it (same family) and
settles it once. If the family cannot sign in again, the payment expires after
45 minutes and the hourly report lists it for a MultiCobros check.

### 9.3 3-D Secure stops

A callback without the encrypted `data` has no Payworks result. Manual v1.8,
Anexo D (pp. 38-39): only status3D 200 «se puede enviar a Payworks». These
codes close the payment at once as a soft failure (a genuine approval would
still be credited) instead of leaving it pending for 45 minutes
(`STATUS_3D_OUTCOMES` in `gateways/banorte.py`):

| status3D | Manual | `failure_reason` | Label |
|---|---|---|---|
| 422, 423, 424, 425 | p. 38: authentication with the issuer failed, «no se debe enviar a Payworks» | `auth_3ds` | Autenticación 3-D Secure no completada |
| 499 | p. 39: the cardholder ran out of time in 3-D Secure | `auth_3ds` | same |
| 102, 202, 438 | p. 38: invalid card, expired card or wrong expiry date | `card_invalid` | Tarjeta no válida o vencida |
| 451 | p. 39: a mandatory cardholder field is missing | `billing_incomplete` | Faltan datos del titular de la tarjeta |

Any other code without `data` stays pending, as before, and is listed for a
MultiCobros check. 3-D Secure stops are never listed in the hourly report
(nothing was charged), and the family's notice says no charge was made.

`customerRef2` and `customerRef3` are «Alfa-numérico» like `controlNumber`
(manual p. 10): the matrícula is sent with letters and digits only (a staff
code taken from an email, «jose.jaime», used to keep its dot), and
`check_params` refuses anything else.

### 9.4 Starting a payment: `Idempotency-Key`

Both start endpoints accept an optional `Idempotency-Key` header (a UUID,
`crypto.randomUUID()`). One key per press of «Pagar»; the same key only when
the client repeats that same request (network retry, lost answer).

- The key is stored, scoped to the caller, on the `Payment` under a unique
  index. A replay, even one running at the same moment as the original,
  never creates a second payment or top-up and never supersedes the original.
- A replay answers **409** with `code: "idempotent_replay"`, `payment_id`,
  `status`, `failure_reason` and `retry_hint`. It never returns the checkout:
  that control number may already have reached Banorte.
- A malformed key answers **400** `idempotency_key_invalid`; nothing is created.
- Without the header nothing changes. Why it is still needed: the supersede
  logic covers starts that come one after the other, but two starts at the
  same moment both found nothing to supersede and both created a payment.

### 9.5 API contract for the frontend

**`POST /api/v1/cafeteria/topup/`** (one child) and
**`POST /api/v1/cafeteria/topup/multi/`** (several children: `children:
[{student, amount}]`, 2 to 10, $1,000 per child, $2,000 per payment).
Header `Idempotency-Key: <uuid>` (optional, recommended).

| Status | Body |
|---|---|
| 201 | `payment_id`, `checkout` (lightbox parameters), `amount`/`children` |
| 400 | `code`: `children_required`, `children_invalid`, `group_total_over_max`, `online_unavailable`, `billing_invalid`, `idempotency_key_invalid`, ... |
| 409 | `code: idempotent_replay`, `payment_id`, `status`, `failure_reason`, `retry_hint` |
| 502 | card payments unavailable (the admins are emailed) |

On 409: if the client still holds the checkout from the first answer, keep
using it; otherwise read `GET /payments/<payment_id>/`, and if it is still
`pending` start over with a **new** key (the new attempt supersedes it).

**`POST /api/v1/payments/banorte/result/`** `{payment_id, event, response}`.
Safe to repeat. Answers `payment_id`, `status`, `failure_reason`,
`retry_hint`, `detail` (`ok` or `already_processed`).

**`GET /api/v1/payments/<id>/`** (own family only) has everything «Intentar
de nuevo» needs: `student_id` and `amount` (one child) or `children[]` with
`student_id`, `student_name` and `amount` (several), plus `status`,
`failure_reason`, `failure_label` and `retry_hint`.

`retry_hint` (`models.RETRY_HINTS`), `''` unless the payment failed:

| `retry_hint` | `failure_reason` | Meaning |
|---|---|---|
| `try_again` | `cancelled`, `not_found` | Nothing was charged; the same card may be used. |
| `another_card` | `declined`, `auth_3ds`, `card_invalid` | The bank or 3-D Secure refused this card. |
| `visa_or_mastercard` | `card_not_accepted` | Visa and Mastercard only. |
| `check_billing` | `billing_incomplete` | Correct the cardholder data. |
| `check_statement` | `expired`, `superseded`, `bank_timeout` | Banorte did not answer; it may have been charged. Do not pay again before the school checks. |
| `try_later` | `config_error` | The school's side; card payments may be down. |
| `one_payment_for_siblings` | `declined` | Declined right after an approved payment of the same amount by the same person (Banorte's duplicate rule): pay for the siblings in one payment. Detail and result endpoints only; list rows say `another_card`. |

New `failure_reason` keys for the frontend's labels: `auth_3ds`,
`card_invalid`, `billing_incomplete` (`failure_label` carries the Spanish text).

### 9.6 Alerts and checks

- **Card success rate** (inside the hourly `banorte_pending_report`): during
  school hours (06:30 to 20:00, Mexico City), when the last 2 hours had at
  least 3 attempts that reached Banorte (superseded and cancelled ones left
  out, one still in the window counts only once Banorte answered), none
  approved, and not all of them bank declines, the admins get one email, at
  most once a day per set of reasons.
- **`check_banorte` dry run** (daily with `--notify`): the request for a
  synthetic one-child and several-children payment goes through
  `check_params` and the envelope encryption, with no database access and no
  network. A failure is in the email as «Prueba en seco».
- **Loyverse load back-off** (`loyverse_push`): a waiting card top-up is
  retried on every 5-minute pass for the first 6 tries, then every 10 minutes,
  then every 15, and handed to the staff («Cargar a mano») on the 13th try,
  still about two hours after the first. A crash counts as a try (it used to
  be retried forever without anyone hearing of it) and emails the admins once
  a day per kind of error. The write is still the full customer record with
  the absolute balance. Front-desk top-ups keep 24 tries every 5 minutes.

### 9.7 «Reintento seguro» (2026-12-07)

Written after 2026-12-07 09:04: a family left Banorte's window open 35
minutes, Banorte answered `onError` id 3 «Por el momento no se pudo realizar
la operación. Intente más tarde» (`bank_unavailable`, #345), nothing was
charged, and their own second attempt was approved 15 seconds later.

**What it is.** The platform never charges by itself: the card is typed in
Banorte's window and 3-D Secure needs the cardholder. An automatic retry
starts a **new** `Payment` (new `Idempotency-Key`, new `controlNumber`, new
checkout) with the same children, amounts and cardholder data, and opens
Banorte's window again for the family.

**When the portal retries by itself** (frontend `lib/safeRetry.ts`, block
`components/portal/SafeRetry.tsx`):

- Only when nothing was charged **and** the cause is temporary:
  `bank_unavailable`, or Banorte's window never opened here (its scripts did
  not load: nothing reached Banorte).
- A visible countdown on the return page or on Cafetería: «Abriremos de nuevo
  la ventana de pago en 10 s» for the first automatic retry, 30 s for the
  second, with «Reintentar ahora» and «Cancelar» (for good). It pauses while
  the app is in the background, is announced once (`aria-live` polite) and
  has no animation under reduced motion.
- At most **2 automatic retries per top-up**; then the manual «Intentar de
  nuevo» only, plus the cafetería desk.
- The data it reuses (children, amounts, cardholder data, automatic retries
  so far) is kept in `sessionStorage` for that tab only, never in
  `localStorage`, and never card data. Without it (a reload in another tab,
  another device) the portal opens the prefilled dialog and never submits by
  itself.
- **Never** for `expired`, `superseded`, `bank_timeout` or a pending payment
  (`retry_hint` `check_statement`): the card may have been charged, so the
  page keeps «no pague de nuevo todavía».
- Other no-charge reasons (`cancelled`, `declined`, `auth_3ds`,
  `card_invalid`, `card_not_accepted`, `billing_incomplete`, `not_found`,
  `config_error`) keep the one-tap «Intentar de nuevo» with its advice and no
  countdown: the family must change something, or has chosen to stop.
- Banorte's window open 10 minutes without a result: one gentle notice that
  it may expire and that closing it and paying again is safe (in the page on
  phones, in a corner beside the window on wide screens).

**Server guard** (`payments/retry.py`), so the limits do not live only in the
browser. Both start endpoints accept two optional body fields:

| Field | Meaning |
|---|---|
| `retry_of` | The payment this one retries. Must be the caller's family's, `failed`, never for a reason in `check_statement` (`expired`, `superseded`, `bank_timeout`), and for the same children and amounts. |
| `auto` | `true` when the portal started it by itself (the countdown, or «Reintentar ahora»). `auto` without `retry_of` is a window that never opened: nothing to link. |

| Answer | `code` | When |
|---|---|---|
| 400 | `retry_invalid` | `retry_of` is not a number, or `auto` is not true/false |
| 400 | `retry_not_found` | `retry_of` is not one of the caller's family's payments |
| 400 | `retry_not_failed` | the payment did not fail (pending, approved, refunded) |
| 400 | `retry_may_be_charged` | it failed for a `check_statement` reason |
| 400 | `retry_mismatch` | other children or amounts |
| 429 | `retry_limit` | `auto`: already 2 automatic retries in the chain, or 3 payments for one of the children in the last 15 minutes |

Manual retries (`auto` false or absent) are not capped by this. The existing
rules all still apply: supersede, `Idempotency-Key`, $1,000 per child and
$2,000 per payment, `check_params`.

**The link** is kept in `Payment.gateway_raw` (`retry_of`, `auto_retry`; no
migration). Every settlement rewrites `gateway_raw`, so `Payment.save` puts
the link back. The staff ledger (`AdminPaymentSerializer`: `retry_of`,
`auto_retry`) shows «Reintento del pago #N (automático)» under the status in
Pagos.

## 10. Payment health: the panel, the daily probe and the weekly summary (2026-12-10)

Three read-only tools that answer "are card payments healthy?" before a family
has to tell us. None of them changes how a payment is created, confirmed,
retried or applied. All three read the same numbers
(`backend/apps/payments/health.py`), so they cannot disagree.

### 10.1 «Salud de pagos» (the panel)

**Where:** the first block of the console page Pagos en línea (`/admin/pagos`),
for admins and «Cafetería y pagos» staff (the same access as the ledger).
Endpoint: `GET /api/v1/payments/admin/health/`
(`AdminPaymentsHealthView`); component
`frontend/src/components/admin/PaymentsHealthPanel.tsx`.

**What it shows.** One verdict line first («Los pagos con tarjeta funcionan con
normalidad», or what is wrong and what to do). Then, for the last 24 hours and
the last 7 days: attempts, approved, failed, not finished and the approval
rate. Behind «Ver detalle» (open by itself when something needs attention):
payments not approved by reason (the labels of `FAILURE_LABELS`), the last
approved payment, payments open for more than an hour, automatic retries and
how many ended approved, the days left on the Banorte certificate, the last
daily probe and the last `check_banorte` run.

**How an attempt is counted.** Every card payment is one attempt, in one group:

| Group | Meaning |
|---|---|
| Approved | the bank approved it |
| Failed | it ended with a real «no»: declined, 3-D Secure, set-up error, Banorte unavailable, bank timeout |
| Not finished («Sin terminar») | the family closed the window, let it expire or started another attempt, or staff closed it as not charged (`cancelled`, `expired`, `superseded`, `not_found`) |
| Open | still pending: not a result yet |

The approval rate is `approved / (approved + failed)`: of the payments that got
an answer, how many were approved. An attempt nobody finished says nothing
about whether card payments work. In a live installation Payworks simulations
are left out; before go-live they are the only payments, so they count and the
panel says «Modo de prueba».

**The verdict** is a problem (red) when: `PAYMENTS_LIVE=true` with incomplete
configuration; the certificate is expired or unreadable; a payment failed with
a set-up error and none was approved after it; 3 or more payments got an answer
in 24 hours, none was approved and at least one failed for a reason that
points at the platform or at Banorte (`config_error`, `bank_unavailable`,
`bank_timeout`); the daily check or the probe found a local problem. It is a
warning (amber) when: the certificate expires within 30 days; the probe could
not reach Banorte; a daily job has not run for 36 hours; a payment has been
open for more than an hour; 3 or more payments got an answer in 24 hours and
none was approved, but every reason is the family's own card (3-D Secure, card
data). A run of bank declines alone is never an alarm (the rule of the hourly
alert in 9.6). A job that has never run
(right after this deploy, until the crontab is reinstalled) reads «Sin
ejecutar» and is not an alarm.

### 10.2 `probe_banorte` (the daily probe)

It proves, from the server, as much as can be proven **without creating any
transaction** (`backend/apps/payments/probe.py`). It complements
`check_banorte`: that one has no network, this one adds it.

| Check | What it proves | Network |
|---|---|---|
| Configuración | every `BANORTE_*` setting is present | none |
| Certificado | the merchant certificate loads, is not expired and is not within 30 days of expiring (`--warn-days`) | none |
| Cifrado de una solicitud de prueba | a synthetic one-child and several-children request passes `check_params` and is encrypted with the configured certificate (`dry_run_checkouts`: nothing saved, nothing sent) | none |
| Conexión segura con Banorte | the host of `BANORTE_SCRIPT_BASE` (`multicobros.banorte.com`) completes a TLS handshake with a certificate valid for that name | a TLS handshake on port 443, no HTTP request |
| Archivo que prepara la ventana de pago | `…/resources/js/jquery-3.3.1.js` answers `200` with script content | one `GET` |
| Ventana de pago de Banorte | `…/lightbox/checkoutV2.js` answers `200` with script content | one `GET` |

The two files are exactly the ones `start_checkout` hands to the family's
browser (a test keeps them in step).

**What it does not check, and why.** It never opens a payment, so it cannot
prove that Banorte accepts the merchant's user and password, that the terminal
exists, that 3-D Secure works or that a card would be approved. Proving any of
those needs a real request with an amount, and this integration has no other
kind: the server never talks to Banorte, the result of a payment reaches us
only through the family's browser (sections 1 and 2), and we know of no status
or echo call that is safe to make. So no live call is made at all. The first
real payment of the day is still the only proof of those; the hourly
success-rate alert (9.6) and the panel's verdict watch it.

**Hard rule.** Nothing in the probe may create, authorize, capture, refund or
leave pending a transaction, and it never calls an endpoint that takes a card
or an amount. In the code the network is two functions: `_tls_handshake`, and
`_get_static`, which can only `GET` and refuses any address that is not one of
those two files over https, with no parameters. `test_probe_banorte.py` fails
if a `POST`, the checkout or the settlement ever becomes reachable from it.

**Timeouts and errors.** 5 seconds to connect, 8 to read. A failed network
check is tried once more after 3 seconds. A network error never stops the
command: it becomes the result of that check. The command always ends
normally; read its output, the panel or the email.

**Where the result goes.** `OpsStatus` key `banorte_probe` (`{at, ok,
checks}`, no migration), read by the panel and the weekly summary.
`check_banorte` now leaves its own result the same way (`banorte_check_last`).

**Alert.** On failure the active admins get one email («la prueba diaria de
Banorte falló») when a failure appears or the set of failing checks changes,
then at most weekly while it lasts; success is quiet and re-arms the alert. A
local problem (configuration, certificate, encryption) that `check_banorte
--notify` already emailed about that morning is not emailed a second time.

```bash
docker compose exec app python manage.py probe_banorte            # run, record, alert
docker compose exec app python manage.py probe_banorte --dry-run  # print only
```

**When the probe fails:**

1. Open Pagos en línea, «Salud de pagos», «Ver detalle»: the failing check and
   its detail are under «Prueba diaria de Banorte». Look at «Último pago
   aprobado» too: an approval after the probe's time means families are
   paying.
2. *Configuración*, *Certificado* or *Cifrado*: run `check_banorte` on the
   server and follow section 3 (settings) or section 7 (certificate). These
   stop every payment until fixed.
3. *Conexión segura* or one of the two files: run `probe_banorte --dry-run`
   again a few minutes later. If it passes, it was a short interruption. If it
   keeps failing, open `https://multicobros.banorte.com` from another network:
   when it fails there too, the problem is Banorte's (call the bank's support
   line for MultiCobros); when it only fails from the server, the problem is
   the server's network or DNS.
4. Meanwhile families can top up at the cafetería desk.

The first run after a deploy is worth doing by hand with `--dry-run`: it
confirms Banorte's site answers requests that come from the server.

### 10.3 `payments_weekly_summary` (the Monday email)

Every Monday morning (Mexico City time) the active admins, the same people who
get every other card-payment alert (`ops_alerts.admin_recipients`), receive
one email about the week that just ended (Monday to Sunday): attempts,
approved payments and their total, the approval rate and its change against
the week before, payments not approved by reason, attempts not finished,
automatic retries and how many ended approved. And, as of that morning: card
top-ups still to verify in MultiCobros, the days left on the certificate and
the result of the last probe. It uses the school's email design
(`portal.emailing.EmailContent`).

It is sent **once per ISO week**: the week is stamped in `OpsStatus`
(`payments_weekly_summary`) only after the email went out. A second run does
nothing; a run that could not send leaves the week due, which is why the
crontab runs it at 08:00 and again at 11:00.

```bash
docker compose exec app python manage.py payments_weekly_summary --dry-run  # print it, send nothing
```

### 10.4 Cron lines

In `deploy/crontab.example`, block «Banorte card payments» (reinstall the
crontab on the VPS after the deploy: `crontab /opt/interlaken/deploy/crontab.example`):

```cron
25 6 * * * cd $COMPOSE && flock -n /tmp/interlaken-payments-probe.lock docker compose exec -T app python manage.py probe_banorte >> /var/log/interlaken/payments.log 2>&1
0 8,11 * * 1 cd $COMPOSE && flock -n /tmp/interlaken-payments-weekly.lock docker compose exec -T app python manage.py payments_weekly_summary >> /var/log/interlaken/payments.log 2>&1
```

## 11. A notice for a top-up left unfinished (2026-12-11, off by default)

Most card attempts that do not end in a charge are the family leaving Banorte's
window (section 10 and the «Cómo terminan los intentos» charts). Those endings
(`cancel`, `expire`, `supersede`) send the family nothing. With
`UNFINISHED_PAYMENT_REMINDERS=true` the family is told once, some time later:

> **Recarga de cafetería sin terminar.** Inició una recarga de $200.00 para la
> cafetería de (alumno) y no se completó. No se realizó ningún cargo a su
> tarjeta. Si aún desea recargar, puede hacerlo desde el portal. Si ya recargó
> de otra forma o ya no la necesita, no tiene que hacer nada.

It goes to the same people as every other top-up message
(`family_notify_recipients`, type «Pago», so each account's preferences apply),
with a «Recargar saldo» button that opens that child's cafetería page.

Rules, all in `apps/payments/reminders.py`:

| Rule | Value |
|---|---|
| Which attempts | The family left: cancelled, expired or replaced. Never a refusal, an unconfirmed payment or one staff checked in MultiCobros (each has its own message). |
| When | 45 minutes to 20 hours after the attempt ended, between 08:00 and 20:00 school time. |
| Not if | Any later top-up for that child exists (card or front desk), or a later card attempt. |
| How often | Once per attempt, at most once per child every 7 days. |
| Never | For an attempt during a known outage, while «Salud de pagos» reports a problem, or for a bank simulation once live. |

It never writes a payment or a top-up. What was sent is kept in `OpsStatus`
(`unfinished_payment_reminders`).

Preview on the server, with the switch on or off (sends and records nothing):

```
docker compose exec -T app python manage.py remind_unfinished_payments --dry-run
```

To turn it on: `UNFINISHED_PAYMENT_REMINDERS=true` in `deploy/.env`, then
`docker compose up -d app`. The cron line (every half hour, 08:12 to 19:42) is
already installed and does nothing while the switch is off.
