export interface User {
  last_login?: string | null;
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  role: 'admin' | 'parent' | 'student' | 'staff';
  avatar: string;
  whatsapp: string;
  has_usable_password?: boolean;
  /** Still on a temporary password: «Cree su contraseña» first (ProtectedRoute). */
  password_change_required?: boolean;
  notif_prefs?: {
    email_enabled: boolean;
    in_app_enabled: boolean;
    push_enabled: boolean;
  };
  /** Admin-console areas this account may use (every one for an admin; lib/areas.ts). */
  staff_areas?: string[];
  /** «Acceso total»: also sees «Estado del sistema» on Inicio. */
  is_superuser?: boolean;
  /** Job title of a staff account ("Secretaría", "Recepción"...). */
  staff_title?: string;
  /**
   * The caller's own staff cafetería account (only on /accounts/me/ and the
   * login answer): drives «Mi cafetería». Null for everyone without one.
   */
  cafeteria_account?: CafeteriaAccount | null;
}

/** A staff member's own cafetería wallet holder (StudentProfile tipo=personal). */
export interface CafeteriaAccount {
  id: number;
  tipo: PersonTipo;
  puesto: StaffPuesto | '';
  puesto_label: string;
  is_active: boolean;
  linked: boolean;
}

/** Pupil or staff member: who a cafetería wallet belongs to (2026-11-18). */
export type PersonTipo = 'alumno' | 'personal';

export type StaffPuesto =
  | 'sin_asignar' | 'direccion' | 'coordinacion' | 'docente' | 'administracion'
  | 'apoyo_escolar' | 'mantenimiento' | 'seguridad' | 'cafeteria' | 'otro';

/** What saving a person did with Loyverse (A7): shown by the form. */
export interface LoyverseLinkOutcome {
  status: 'linked' | 'already_linked' | 'not_found' | 'duplicate_code' | 'duplicate_email'
    | 'conflict' | 'taken' | 'unreachable' | 'error';
  message: string;
  balance?: string;
  customer_code?: string;
  matched_by?: string;
  replayed?: number;
}

export interface StudentProfile {
  id: number;
  user: User;
  student_id: string;
  /** The matrícula as Loyverse spells it (ci09932) when a card is bound, else student_id. */
  loyverse_code?: string;
  grade: string;
  group: string;
  loyverse_id: string;
  /** `personal` = a staff member's cafetería account (no grade; a puesto). */
  tipo?: PersonTipo;
  puesto?: StaffPuesto | '';
  puesto_label?: string;
  /** Present on create/update answers when the save looked the person up in Loyverse. */
  loyverse_link?: LoyverseLinkOutcome;
  enrollment_date?: string | null;
  is_active?: boolean;
  status?: 'active' | 'on_leave' | 'graduated' | 'withdrawn';
  /** Set when the student was archived: off every list, history kept (Restaurar brings it back). */
  archived_at?: string | null;
  birth_date?: string | null;
  age?: number | null;
  curp?: string;
  emergency_name?: string;
  emergency_phone?: string;
  emergency_rel?: string;
  /** Set when the medical fields came masked (P5-6): no access by role, or no consent. */
  medical_masked?: 'consent_required' | 'role';
  blood_type?: string;
  allergies?: string;
  medical_notes?: string;
  /**
   * Cafetería console only, present while the school's «La cafetería ve las
   * alergias» switch is on: true = the family authorised health data and
   * `allergies` carries that one field (may be empty); false = not authorised,
   * nothing is shown. Absent = the switch is off.
   */
  allergies_shared?: boolean;
  /** The inscripción the student came from (convert); its ficha can be downloaded. */
  registration?: number | null;
}

export interface CafeteriaBalance {
  id: number;
  student: StudentProfile;
  balance: string;
  low_balance_threshold: string;
  last_synced: string;
  /** Backend uses balance <= threshold; prefer this over recomputing. */
  is_low_balance?: boolean;
  /** Parent-set spend caps (F13). "0.00" disables the cap. */
  daily_spend_limit?: string;
  weekly_spend_limit?: string;
  /** Running spend for budget progress (family views only; null otherwise). */
  today_spend?: string | null;
  week_spend?: string | null;
  /** Paid card top-ups not in the balance yet (family views; empty otherwise). */
  pending_topups?: PendingTopUp[];
}

/** A paid card top-up waiting for the school's POS load (scheduled apply mode). */
export interface PendingTopUp {
  id: number;
  amount: string;
  paid_at: string | null;
  /** The POS load promised to the family (next school day, 07:30). */
  apply_due_at: string | null;
  /** Payment id: the folio on the comprobante and in the WhatsApp message. */
  folio: number | null;
}

/** When a card top-up reaches the wallet (GET /payments/availability/). */
export interface TopUpPolicy {
  mode: 'scheduled' | 'instant';
  apply_time: string;
  /** School WhatsApp, 10 digits ('' when not configured). */
  whatsapp: string;
  /** When a payment made right now would be applied (null in instant mode). */
  next_apply_at: string | null;
  /** The app writes card top-ups into Loyverse itself: 'instant' = approvals up
   *  to `auto_load_max` reach the cafetería in seconds. Absent from older servers. */
  auto_load?: 'off' | 'verified' | 'instant';
  auto_load_max?: string;
}

export interface CafeteriaTransactionItem {
  name: string;
  quantity: number | string;
  total: string | null;
  category?: string;
}

/** Loyverse customer snapshot (visits, lifetime spend, points). */
/** Loyverse customer snapshot (cafeteria LoyverseProfileSerializer), used by the
 *  family card (/cafeteria/cards/) and the admin student console. Declared once:
 *  two declarations silently merged into one type. */
export interface LoyverseProfile {
  customer_code: string;
  name: string;
  email: string;
  phone_number: string;
  address_code: string;
  note: string;
  first_visit: string | null;
  last_visit: string | null;
  total_visits: number;
  /** Loyverse's own figure: cash/card paid at the register only. The wallet is
   *  points, so it is $0 for most pupils: show `CafeteriaConsumption` instead. */
  total_spent: string;
  total_points: string;
  loyverse_created_at: string | null;
  synced_at: string;
}

/** «Consumo registrado»: every purchase in the school's ledger (the Loyverse
 *  wallet receipts mirrored by the portal). `since` is the local calendar date
 *  (YYYY-MM-DD) of the first one; null with no purchase yet. */
export interface CafeteriaConsumption {
  total: string;
  since: string | null;
}

/** Digital cafetería card for one child (from /cafeteria/cards/). */
export interface CafeteriaCard {
  student: {
    id: number; name: string; grade: string; group: string; student_id: string;
    /** A staff member's own cafetería account reads as its puesto, never «Alumno». */
    tipo?: PersonTipo; puesto?: StaffPuesto | ''; puesto_label?: string;
    /** The account's uploaded photo or its Google picture; '' = the empty frame. */
    photo?: string;
  };
  /** «Subir foto»: the school allows families to set the photo, and this is the caller's child. */
  can_upload_photo?: boolean;
  code: string;            // matrícula the POS scans (QR/barcode payload)
  linked: boolean;
  balance: string;
  /** Raw `balance <= threshold`; the card shows `low_balance_alert`. */
  is_low_balance: boolean;
  /** «Saldo bajo» as the family sees it: off while paid top-ups on their way reach the level. */
  low_balance_alert?: boolean;
  /** Paid card top-ups not in the balance yet (school's 7:30 POS load). */
  pending_topups?: PendingTopUp[];
  points: string | null;
  consumption: CafeteriaConsumption;
  loyverse: LoyverseProfile | null;
}

/** Read-only recent purchase pulled live from Loyverse. */
export interface LoyverseHistoryReceipt {
  receipt_number: string | null;
  date: string | null;
  type: 'purchase' | 'refund';
  amount: string;
  description: string;
  items: CafeteriaTransactionItem[];
}

export interface CafeteriaTransaction {
  id: number;
  student_id: number;
  transaction_type: 'purchase' | 'topup' | 'refund' | 'adjustment';
  amount: string;
  description: string;
  items: CafeteriaTransactionItem[];
  balance_after: string | null;
  /** False = history only: the receipt predates the opening balance, which already included it. */
  applied?: boolean;
  date: string;
  loyverse_receipt_id: string;
  /** Adjustments only: the signed amount from the audit row (credit "+", debit "-"). */
  adjustment_amount?: string | null;
}

/** An anonymous POS recarga of the same student and amount (cafeteria.hand_loads). */
export interface PosMirror {
  pos_transaction: number;
  pos_date: string;
  pos_amount: string;
}

export interface TopUpLogEntry {
  id: number;
  student_id: number;
  student_name: string;
  student_code: string;
  /** `personal` = a staff member's cafetería account («Personal» tag). */
  student_tipo?: PersonTipo;
  amount: string;
  method: 'online' | 'office';
  method_display: string;
  status: 'pending' | 'paid' | 'completed' | 'failed' | 'refunded';
  status_display: string;
  gateway: string;
  payment_status: string;
  gateway_tx_id: string;
  payment_id: number | null;
  /** Banorte operation data staff match in MultiCobros (null for cash top-ups). */
  banorte: BanorteOperation | null;
  created_at: string;
  processed_at: string | null;
  pos_loaded_at: string | null;
  pos_loaded_by_name: string;
  needs_pos_load: boolean;
  pos_unload_needed_at: string | null;
  pos_unloaded_at: string | null;
  pos_unloaded_by_name: string;
  needs_pos_unload: boolean;
  /** Scheduled apply: the POS load promised to the family and when it reached the wallet. */
  apply_due_at?: string | null;
  applied_at?: string | null;
  applied_via?: '' | 'instant' | 'staff' | 'pos_sync' | 'override' | 'auto_pos';
  applied_via_display?: string;
  applied_by_name?: string;
  /** The app writing this top-up into Loyverse (CAFETERIA_TOPUP_LOYVERSE_PUSH). */
  loyverse_push_state?: '' | 'waiting' | 'pushed' | 'check' | 'failed';
  loyverse_push_state_display?: string;
  loyverse_push_note?: string;
  loyverse_push_at?: string | null;
  /** The app will write this paid top-up into Loyverse itself: do not load it by hand. */
  loyverse_auto?: boolean;
  /** The money was found in Loyverse (someone loaded it into the POS by hand). */
  found_in_loyverse?: boolean;
  /** An anonymous POS recarga that may be this same money: ask before «Aplicar». */
  pos_mirror?: PosMirror | null;
  /** Paid, waiting to be loaded into the POS and applied. */
  needs_apply?: boolean;
  /** Past the time promised to the family. */
  apply_overdue?: boolean;
  /** Who paid a card top-up (null for cash). */
  payer?: { name: string; email: string; phone: string; paid_at: string; card_brand: string } | null;
  /** Loyverse customer code and points (last sync) next to the wallet balance. */
  loyverse_code?: string;
  loyverse_points?: string | null;
  wallet_balance?: string | null;
}

/** POST /payments/admin/<id>/banorte-verify/. Since 2026-11-18 the server
 *  also applies the top-up when Loyverse already has it, and says so. */
export interface BanorteVerifyResult {
  payment_id: number;
  verified_at: string | null;
  verified_by_name: string;
  /** Absent on an older server. */
  /** `auto_waiting`: the app writes it into Loyverse itself within minutes; staff must not load it. */
  apply_state?: 'applied' | 'waiting_verification' | 'waiting_pos' | 'pos_unknown' | 'auto_waiting' | 'not_applicable';
  /** The new wallet balance when applied. */
  balance?: string | null;
}

export interface BanorteOperation {
  control_number: string;
  /** The whole card charge as MultiCobros shows it (one child's row may be a part of it). */
  charge_amount?: string;
  /** The charge paid for several children (D3). */
  several_children?: boolean;
  /** When the attempt was opened (the date to look for in MultiCobros). */
  created_at?: string;
  referencia: string;
  codigo_aut: string;
  /** Payworks resultadoPayw: A aprobada, D declinada, R rechazada, T sin respuesta, N/E no procesada. */
  resultado: '' | 'A' | 'D' | 'R' | 'T' | 'N' | 'E';
  resultado_label?: string;
  /** Payworks' own answer (e.g. PAYW-3008) and text, and why we did not trust an answer. */
  codigo_payw?: string;
  texto?: string;
  last_error?: string;
  status_3d?: string;
  /** PRD is real money; AUT/DEC/RND are Payworks simulations. */
  mode: string;
  /** A Payworks simulation: no money moved, never loaded into the POS. */
  simulation?: boolean;
  marca_tarjeta: string;
  verified_at: string | null;
  verified_by_name: string;
  needs_verification: boolean;
  /** Why the payment failed (`PAYMENT_FAILURE` key) and its label. */
  failure_reason?: PaymentFailureReason | '';
  failure_label?: string;
  /** Why staff must look it up in MultiCobros ('' when nothing to check). */
  review_reason?: string;
  /** Pending or soft-failed: "Conciliar con MultiCobros" applies. */
  can_reconcile?: boolean;
}

/** Why a failed payment failed (backend `FAILURE_LABELS`). */
export type PaymentFailureReason =
  | 'cancelled' | 'expired' | 'superseded' | 'declined' | 'card_not_accepted' | 'bank_timeout' | 'config_error'
  | 'not_found' | 'auth_3ds' | 'card_invalid' | 'billing_incomplete' | 'bank_unavailable';

/** How the browser opens the checkout (`POST /cafeteria/topup/` → `checkout`). */
export type CheckoutStart =
  | { kind: 'redirect'; url: string }
  | { kind: 'lightbox'; params: string; env: string; script_url: string; jquery_url: string; control_number: string };

export interface BalanceAdjustment {
  id: number;
  kind: 'adjustment' | 'refund';
  kind_display: string;
  amount: string;
  reason: string;
  balance_after: string | null;
  admin_name: string;
  transaction: number | null;
  source_transaction: number | null;
  created_at: string;
}

export interface ReconcileRow {
  student_id: number;
  student_name: string;
  student_code: string;
  loyverse_id: string;
  local_balance: string;
  loyverse_balance: string | null;
  drift: string | null;
  in_sync: boolean;
  error: string | null;
}

export interface CafeteriaStudentDetail {
  balance: CafeteriaBalance;
  parents: Array<{ id: number; full_name: string; email: string; whatsapp: string }>;
  transactions: CafeteriaTransaction[];
  adjustments: BalanceAdjustment[];
  /** «Consumo registrado», the same figure as the family card. */
  consumption: CafeteriaConsumption;
  /** Full Loyverse customer snapshot; null when never synced. */
  loyverse: LoyverseProfile | null;
}

/** One child's part of a card payment for several children (owner points 2026-12-01, D3). */
export interface PaymentChild {
  id: number;
  student_id: number;
  student_name: string;
  amount: string;
  status: 'pending' | 'paid' | 'completed' | 'failed' | 'refunded';
  apply_due_at: string | null;
  applied_at: string | null;
  /** 'auto_pos': the app already wrote it into Loyverse (spendable now). */
  applied_via?: string;
  /** 'failed': the app could not write it into Loyverse; the school loads it. */
  loyverse_push_state?: string;
  /** The app writes it into Loyverse by itself, now or within minutes. */
  loyverse_auto?: boolean;
}

export interface Payment {
  id: number;
  // Only cafetería top-ups are sold through the app; 'other' is a legacy bucket.
  payment_type: 'cafeteria' | 'other';
  amount: string;
  currency: string;
  description: string;
  status: 'pending' | 'processing' | 'success' | 'failed' | 'refunded';
  /** Why a failed payment failed; '' unless `status` is 'failed'. */
  failure_reason?: PaymentFailureReason | '';
  failure_label?: string;
  /** What the family can do next (`another_card`, `one_payment_for_siblings`...), when the server says. */
  retry_hint?: string;
  gateway?: string;
  gateway_label?: string;
  /** Our número de control (not what the bank statement shows). */
  gateway_tx_id: string;
  gateway_ref?: string;
  /** Payworks referencia and número de autorización (the parent's bank shows these). */
  bank_reference?: string;
  auth_code?: string;
  student_id?: number | null;
  student_name?: string;
  /** The cafetería top-up it pays for: `paid` = received, waiting for the POS load. */
  topup?: {
    id: number;
    status: 'pending' | 'paid' | 'completed' | 'failed' | 'refunded';
    apply_due_at: string | null;
    applied_at: string | null;
    /** 'auto_pos': the app already wrote it into Loyverse (spendable now). */
    applied_via?: string;
  } | null;
  /** One card payment for several children (D3): each child's part. `[]` for one child. */
  children?: PaymentChild[];
  created_at: string;
  updated_at: string;
  /** Admin ledger only. */
  payer_name?: string;
  payer_email?: string;
  control_number?: string;
  mode?: string;
  simulation?: boolean;
  needs_verification?: boolean;
  /** Admin ledger only: the payment this one retries («Reintento seguro», 2026-12-07). */
  retry_of?: number | null;
  /** Admin ledger only: the portal started this retry by itself. */
  auto_retry?: boolean;
}


export interface Announcement {
  id: number;
  title: string;
  body: string;
  audience: 'all' | 'parents' | 'students' | 'staff';
  created_at: string;
}

export interface PreRegistrationData {
  child_name: string;
  child_dob: string;
  grade_applying: string;
  parent_name: string;
  email: string;
  phone: string;
  how_did_you_hear?: string;
  message?: string;
  wants_visit?: boolean;
}

export interface AvailabilitySlot {
  id: number;
  visit_type: 'open_class' | 'individual';
  date: string;
  start_time: string;
  end_time: string;
  capacity: number;
  location: string;
  spots_remaining: number;
  is_full: boolean;
}

export interface Booking {
  id: number;
  slot: number;
  visit_type: 'open_class' | 'individual';
  slot_date: string;
  slot_start_time: string;
  slot_end_time: string;
  slot_location: string;
  parent_name: string;
  parent_email: string;
  parent_phone: string;
  child_name: string;
  child_grade: string;
  /** Maternal and Preescolar bookings (owner points A2); null otherwise. */
  child_dob?: string | null;
  num_attendees: number;
  status: 'pending' | 'confirmed' | 'cancelled' | 'attended' | 'no_show';
  source: 'web' | 'whatsapp' | 'admin';
  confirmation_sent: boolean;
  created_at: string;
  /** Post-visit result («Resultado de la visita»), '' when not recorded. */
  outcome?: string;
  /** Console only: the admissions case the visit belongs to (owner 2026-11-26). */
  admissions_case?: { id: number; stage: string; stage_label: string } | null;
}

export interface DashboardData {
  children_count?: number;
  children?: Array<{ id: number; name: string; grade: string; group: string; student_id: string; tipo?: PersonTipo; puesto_label?: string }>;
  /** `pending_topups`: total of the paid card top-ups not applied yet (school's 7:30 POS load);
   *  `pending_topup_items`: the same top-ups one by one, with their promised load. */
  cafeteria_balances?: Array<{ student?: number; student_name: string; balance: string; low: boolean; last_synced: string; pending_topups?: string; pending_topup_items?: PendingTopUp[] }>;
  recent_payments?: Array<{ id: number; type: string; amount: string; status: string; date: string }>;
  /** True when the family account has no linked StudentProfile yet. */
  needs_family_link?: boolean;
  student_id?: string;
  grade?: string;
  group?: string;
  cafeteria_balance?: string;
  is_low_balance?: boolean;
  total_students?: number;
  total_users?: number;
  pending_preregistrations?: number;
  pending_registrations?: number;
  pending_payments?: number;
  total_revenue?: string;
  cafeteria_total_balance?: string;
  /** Pupils' wallets only (2026-11-18): the staff ones are counted apart. */
  cafeteria_students_balance?: string;
  /** Staff cafetería accounts' wallets (institutional ones hold large sums). */
  cafeteria_staff_balance?: string;
  /** Active staff cafetería accounts (tipo personal). */
  total_staff_accounts?: number;
  low_balance_count?: number;
  /** Active students whose Loyverse customer is gone (leavers to withdraw). */
  stale_links?: number;
  /** Cash requests to apply + real card top-ups to verify or load into the POS. */
  pending_topups?: number;
  pending_topups_office?: number;
  pending_topups_online?: number;
  /** Paid card top-ups waiting for the 07:30 POS load, and their total. */
  paid_topups_to_apply?: number;
  paid_topups_to_apply_total?: string;
  /** Paid card top-ups whose approval nobody verified in MultiCobros yet:
   *  how many, their total and when the oldest was paid (null when none). */
  topups_to_verify?: number;
  topups_to_verify_total?: string;
  topups_to_verify_oldest?: string | null;
  /** How many of them the app already loaded into the wallet and Loyverse. */
  topups_to_verify_loaded?: number;
  visits_today?: number;
  open_password_requests?: number;
  unhandled_messages?: number;
  recent_activity?: { id: number; when: string; actor: string; action: string; object_type: string; object_id: string; context: string }[];
  announcements?: Announcement[];
  unread_notifications?: number;
}

/** One append-only audit-trail row (core.AuditLog). */
export interface AuditLogEntry {
  id: number;
  actor: number | null;
  actor_label: string;
  action: 'create' | 'update' | 'delete' | 'permission' | 'export' | 'import';
  action_display: string;
  object_type: string;
  object_id: string;
  changes: Record<string, unknown>;
  context: string;
  created_at: string;
  /** What the row is about ("Ana Ríos", "Pago #4"); only the staff activity feed sends it. */
  object_label?: string;
}
