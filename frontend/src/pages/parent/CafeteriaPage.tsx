import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { bankWindowBox, noticeSpot } from '@/lib/besideBankWindow';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Coffee, CreditCard, Plus, Search, X, Wallet } from 'lucide-react';
import toast from 'react-hot-toast';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { AmexNotAccepted } from '@/components/ui/AmexNotAccepted';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { Modal } from '@/components/ui/Modal';
import { BanortePaymentNotice } from '@/components/ui/BanortePaymentNotice';
import { Pagination } from '@/components/ui/Pagination';
import CafeteriaCategoriesCard from '@/components/portal/CafeteriaCategoriesCard';
import { MovementAmount, MovementIcon } from '@/components/portal/Movement';
import { movementDirection, movementLabel } from '@/components/portal/movementRules';
import { SecurePaymentNote, TopUpUnavailable } from '@/components/portal/TopUp';
import { TOPUP_CTA_CLASS, topUpBlock } from '@/components/portal/topUpRules';
import { HistoryToolbar } from '@/components/portal/HistoryToolbar';
import { holderLine } from '@/components/portal/gradeLabel';
import { PendingTopUps } from '@/components/portal/PendingTopUps';
import { BalanceWithPending, PendingProjectionNote } from '@/components/portal/BalanceWithPending';
import { CardholderStep } from '@/components/portal/CardholderStep';
import { EMPTY_CARDHOLDER, cardholderErrors, type Cardholder } from '@/lib/cardholder';
import { useSelectedChildStore } from '@/store/selectedChildStore';
import { useAuthStore } from '@/store/authStore';
import { cafeteriaApi, downloadBlob, paymentsApi } from '@/services/api';
import { useMineScope, useMyCafeteriaPath } from '@/lib/cafeteriaScope';
import type { CafeteriaBalance, CafeteriaTransaction, CheckoutStart, Payment } from '@/types';
import { closeBanorteLightbox, openBanorteLightbox, type BanorteEvent } from '@/lib/banorteCheckout';
import { DateRangeFilter } from '@/components/ui/DateRangeFilter';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { SortChips, type SortOption } from '@/components/portal/SortChips';
import { PortalExportButtons } from '@/components/portal/PortalExportButtons';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { LIVE } from '@/lib/live';
import { LiveBadge } from '@/components/ui/LiveBadge';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { apiErrorCode, apiErrorMessage, apiErrorStatus, fieldErrorsOrNull } from '@/lib/apiErrors';
import { SafeRetry } from '@/components/portal/SafeRetry';
import {
  attemptFor, autoRetryDelay, AUTO_RETRY_MAX, canAutoRetry, cancelAutoRetry, OPEN_FAILED, rememberAttempt,
} from '@/lib/safeRetry';
import type { TopUpExtra } from '@/services/api';
import { forgetOpenCheckout, rememberOpenCheckout, sendBanorteResult } from '@/lib/banorteOutbox';
import { RETURN_PATH, useBanorteOutboxFlush, useOpenCheckouts } from '@/hooks/useBanorteOutbox';
import {
  parseRetryChildren, RETRY_MULTI, retrySearch, sameChildren, UNCONFIRMED, type RetryChild,
} from '@/lib/topupRetry';
import { familyReasonInline, PAYMENT_FAILURE, retryAdvice, retryHintFor } from '@/lib/status/payment';
import { uuid4 } from '@/lib/requestId';
import { budgetProblem, thresholdProblem } from '@/lib/validators';
import {
  applyNotice, applyPhrase, canTopUp, DEFAULT_WHATSAPP, formatCents, isScheduled, loadsInstantly, pendingCoversLowBalance, projectBalance,
} from '@/lib/topupApply';
import { formatMXN } from '@/lib/format';
import { plural } from '@/lib/plural';

const TX_PAGE_SIZE = 20;  // matches DRF PAGE_SIZE on MyTransactionsView
const TX_TYPES = ['purchase', 'topup', 'refund'] as const;
/** The four keys `TRANSACTION_ORDERING` whitelists (apps/cafeteria/views.py). */
const TX_SORT_OPTIONS: SortOption[] = [
  { key: 'date', label: 'Fecha' },
  { key: 'amount', label: 'Monto' },
  { key: 'type', label: 'Tipo' },
  { key: 'balance', label: 'Saldo' },
];
const TOPUP_MIN = 20;
/** Wizard: alumno y monto → método → titular de la tarjeta → revisar. */
type Step = 1 | 2 | 3 | 4;
// Fallback until /payments/availability/ answers (`max_amount`, $1,000 since 2026-11-22).
const TOPUP_MAX = 1000;
// The total of one card payment for several children (`group_max_amount`, $2,000).
const TOPUP_GROUP_MAX = 2000;
// Quick amounts in the top-up form ($20 and $50 for a snack or a lunch).
const TOPUP_PRESETS = [20, 50, 100, 200, 300, 500];

type TypeFilter = '' | 'purchase' | 'topup' | 'refund';

/** One start of a card payment: the family's «Ir a pagar», or a «Reintento seguro». */
interface Submission {
  /** `Idempotency-Key`: one per press; a new one for every retry. */
  key: string;
  children: RetryChild[];
  billing: Cardholder;
  remember: boolean;
  /** The failed payment this retries (`retry_of`), checked by the server. */
  retryOf?: number;
  /** Started by the portal itself (a countdown, or «Reintentar ahora»). */
  auto?: boolean;
  /** Automatic retries behind this payment in its chain. */
  autoCount: number;
  /** The payment whose attempt data an automatic retry reused. */
  from?: number;
}

/** Banorte's window open this long without a result: one gentle notice (2026-12-07, 35 minutes). */
const LONG_WAIT_MS = 10 * 60_000;

function topupErrorMessage(err: unknown): string {
  const fields = fieldErrorsOrNull(err);
  if (!fields) return 'No fue posible procesar la recarga. Intente nuevamente.';
  return fields.detail || fields.amount || 'No fue posible procesar la recarga. Revise el monto e intente nuevamente.';
}

/**
 * A replay of this «Ir a pagar» (the same `Idempotency-Key`, its first answer
 * lost): `409 {code: "idempotent_replay", payment_id, status, ...}`, never
 * the checkout again. The payment it names, and its status then.
 */
function replayedPayment(err: unknown): { id: number; status: string } | null {
  if (apiErrorStatus(err) !== 409) return null;
  const data = (err as { response?: { data?: { payment_id?: unknown; status?: unknown } } }).response?.data;
  const id = Number(data?.payment_id);
  return Number.isInteger(id) && id > 0 ? { id, status: typeof data?.status === 'string' ? data.status : '' } : null;
}

/** «Intentar de nuevo» opened the dialog: what happened to the attempt before. */
function retryNote(why: { reason: string; hint: string }): string | null {
  if (why.reason === UNCONFIRMED) {
    return 'El pago anterior quedó sin confirmación del banco. Si lo completó, no pague de nuevo: aparecerá en unos minutos.';
  }
  const failure = PAYMENT_FAILURE[why.reason];
  // «Puede intentarlo de nuevo» goes without saying here.
  const advice = retryHintFor(why.reason, why.hint) === 'try_again' ? null : retryAdvice(why.reason, why.hint);
  if (failure) return `El intento anterior no se completó: ${familyReasonInline(failure.family)}.${advice ? ` ${advice}` : ''}`;
  return advice;
}

export default function CafeteriaPage() {
  const queryClient = useQueryClient();
  // «Mi cafetería»: the caller's own staff wallet only (?mine=1 on every call).
  const mine = useMineScope();
  const myCafeteria = useMyCafeteriaPath();
  const storedChildId = useSelectedChildStore((s) => s.childId);
  const setChildId = useSelectedChildStore((s) => s.setChildId);
  const [topupAmount, setTopupAmount] = useState('');
  // Card payment is offered only when the server allows it for this family
  // (live, or a listed tester while Banorte runs its simulation).
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const { data: availability } = useQuery({
    // Per user: the answer depends on who is logged in (test accounts first).
    queryKey: ['payments-availability', userId],
    queryFn: () => paymentsApi.getAvailability().then((r) => r.data),
    staleTime: 60_000,
  });
  const onlineAvailable = availability?.online ?? false;
  // The server's minimum: $20 for every account, test accounts included (owner,
  // 2026-11-08: the "$1 (prueba)" option is gone).
  const topupMin = availability?.min_amount ? Number(availability.min_amount) || TOPUP_MIN : TOPUP_MIN;
  const topupMax = availability?.max_amount ? Number(availability.max_amount) || TOPUP_MAX : TOPUP_MAX;
  const groupMax = availability?.group_max_amount
    ? Number(availability.group_max_amount) || TOPUP_GROUP_MAX : TOPUP_GROUP_MAX;
  // Families pay by card only; there is no "pago en caja escolar" request.
  const topupMethod = 'online' as const;
  // Card top-ups reach the balance at the school's next POS load (7:30 on
  // school days) unless the server says they are credited on payment.
  const policy = availability?.topup_policy;
  const scheduled = isScheduled(policy);
  // The app loads card top-ups into the cafetería itself (production since
  // 2026-11-21): no «7:30 a.m.» promise for those (QA 2026-11-24).
  const instantLoad = loadsInstantly(policy);
  const whatsapp = policy?.whatsapp ?? DEFAULT_WHATSAPP;
  const [selectedStudent, setSelectedStudent] = useState<number | null>(null);
  // «Recargar a varios hijos en un solo pago» (owner points 2026-12-01, D3):
  // one card charge for several children, an amount per child. Banorte held a
  // sibling's same-amount payment made minutes after the first as a duplicate.
  const [multiMode, setMultiMode] = useState(false);
  const [multiAmounts, setMultiAmounts] = useState<Record<number, string>>({});
  // «Intentar de nuevo» opened the dialog: why the last attempt failed (?motivo= ?consejo=).
  const [retryWhy, setRetryWhy] = useState<{ reason: string; hint: string } | null>(null);
  // The server says this submission's payment is already running (409 + payment_id).
  const [inProgress, setInProgress] = useState<number | null>(null);
  // «Reintento seguro» on this page: Banorte's window could not open (nothing
  // reached Banorte), or an automatic retry that could not start. `paymentId`
  // names the attempt whose data a retry reuses (lib/safeRetry).
  const [pageRetry, setPageRetry] = useState<{
    reason: string; paymentId: number; stopped?: boolean; limitMessage?: string; version: number;
  } | null>(null);
  // A manual «Intentar de nuevo» of a failed payment (?de=): sent as `retry_of`
  // while the dialog still holds the same children and amounts.
  const retryLink = useRef<{ paymentId: number; children: RetryChild[] } | null>(null);
  // The payment whose Banorte window is open here, and the one that has been
  // open LONG_WAIT_MS without a result.
  const [payingId, setPayingId] = useState<number | null>(null);
  const [longWaitFor, setLongWaitFor] = useState<number | null>(null);
  const [longWaitDismissed, setLongWaitDismissed] = useState<number | null>(null);
  // `Idempotency-Key` of the current «Ir a pagar» submission (see topupMutation).
  const submitKey = useRef<string | null>(null);
  // Payments whose Banorte window this page already opened: never twice.
  const openedPayments = useRef(new Set<number>());
  // Recarga wizard step (BACKLOG P1-D1): 1 alumno+monto, 2 método, 3 revisión.
  const [showTopup, setShowTopup] = useState(false);
  const [topupStep, setTopupStep] = useState<Step>(1);
  // «Titular de la tarjeta» (Banorte/Cybersource requires it, owner 2026-10-20):
  // the family's saved data, else their account, until they edit it.
  const [cardholderDraft, setCardholderDraft] = useState<Cardholder | null>(null);
  const [rememberCardholder, setRememberCardholder] = useState(true);
  const [cardholderTouched, setCardholderTouched] = useState(false);
  const me = useAuthStore((s) => s.user);
  const { data: billingProfile } = useQuery({
    queryKey: ['billing-profile', userId],
    queryFn: () => paymentsApi.getBillingProfile().then((r) => r.data),
    enabled: showTopup,
    staleTime: 5 * 60_000,
  });
  const cardholder: Cardholder = cardholderDraft ?? {
    ...EMPTY_CARDHOLDER,
    first_name: me?.first_name ?? '',
    last_name: me?.last_name ?? '',
    email: me?.email ?? '',
    ...(billingProfile?.data ?? {}),
  };
  const cardholderReady = Object.keys(cardholderErrors(cardholder)).length === 0;
  const [thresholdStudent, setThresholdStudent] = useState<CafeteriaBalance | null>(null);
  const [thresholdValue, setThresholdValue] = useState('');
  const [budgetStudent, setBudgetStudent] = useState<CafeteriaBalance | null>(null);
  const [budgetDaily, setBudgetDaily] = useState('');
  const [budgetWeekly, setBudgetWeekly] = useState('');

  // History filters, sort and page live in the URL (Data Ops Phase 9), so a
  // filtered view survives refresh and Back: ?alumno= ?tipo= ?desde= ?hasta=
  // ?orden= ?page=. Any filter or sort change goes back to page 1.
  const { get, set } = useUrlFilters();
  const [page, setPage] = useUrlPage();
  const rawType = get('tipo');
  const filterType: TypeFilter = (TX_TYPES as readonly string[]).includes(rawType) ? (rawType as TypeFilter) : '';
  const filterFrom = get('desde');
  const filterTo = get('hasta');
  const rawSort = parseSort(get('orden'));
  const sort: SortState = TX_SORT_OPTIONS.some((o) => o.key === rawSort.key) ? rawSort : { key: '', dir: 'desc' };
  const ordering = serializeSort(sort) ?? undefined;

  const { data: balances, isLoading: balancesLoading, isError: balancesError, refetch: refetchBalances, dataUpdatedAt: balancesUpdatedAt, isFetching: balancesFetching } = useQuery<CafeteriaBalance[]>({
    // Its own key in «Mi cafetería», so a console user's two views never share a cache.
    queryKey: mine ? ['cafeteria-balances', 'mine'] : ['cafeteria-balances'],
    ...LIVE,
    queryFn: async () => {
      const { data } = await cafeteriaApi.getMyBalance(mine);
      return Array.isArray(data) ? data : [data];
    },
  });

  // The stored child (kept in this browser) only counts when it is one of this
  // family's: another account on the same phone, or a sibling unlinked or
  // archived, must not filter the page down to nothing (no card, no Recargar).
  const storedValid = storedChildId != null && !(balances && !balances.some((b) => b.student.id === storedChildId));

  // The alumno filter IS the portal child switcher (shared store), kept in
  // step with ?alumno= by the effect below. A valid ?alumno= (one of this
  // family's children) wins during render, so a shared link or Back never
  // fetches the wrong child's page first.
  const urlAlumno = get('alumno');
  const urlChild = balances?.some((b) => String(b.student.id) === urlAlumno) ? Number(urlAlumno) : null;
  // Siblings are never shown together: with several children the page is
  // always about ONE of them (the picked one, the linked one, else the first),
  // so balances, movements and categories never mix two wallets.
  const childId = storedValid
    ? storedChildId
    : urlChild ?? (balances && balances.length > 1 ? balances[0].student.id : null);
  // Keep the store on the child shown here, so Inicio and the other portal
  // pages follow; a single child needs no pick, so a stale id is just dropped.
  useEffect(() => {
    if (!balances || storedValid) return;
    if (childId != null) setChildId(childId);
    else if (storedChildId != null) setChildId(null);
  }, [balances, storedValid, childId, storedChildId, setChildId]);
  const filterStudent: number | 'all' = urlChild ?? childId ?? 'all';
  // One param set for the list and its export, so the file is the list.
  const historyParams = {
    student: filterStudent === 'all' ? undefined : filterStudent,
    type: filterType || undefined,
    from: filterFrom || undefined,
    to: filterTo || undefined,
    ordering,
    ...(mine ? { mine: 1 as const } : {}),
  };

  const { data: txData, isLoading: txLoading, isError: txError, refetch: refetchTx } = useQuery<{
    results: CafeteriaTransaction[]; count: number;
  }>({
    queryKey: ['cafeteria-transactions', filterStudent, filterType, filterFrom, filterTo, ordering, page, mine],
    ...LIVE,
    // The history only renders once balances are known (and ?alumno= can be
    // validated against them).
    enabled: !!balances,
    queryFn: async () => {
      const { data } = await cafeteriaApi.getTransactions({
        ...historyParams,
        page,
      });
      const results = data.results ?? data;
      return { results, count: data.count ?? results.length };
    },
    placeholderData: keepPreviousData,
  });
  const transactions = txData?.results;
  const txCount = txData?.count ?? 0;

  // ?alumno= ↔ child switcher, whichever side moved last wins: a new
  // selection in the switcher or the select is written to the URL (and resets
  // ?page=); a URL change (shared link, refresh, Back) naming one of this
  // family's children selects it in the store; an empty or foreign ?alumno=
  // just mirrors the store. Declared before the one-shot ?hijo= and ?recarga=
  // effects so their URL writes land last in the same pass.
  const lastSync = useRef({ childId, urlAlumno });
  useEffect(() => {
    if (!balances) return;
    const prev = lastSync.current;
    lastSync.current = { childId, urlAlumno };
    const want = childId == null ? '' : String(childId);
    if (urlAlumno === want) return;
    if (childId !== prev.childId) set({ alumno: want || null, page: null });
    else if (urlChild != null) setChildId(urlChild);
    else set({ alumno: want || null });
  }, [balances, childId, urlAlumno, urlChild, set, setChildId]);

  // Quick top-up deep link from the dashboard chips (`?recarga=200`): prefill
  // the amount and open the top-up modal for the child it names (or the
  // active one). The param is consumed immediately (replace, so Back does
  // not re-trigger) and out-of-range amounts are ignored. No payment logic
  // lives here — this only pre-selects what the existing modal already does.
  const [searchParams, setSearchParams] = useSearchParams();
  // ?hijo=<id> (profile page per-child button) selects that child once.
  useEffect(() => {
    const raw = searchParams.get('hijo');
    if (raw == null || !balances) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('hijo');
      return next;
    }, { replace: true });
    const id = Number(raw);
    if (balances.some((b) => b.student.id === id)) setChildId(id);
  }, [searchParams, setSearchParams, balances, setChildId]);
  useEffect(() => {
    const raw = searchParams.get('recarga');
    if (raw == null || !balances) return;
    // «Intentar de nuevo» (lib/topupRetry) adds the children of a payment for
    // several (?recarga=varios&hijos=10:100,12:150) and why the last attempt
    // did not go through (?motivo= ?consejo=). It only fills the dialog: the
    // family presses «Ir a pagar» again.
    const hijos = searchParams.get('hijos');
    const motivo = searchParams.get('motivo') ?? '';
    const consejo = searchParams.get('consejo') ?? '';
    const de = Number(searchParams.get('de'));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      ['recarga', 'hijos', 'motivo', 'consejo', 'de'].forEach((k) => next.delete(k));
      return next;
    }, { replace: true });
    const why = motivo || consejo ? { reason: motivo, hint: consejo } : null;
    let plan: { student: number; amount: string; multi: Record<number, string> | null };
    if (raw === RETRY_MULTI) {
      const wanted = parseRetryChildren(hijos).filter((c) => c.amount >= TOPUP_MIN && c.amount <= topupMax);
      const rows = wanted.flatMap((c) => {
        const b = balances.find((x) => x.student.id === c.student);
        return b && canTopUp(b) ? [{ id: b.student.id, amount: c.amount }] : [];
      });
      if (!rows.length) return;
      if (rows.length < wanted.length) {
        toast('Algunos alumnos del pago anterior no pueden recargarse en línea por ahora. Contacte al colegio.',
          { id: 'recarga-no-disponible' });
      }
      // One child left is an ordinary single-child top-up.
      plan = rows.length === 1
        ? { student: rows[0].id, amount: String(rows[0].amount), multi: null }
        : { student: rows[0].id, amount: '', multi: Object.fromEntries(rows.map((r) => [r.id, String(r.amount)])) };
    } else {
      // `?recarga=` with no amount (the portal's «Recargar» buttons, D3) opens
      // the dialog empty; an amount (the dashboard chips) prefills it.
      const amount = raw === '' ? null : Number(raw);
      // The dashboard tile names its child (?hijo=); otherwise the child on
      // screen, or the only one. Never a sibling instead: a family must not pay
      // for the wrong child when the one asked for cannot take a top-up
      // (QA 2026-11-24). The page opens on that child, whose card says why.
      const hijo = searchParams.get('hijo');
      const wanted = hijo != null ? Number(hijo) : childId;
      const target = wanted != null
        ? balances.find((b) => b.student.id === wanted)
        : balances.length === 1 ? balances[0] : undefined;
      if (!target) return;
      if (amount != null && (!Number.isFinite(amount) || amount < TOPUP_MIN || amount > topupMax)) return;
      if (!canTopUp(target)) {
        toast(`Por ahora no es posible recargar en línea a ${target.student.user.full_name}. Contacte al colegio para activar el servicio.`,
          { id: 'recarga-no-disponible' });
        return;
      }
      plan = { student: target.student.id, amount: amount == null ? '' : String(amount), multi: null };
    }
    // «Intentar de nuevo» of a failed payment: linked to it while the form holds the same values.
    const prefilled: RetryChild[] = plan.multi
      ? Object.entries(plan.multi).map(([s, a]) => ({ student: Number(s), amount: Number(a) }))
      : plan.amount ? [{ student: plan.student, amount: Number(plan.amount) }] : [];
    retryLink.current = Number.isInteger(de) && de > 0 && prefilled.length ? { paymentId: de, children: prefilled } : null;
    // Suppressed: one-shot URL command — the param is external navigation
    // state consumed (deleted) right above, so the modal state cannot be
    // derived from it and these one-time writes cannot cascade.
    /* eslint-disable react-hooks/set-state-in-effect */
    setRetryWhy(why);
    setSelectedStudent(plan.student);
    setTopupAmount(plan.amount);
    if (plan.multi) {
      setMultiAmounts(plan.multi);
      setMultiMode(true);
    }
    setShowTopup(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [searchParams, setSearchParams, balances, childId, topupMax]);

  // «Intentar de nuevo» from a notice on this page: the same address the
  // return page links to, so one effect (above) opens the dialog.
  const startRetry = (children: RetryChild[], why: { reason?: string; hint?: string; retryOf?: number } = {}) => {
    const add = new URLSearchParams(retrySearch(children, why));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      add.forEach((v, k) => next.set(k, v));
      return next;
    }, { replace: true });
  };

  const topupAmountNum = parseFloat(topupAmount);
  const topupAmountValid =
    Number.isFinite(topupAmountNum)
    && topupAmountNum >= topupMin
    && topupAmountNum <= topupMax;

  // Several children, one payment (D3): an amount per child, empty = not this one.
  const topupKids = (balances ?? []).filter(canTopUp);
  const canMulti = !mine && topupKids.length >= 2;
  const multiRows = topupKids.map((b) => {
    const raw = multiAmounts[b.student.id] ?? '';
    const num = parseFloat(raw);
    const issue = raw === '' ? null
      : !Number.isFinite(num) || num <= 0 ? 'Escriba un monto válido.'
        : num < topupMin ? `El mínimo por alumno es ${formatMXN(topupMin)}.`
          : num > topupMax ? `El máximo por alumno es ${formatMXN(topupMax)}.` : null;
    return { b, raw, num, issue };
  });
  const multiPicked = multiRows.filter((r) => r.raw !== '');
  const multiTotal = multiPicked.reduce((sum, r) => sum + (Number.isFinite(r.num) ? r.num : 0), 0);
  // The server refuses a larger total too (CAFETERIA_TOPUP_GROUP_MAX).
  const multiOverMax = multiPicked.length >= 2 && multiTotal > groupMax;
  const multiValid = multiPicked.length >= 1 && multiPicked.every((r) => !r.issue) && !multiOverMax;
  // One child picked in this mode is an ordinary single-child payment.
  const payMulti = multiMode && multiPicked.length >= 2;
  const payStudent = multiMode ? (multiPicked[0]?.b.student.id ?? null) : selectedStudent;
  const payAmount = multiMode ? multiTotal : topupAmountNum;
  // This payment waits for the school's load (not credited in seconds).
  const applyWaits = scheduled && !loadsInstantly(policy, payAmount);
  const stepOneReady = multiMode ? multiValid : topupAmountValid && !!selectedStudent;
  const resetTopup = () => {
    setShowTopup(false); setTopupAmount(''); setTopupStep(1); setMultiMode(false); setMultiAmounts({});
    setRetryWhy(null); setInProgress(null);
    submitKey.current = null;
    retryLink.current = null;
  };
  // Who and how much this payment is for, to offer the same values again.
  const payChildren: RetryChild[] = payMulti
    ? multiPicked.map((r) => ({ student: r.b.student.id, amount: r.num }))
    : payStudent != null && Number.isFinite(payAmount) ? [{ student: payStudent, amount: payAmount }] : [];

  // The bank holds a second same-amount payment made minutes later for a
  // sibling (D3): recent successful payments of this family, to suggest one payment.
  const { data: recentPaid, dataUpdatedAt: recentPaidAt } = useQuery({
    queryKey: ['payments-recent-success', userId],
    queryFn: () => paymentsApi.getMyPayments({ status: 'success', ordering: '-date' })
      .then((r) => ((r.data?.results ?? r.data ?? []) as Payment[])),
    enabled: showTopup && canMulti,
    staleTime: 30_000,
  });
  const siblingSameAmount = !multiMode && canMulti && topupAmountValid && selectedStudent != null
    && (recentPaid ?? []).some((p) => (
      p.student_id != null && p.student_id !== selectedStudent
      && Number(p.amount) === topupAmountNum
      // Measured from when the list was read (refreshed every 30 s while open).
      && recentPaidAt - Date.parse(p.created_at) <= 30 * 60_000
    ));

  const navigate = useNavigate();
  const [paying, setPaying] = useState(false);

  // Banorte lightbox: every callback goes to the backend (which decrypts the
  // result with a key this page never sees); the return page then shows the
  // settled outcome.
  const payWithBanorte = async (
    paymentId: number,
    checkout: Extract<CheckoutStart, { kind: 'lightbox' }>,
    submission: Submission,
  ) => {
    const { children } = submission;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setPaying(false);
      closeBanorteLightbox();
      navigate(`${RETURN_PATH}?payment_id=${paymentId}`);
    };
    const onEvent = async (event: BanorteEvent, response: unknown) => {
      // Stored first, then sent with retries (lib/banorteOutbox): a dropped
      // connection or a session that expired in Banorte's window no longer
      // loses the result. Answers the first try, or null while it retries;
      // the return page asks the server either way.
      const answer = await sendBanorteResult(paymentId, event, response);
      const status = answer?.status ?? '';
      if (done) return;
      if (event === 'success' || event === 'cancel') return finish();
      if (event === 'error') {
        // Banorte's error window only offers «Salir», and «Salir» may close it
        // without any callback: the page must never stay «Abriendo pago
        // seguro…» behind it (2026-12-04, families saw it spin until they
        // reloaded). Free the button whatever the answer.
        setPaying(false);
        // A closed attempt (cancelled in 3D Secure, or Banorte refused our
        // request before charging): the return page says why and that no
        // charge was made, so the family is not left reading Banorte's
        // «Revise parámetros de envío».
        if (status === 'failed') return finish();
        // Still open: a later callback (success, cancel, closed) can settle it.
        return;
      }
      // Window closed. With a final answer the return page says what happened.
      if (status === 'failed' || status === 'success') return finish();
      // Without one, the page stays and the «sin confirmar» notice above the
      // wallets says what to do (it stays until the bank's answer is known).
      done = true;
      setPaying(false);
      void queryClient.invalidateQueries({ queryKey: ['cafeteria-balances'] });
    };
    // Once per Payment: a new attempt is always a new Payment (a new «Ir a pagar» or «Reintento seguro»).
    openedPayments.current.add(paymentId);
    rememberOpenCheckout(paymentId, children);
    // What a «Reintento seguro» of this payment would reuse, in this tab only.
    rememberAttempt({
      paymentId, children, billing: submission.billing, remember: submission.remember, autoCount: submission.autoCount,
    });
    setPageRetry(null);
    setPayingId(paymentId);
    setPaying(true);
    try {
      await openBanorteLightbox(checkout, (event, response) => { void onEvent(event, response); });
    } catch {
      setPaying(false);
      // The window never opened, so nothing reached Banorte and nothing was
      // charged: «Reintento seguro» opens a new one by itself.
      forgetOpenCheckout(paymentId);
      setPageRetry({ reason: OPEN_FAILED, paymentId, version: Date.now() });
    }
  };

  // The server already started this submission (409 replay) and never hands
  // its checkout out twice. A window this page holds stays as it is;
  // otherwise the payment's status decides what the family reads.
  const showReplayed = async ({ id, status: fromReplay }: { id: number; status: string }) => {
    if (openedPayments.current.has(id)) {
      setInProgress(id);
      return;
    }
    let status = fromReplay;
    try {
      status = ((await paymentsApi.getPaymentStatus(id)) as { data: Payment }).data?.status ?? fromReplay;
    } catch {
      /* the replay's own status will do */
    }
    if (status === 'success' || status === 'refunded') {
      resetTopup();
      navigate(`${RETURN_PATH}?payment_id=${id}`);
      return;
    }
    if (status === 'failed') {
      toast.error('Ese intento de pago ya terminó sin cobro. Presione «Ir a pagar» para empezar uno nuevo.');
      return;
    }
    // Still pending: «ya hay un pago en curso», with its result; a new press starts over (new key).
    setInProgress(id);
  };

  // «Ir a pagar» starts a card payment: one request at a time, even for a
  // double click before the button shows it is busy. Each submission carries
  // an `Idempotency-Key`: the same submission sent twice is one Payment.
  const once = useSingleFlight();
  const topupMutation = useMutation({
    mutationFn: (s: Submission): Promise<{ data: { payment_id?: number; checkout?: CheckoutStart } }> => {
      const extra: TopUpExtra = {
        billing: { ...s.billing },
        remember_billing: s.remember,
        ...(s.retryOf ? { retry_of: s.retryOf } : {}),
        ...(s.auto ? { auto: true } : {}),
      };
      const opts = { idempotencyKey: s.key };
      return s.children.length > 1
        ? cafeteriaApi.requestTopUpMulti(s.children.map((c) => ({ student: c.student, amount: c.amount })), extra, opts)
        : cafeteriaApi.requestTopUp(s.children[0].student, s.children[0].amount, topupMethod, extra, opts);
    },
    onSuccess: ({ data }, s) => {
      // Answered: the next «Ir a pagar» is a new attempt, with a new key.
      if (!s.auto) submitKey.current = null;
      if (data?.checkout) {
        const checkout = data.checkout;
        // The same submission answered again (its key replayed): that window
        // was already opened here, and a Payment is never opened twice.
        if (data.payment_id && openedPayments.current.has(data.payment_id)) {
          setInProgress(data.payment_id);
          return;
        }
        // Back from the bank, the page opens on the child that was paid for
        // (its «Recarga por aplicar» visible), not the previously selected sibling.
        if ((balances?.length ?? 0) > 1) setChildId(s.children[0].student);
        resetTopup();
        if (checkout.kind === 'lightbox' && data.payment_id) {
          void payWithBanorte(data.payment_id, checkout, s);
        } else if (checkout.kind === 'redirect') {
          // Local development without Banorte credentials: the mock page.
          window.location.assign(checkout.url);
        }
        return;
      }
      toast.error('No se pudo abrir el pago con tarjeta. Intente de nuevo.');
    },
    onError: async (err, s) => {
      const code = apiErrorCode(err);
      if (s.auto) {
        // A «Reintento seguro» that could not start: never tried again by
        // itself (no loop). Over the server's limit, the block says so; any
        // other refusal or a lost connection, the family decides.
        setPageRetry({
          reason: s.retryOf ? 'bank_unavailable' : OPEN_FAILED,
          paymentId: s.from ?? s.retryOf ?? 0,
          stopped: true,
          limitMessage: code === 'retry_limit' ? apiErrorMessage(err) : undefined,
          version: Date.now(),
        });
        if (code !== 'retry_limit') toast.error(apiErrorMessage(err, 'No se pudo abrir de nuevo el pago. Intente usted mismo.'));
        return;
      }
      // Any answer closes this submission: the next tap is a new attempt
      // with a new key. No answer at all (the connection dropped): the next
      // tap is the same request again, same key, so the server never creates
      // a second Payment for it.
      if (apiErrorStatus(err) !== undefined) submitKey.current = null;
      const replay = replayedPayment(err);
      if (replay) {
        await showReplayed(replay);
        return;
      }
      // The server would not link this to the payment it retries: the next
      // press goes as a plain new payment.
      if (s.retryOf && code?.startsWith('retry_')) retryLink.current = null;
      toast.error(topupErrorMessage(err));
      // The server found a problem in the cardholder data: back to that step.
      if (fieldErrorsOrNull(err)?.billing) { setCardholderTouched(true); setTopupStep(3); }
    },
  });
  const goPay = () => once(() => {
    setInProgress(null);
    const key = submitKey.current ?? uuid4();
    submitKey.current = key;
    // «Intentar de nuevo» of a failed payment with the same values: linked to
    // it (`retry_of`, a manual retry); its automatic retries still count.
    const link = retryLink.current && sameChildren(retryLink.current.children, payChildren)
      ? retryLink.current.paymentId : undefined;
    return topupMutation.mutateAsync({
      key, children: payChildren, billing: cardholder, remember: rememberCardholder,
      retryOf: link, autoCount: link ? (attemptFor(link)?.autoCount ?? 0) : 0,
    });
  });

  // «Reintento seguro»: a NEW payment (new key, new control number) with the
  // same children, amounts and cardholder of the attempt `from`, straight into
  // a new Banorte window. The family still types the card and approves it.
  const startSafeRetry = (from: number, retryOf?: number) => {
    const attempt = attemptFor(from);
    if (!attempt) return;
    once(() => topupMutation.mutateAsync({
      key: uuid4(), children: attempt.children, billing: attempt.billing, remember: attempt.remember,
      retryOf, auto: true, autoCount: attempt.autoCount + 1, from,
    }));
  };

  // ?reintento=<payment_id>: the return page's «Reintento seguro» (countdown
  // over, or «Reintentar ahora») after a temporary Banorte failure. With the
  // attempt's data in this tab, the new payment starts at once and Banorte's
  // window opens; without it, the prefilled dialog (never paying by itself).
  const handledRetry = useRef<string | null>(null);
  useEffect(() => {
    const raw = searchParams.get('reintento');
    if (raw == null || !balances || handledRetry.current === raw) return;
    handledRetry.current = raw;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('reintento');
      return next;
    }, { replace: true });
    const id = Number(raw);
    const attempt = Number.isInteger(id) && id > 0 ? attemptFor(id) : null;
    if (!attempt) return;
    const payable = attempt.children.every((c) => balances.some((b) => b.student.id === c.student && canTopUp(b)));
    if (canAutoRetry('bank_unavailable', attempt) && payable) {
      startSafeRetry(id, id);
      return;
    }
    const add = new URLSearchParams(retrySearch(attempt.children, { reason: 'bank_unavailable', retryOf: id }));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      add.forEach((v, k) => next.set(k, v));
      return next;
    }, { replace: true });
  // startSafeRetry is recreated each render; the param drives this one-shot effect.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, setSearchParams, balances]);

  // Banorte's window open 10 minutes without a result (2026-12-07: a window
  // left 35 minutes failed): one gentle notice that closing it and paying
  // again is safe. Off Banorte's window: in the page on phones, in a corner on wide screens.
  useEffect(() => {
    if (!paying || payingId == null) return undefined;
    const timer = window.setTimeout(() => setLongWaitFor(payingId), LONG_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [paying, payingId]);
  const showLongWait = paying && payingId != null && longWaitFor === payingId && longWaitDismissed !== payingId;
  // The notice sits where it cannot touch the bank's window (lib/besideBankWindow):
  // the margin beside it, the band above or below it, else it stays in the page.
  const longWaitRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = longWaitRef.current;
    if (!showLongWait || !el) return undefined;
    const place = () => {
      const view = { w: window.innerWidth, h: window.innerHeight };
      const heightAt = (width: number) => {
        Object.assign(el.style, { position: 'fixed', visibility: 'hidden', top: '0', left: '0', width: `${width}px` });
        return el.offsetHeight;
      };
      const spot = noticeSpot(view, bankWindowBox(view), heightAt);
      if (spot) {
        Object.assign(el.style, { position: 'fixed', visibility: '', top: `${spot.top}px`, left: `${spot.left}px`, width: `${spot.width}px`, zIndex: 'var(--z-overlay)' });
      } else {
        Object.assign(el.style, { position: '', visibility: '', top: '', left: '', width: '', zIndex: '' });
      }
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [showLongWait]);

  // Every Banorte result this browser still holds goes to the server on load
  // (also from PortalLayout; one delivery per result either way).
  useBanorteOutboxFlush();
  // A Banorte window opened for one of these wallets (in this tab before a
  // reload, or in another tab) whose result is not known: «sin confirmar».
  const openRecords = useOpenCheckouts();
  const shownIds = new Set((balances ?? []).map((b) => b.student.id));
  const unconfirmed = paying ? undefined
    : openRecords.find((o) => o.children.some((c) => shownIds.has(c.student)));
  // The same children already have a window open, maybe in another tab: the
  // server replaces that attempt with this one.
  const payIds = new Set(payChildren.map((c) => c.student));
  const openForSame = openRecords.find((o) => o.children.some((c) => payIds.has(c.student)));

  // Family-set low-balance alert threshold (#12).
  const thresholdMutation = useMutation({
    mutationFn: () =>
      cafeteriaApi.updateLowBalanceThreshold(
        thresholdStudent!.student.id, parseFloat(thresholdValue)),
    onSuccess: () => {
      toast.success('Alerta de saldo bajo actualizada.');
      setThresholdStudent(null);
      queryClient.invalidateQueries({ queryKey: ['cafeteria-balances'] });
    },
    // The server's reason (e.g. above the maximum) before the generic message.
    onError: (err) => toast.error(apiErrorMessage(err, 'No se pudo actualizar la alerta. Intente nuevamente.')),
  });
  // Up to the largest single top-up (QA 2026-11-24: $99,999 was accepted); the server checks it too.
  const thresholdIssue = thresholdValue === '' ? null : thresholdProblem(thresholdValue, topupMax);

  // Family-set daily/weekly spending budget (#13). Empty field → 0 (disabled).
  const budgetMutation = useMutation({
    mutationFn: () =>
      cafeteriaApi.updateSpendLimits(budgetStudent!.student.id, {
        daily_spend_limit: budgetDaily === '' ? 0 : parseFloat(budgetDaily),
        weekly_spend_limit: budgetWeekly === '' ? 0 : parseFloat(budgetWeekly),
      }),
    onSuccess: () => {
      toast.success('Presupuesto de cafetería actualizado.');
      setBudgetStudent(null);
      queryClient.invalidateQueries({ queryKey: ['cafeteria-balances'] });
    },
    onError: (err) => toast.error(apiErrorMessage(err, 'No se pudo actualizar el presupuesto. Intente nuevamente.')),
  });
  // A daily cap above the weekly one could never be reached (QA 2026-11-24); the server checks it too.
  const budgetIssue = budgetProblem(budgetDaily, budgetWeekly);

  const openBudget = (b: CafeteriaBalance) => {
    setBudgetStudent(b);
    const d = parseFloat(b.daily_spend_limit ?? '0');
    const w = parseFloat(b.weekly_spend_limit ?? '0');
    setBudgetDaily(d > 0 ? d.toFixed(0) : '');
    setBudgetWeekly(w > 0 ? w.toFixed(0) : '');
  };

  const [refreshing, setRefreshing] = useState(false);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const { data } = await cafeteriaApi.refreshFromLoyverse();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['cafeteria-balances'] }),
        queryClient.invalidateQueries({ queryKey: ['cafeteria-transactions'] }),
        queryClient.invalidateQueries({ queryKey: ['cafeteria-spending-categories'] }),
      ]);
      const created = data?.created ?? 0;
      // The families' words: «la caja de cafetería», never the POS vendor (D5).
      toast.success(
        created > 0
          ? `Actualizado: ${plural(created, 'compra nueva', 'compras nuevas')} de la caja de cafetería.`
          : 'Saldo y movimientos al día con la caja de cafetería.',
      );
    } catch {
      toast.error('No se pudo actualizar con la caja de cafetería. Intente de nuevo.');
    } finally {
      setRefreshing(false);
    }
  };

  // The statement is for the child on screen: the selected one, or the only one.
  const statementStudent = childId ?? (balances?.length === 1 ? balances[0].student.id : null);
  const downloadStatement = async () => {
    if (!statementStudent) return;
    try {
      const month = format(new Date(), 'yyyy-MM');
      const { data } = await cafeteriaApi.statementPdf(statementStudent, month, mine);
      downloadBlob(data, `estado-cuenta-cafeteria-${month}.pdf`);
    } catch {
      toast.error('No se pudo generar el estado de cuenta.');
    }
  };

  // The download is the list on screen: same alumno, tipo, fechas and orden.
  const exportMovements = async (fmt: 'csv' | 'xlsx') =>
    (await cafeteriaApi.exportMyTransactions({ fmt, ...historyParams })).data as Blob;

  // History filters: track whether any is active so we can give feedback and a
  // one-tap reset (the list auto-applies filters, so without this a filter that
  // matches nothing looks like a dead end).
  const filtersActive =
    filterType !== '' || filterFrom !== '' || filterTo !== '';
  const clearFilters = () => set({ tipo: null, desde: null, hasta: null, page: null });

  if (balancesError) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="font-head text-fluid-xl font-bold leading-tight tracking-[-0.3px] text-ink">Cafetería</h1>
          <p className="mt-1 text-fluid-sm text-muted">Consulte el saldo y los movimientos del servicio de cafetería.</p>
        </div>
        <Card><ErrorState onRetry={() => refetchBalances()} /></Card>
      </div>
    );
  }

  const visibleBalances = childId == null
    ? (balances ?? [])
    : (balances ?? []).filter((b) => b.student.id === childId);

  // With several children the history says whose it is (D8).
  const shownFirst = visibleBalances[0]?.student.user.full_name.split(' ')[0];
  const historyTitle = (balances?.length ?? 0) > 1 && shownFirst ? `Movimientos de ${shownFirst}` : 'Historial de movimientos';
  // The empty history offers «Recargar» only for a wallet that takes one.
  const shownTopUp = visibleBalances.find(canTopUp);
  const openTopup = (studentId: number) => { setSelectedStudent(studentId); setShowTopup(true); };
  // A staff member's own wallet (2026-11-18): «Mi cafetería», no «Grupo».
  const ownWallet = mine || (!!balances?.length && balances.every((b) => b.student.tipo === 'personal'));
  // The wizard speaks of «la cuenta» when it tops up a staff wallet, never
  // «el alumno» (QA 2026-11-24).
  const topupIsStaff = (balances ?? []).find((b) => b.student.id === selectedStudent)?.student.tipo === 'personal';
  const holderLabel = topupIsStaff ? 'Cuenta' : 'Alumno';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="font-head text-fluid-xl font-bold leading-tight tracking-[-0.3px] text-ink">{ownWallet ? 'Mi cafetería' : 'Cafetería'}</h1>
          <p className="mt-1 text-fluid-sm text-muted">
            {instantLoad
              ? 'Consulte el saldo y los movimientos. Una recarga con tarjeta se suma al saldo en unos segundos, al confirmarse el pago.'
              : scheduled
                ? 'Consulte el saldo y los movimientos. Una recarga con tarjeta se suma al saldo cuando el colegio la carga en la caja de cafetería (días hábiles, 7:30 a.m.).'
                : 'Consulte el saldo y los movimientos. Tras una recarga en línea, el saldo aparece aquí al confirmarse el pago.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 self-start print:hidden">
          {mine && (
            <Link to={`${myCafeteria}/credencial`} className="btn-outline min-h-[44px] text-sm">
              Ver mi credencial
            </Link>
          )}
          <LiveBadge
            updatedAt={balancesUpdatedAt}
            isFetching={balancesFetching || refreshing}
            busy={refreshing}
            onRefresh={refresh}
            className="min-h-[44px] px-1"
          />
        </div>
      </div>

      {/* A payment whose Banorte window was opened and whose answer we do not
          have (a reload or app switch mid-payment, «Salir» without a
          callback, another tab): what to do, instead of nothing. */}
      {unconfirmed && (
        <div role="status" className="rounded-md border border-amber/40 bg-amber/[0.07] p-4 text-sm text-ink print:hidden">
          <div className="flex items-start justify-between gap-3">
            <p className="font-semibold">Pago con folio {unconfirmed.paymentId} sin confirmar</p>
            <button
              type="button"
              onClick={() => forgetOpenCheckout(unconfirmed.paymentId)}
              aria-label="Ocultar este aviso"
              className="-m-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1 leading-relaxed text-muted">
            Se abrió la ventana de Banorte y aún no tenemos la respuesta del banco. Si completó el pago,
            aparecerá en unos minutos: no pague de nuevo. Si no lo completó, puede intentarlo otra vez.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link to={`${RETURN_PATH}?payment_id=${unconfirmed.paymentId}`} className="btn-secondary min-h-[44px] text-sm">
              Ver estado del pago
            </Link>
            <button type="button" className="btn-outline min-h-[44px] text-sm"
              onClick={() => startRetry(unconfirmed.children, { reason: UNCONFIRMED })}>
              Intentar de nuevo
            </button>
          </div>
        </div>
      )}
      {/* «Reintento seguro» on this page: the window could not open, or an
          automatic retry that could not start. */}
      {pageRetry && !paying && (() => {
        const attempt = attemptFor(pageRetry.paymentId);
        const kids = attempt?.children ?? [];
        return (
          <div className="relative print:hidden">
            <SafeRetry
              key={`${pageRetry.paymentId}-${pageRetry.version}`}
              title={pageRetry.reason === OPEN_FAILED
                ? 'No se pudo abrir la ventana de pago de Banorte'
                : 'Banorte no pudo procesar el pago en ese momento'}
              auto={!pageRetry.stopped && canAutoRetry(pageRetry.reason, attempt)}
              delaySeconds={autoRetryDelay(attempt?.autoCount ?? 0)}
              limitReached={!!pageRetry.limitMessage || (attempt?.autoCount ?? 0) >= AUTO_RETRY_MAX}
              limitMessage={pageRetry.limitMessage}
              cancelled={attempt?.cancelled}
              busy={topupMutation.isPending}
              onRetryNow={() => startSafeRetry(
                pageRetry.paymentId, pageRetry.reason === OPEN_FAILED ? undefined : pageRetry.paymentId)}
              onCancel={() => cancelAutoRetry(pageRetry.paymentId)}
              onManual={kids.length ? () => {
                setPageRetry(null);
                startRetry(kids, pageRetry.reason === OPEN_FAILED ? {} : { reason: pageRetry.reason, retryOf: pageRetry.paymentId });
              } : undefined}
            />
            <button
              type="button"
              onClick={() => { cancelAutoRetry(pageRetry.paymentId); setPageRetry(null); }}
              aria-label="Ocultar este aviso"
              className="absolute right-1 top-1 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        );
      })()}

      {/* Banorte's window open 10 minutes: beside, above or below Banorte's
          window when there is room, else in the page. Never over it. */}
      {showLongWait && (
        <div ref={longWaitRef} role="status"
          className="rounded-md border border-line bg-white p-4 text-sm text-ink shadow-card print:hidden">
          <div className="flex items-start justify-between gap-2">
            <p className="font-semibold">¿Sigue en la ventana de pago?</p>
            <button type="button" onClick={() => setLongWaitDismissed(payingId)} aria-label="Ocultar este aviso"
              className="-m-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1 leading-relaxed text-muted">
            La ventana de Banorte lleva 10 minutos abierta y puede expirar. Si todavía no confirma el pago, puede
            cerrarla y pagar de nuevo sin riesgo: no se hace ningún cargo hasta que usted lo confirme.
          </p>
        </div>
      )}

      {balancesLoading ? (
        <div className="space-y-4" aria-busy="true" aria-label="Cargando cafetería">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {[0, 1].map((i) => <div key={i} className="skeleton h-[260px] rounded-md" />)}
          </div>
          <Card><ListSkeleton rows={4} /></Card>
        </div>
      ) : null}

      {/* Every child's wallet, all alike (D2: the second child is never
          buried), two per row from the iPad up. The header's one switcher
          picks whose spending and movements show below. */}
      {!balancesLoading && balances && balances.length > 0 && (
      <div id="saldos-cafeteria" className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 lg:gap-5">
        {balances.map((b) => {
          // Prefer API flag (balance <= threshold); fall back to same inequality.
          const isLow = typeof b.is_low_balance === 'boolean'
            ? b.is_low_balance
            : parseFloat(b.balance) <= parseFloat(b.low_balance_threshold ?? '20');
          // Not while paid card top-ups on their way cover the alert level (same rule as the e-mail).
          const showLow = isLow && !pendingCoversLowBalance(b.balance, b.low_balance_threshold, b.pending_topups);
          const block = topUpBlock(b);
          const staffWallet = b.student.tipo === 'personal';
          return (
            <Card key={b.id} className="flex flex-col" role="group" aria-label={`Monedero de ${b.student.user.full_name}`}>
              {/* Name and grade wrap, never cut (D7). */}
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-md bg-green-50 text-green-700">
                  <Coffee className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="break-words font-head text-base font-bold leading-snug text-ink">{b.student.user.full_name}</h2>
                  <p className="break-words text-xs text-muted">{holderLine(b.student)}</p>
                </div>
                {showLow && <Badge variant="warning">Saldo bajo</Badge>}
              </div>

              {/* The real balance and, while paid top-ups wait for the 7:30 load,
                  «$150.00 → $350.00»; the line goes full width under the row,
                  the list below says the same per top-up (so no toggle here). */}
              <div className="mt-4 flex items-end justify-between gap-3">
                <BalanceWithPending
                  className="min-w-0 flex-1"
                  balance={b.balance}
                  pending={b.pending_topups}
                  low={showLow}
                  note={false}
                />
                {b.last_synced && (
                  <p className="shrink-0 pb-1 text-right text-[11px] leading-tight text-subtle">
                    Actualizado<br />{format(new Date(b.last_synced), 'd MMM HH:mm', { locale: es })}
                  </p>
                )}
              </div>
              <PendingProjectionNote
                balance={b.balance}
                pending={b.pending_topups}
                className="mt-1.5 text-xs leading-snug text-muted"
              />

              <PendingTopUps items={b.pending_topups ?? []} whatsapp={whatsapp} applyTime={policy?.apply_time} />

              {/* No online top-up for this wallet: the reason, not a button (A12). */}
              {block && (
                <TopUpUnavailable className="mt-3" block={block} staff={staffWallet}
                  name={b.student.user.full_name.split(' ')[0]} />
              )}

              {canTopUp(b) && (
                <Button
                  variant="primary"
                  onClick={() => openTopup(b.student.id)}
                  loading={paying}
                  disabled={paying}
                  className={`mt-4 w-full ${TOPUP_CTA_CLASS}`}
                >
                  <Plus size={16} aria-hidden="true" /> {paying ? 'Abriendo pago seguro…' : 'Recargar'}
                </Button>
              )}
              {canTopUp(b) && <SecurePaymentNote className="mt-2" />}

              <button
                type="button"
                onClick={() => {
                  setThresholdStudent(b);
                  setThresholdValue(parseFloat(b.low_balance_threshold ?? '20').toFixed(0));
                }}
                className="mt-1 inline-flex min-h-[44px] items-center self-start rounded-sm text-left text-xs font-medium text-subtle transition hover:text-purple focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30 print:hidden"
              >
                {/* One text run: in an inline-flex button the spaces at the edges
                    of separate text nodes collapse («saldo bajo:$20· Cambiar»). */}
                <span>
                  Alerta de saldo bajo: <span className="font-semibold">{formatMXN(b.low_balance_threshold ?? '20')}</span> · Cambiar
                </span>
              </button>

              {/* Spending budget (#13): progress vs the parent-set daily/weekly cap.
                  Render a bar for EACH active limit so a weekly overspend isn't
                  hidden behind an under-budget daily bar. */}
              {(() => {
                const dailyLimit = parseFloat(b.daily_spend_limit ?? '0');
                const weeklyLimit = parseFloat(b.weekly_spend_limit ?? '0');
                if (dailyLimit <= 0 && weeklyLimit <= 0) {
                  return (
                    <button
                      type="button"
                      onClick={() => openBudget(b)}
                      className="flex min-h-[44px] items-center gap-1.5 self-start rounded-sm text-left text-xs font-medium text-subtle transition hover:text-purple focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30 print:hidden"
                    >
                      <Wallet size={16} aria-hidden="true" /> Establecer presupuesto
                    </button>
                  );
                }
                const bars = [
                  { on: dailyLimit > 0, label: 'hoy', limit: dailyLimit, spent: parseFloat(b.today_spend ?? '0') },
                  { on: weeklyLimit > 0, label: 'esta semana', limit: weeklyLimit, spent: parseFloat(b.week_spend ?? '0') },
                ].filter((x) => x.on);
                return (
                  <div className="mt-3 space-y-2.5">
                    {bars.map(({ label, limit, spent }) => {
                      const pct = limit > 0 ? Math.min((spent / limit) * 100, 100) : 0;
                      const over = limit > 0 && spent > limit;
                      return (
                        <div key={label}>
                          <div className="mb-1 flex items-baseline justify-between text-xs">
                            <span className="font-medium text-subtle">Presupuesto {label}</span>
                            <span className={over ? 'font-semibold text-coral' : 'text-muted'}>
                              {formatMXN(spent)} / {formatMXN(limit)}
                            </span>
                          </div>
                          <div
                            className="h-2 w-full overflow-hidden rounded-full bg-cream"
                            role="progressbar"
                            aria-label={`Presupuesto ${label}`}
                            aria-valuenow={Math.round(pct)}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <div
                              className={`h-full rounded-full ${over ? 'bg-coral' : 'bg-green-500'}`}
                              style={{ width: `${Math.max(pct, 3)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => openBudget(b)}
                      className="inline-flex min-h-[44px] items-center self-start rounded-sm text-left text-xs font-medium text-subtle transition hover:text-purple focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/30 print:hidden"
                    >
                      Cambiar presupuesto
                    </button>
                  </div>
                );
              })()}
            </Card>
          );
        })}
        {/* Spend-by-category breakdown (#14), for the picked child; a full
            row when the wallets fill theirs. */}
        <div className={balances.length > 1 && balances.length % 2 === 0 ? 'md:col-span-2' : ''}>
          <CafeteriaCategoriesCard student={childId ?? 'all'} childName={balances.length > 1 ? shownFirst : undefined} />
        </div>
      </div>
      )}

      {/* No wallet at all: the API opens one for every linked child, so this
          account has no child yet. Same words as Inicio (QA 2026-11-24). */}
      {!balancesLoading && balances && balances.length === 0 && (
        <Card>
          <EmptyState
            icon={Coffee}
            title={mine ? 'Sin servicio de cafetería' : 'Cuenta sin alumno vinculado'}
            description={mine
              ? 'El colegio aún no vincula su cuenta con la cafetería.'
              : 'El colegio aún no vincula a un alumno con este correo.'}
            action={
              <Link to="/contacto" className="btn-secondary text-sm">
                Contactar al colegio
              </Link>
            }
          />
        </Card>
      )}

      {/* Top-up modal — 3-step wizard (BACKLOG P1-D1) */}
      <Modal
        open={showTopup}
        // While «Ir a pagar» runs the Banorte window is about to open: closing
        // now would leave a payment started behind a closed dialog.
        onClose={() => { if (topupMutation.isPending) return; resetTopup(); }}
        title="Recargar cafetería"
        maxWidth={520}
      >
        <ol className="mb-2 flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide" aria-label="Pasos">
          {([multiMode ? 'Alumnos y montos' : `${holderLabel} y monto`, 'Método de pago', 'Titular de la tarjeta', 'Revisar']).map((label, i) => {
            const n = (i + 1) as Step;
            const state = n < topupStep ? 'done' : n === topupStep ? 'current' : 'todo';
            return (
              <li key={label} className="flex items-center gap-2" aria-current={state === 'current' ? 'step' : undefined}>
                <span className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] ${state === 'todo' ? 'bg-cream-2 text-subtle' : 'bg-purple text-white'}`}>{n}</span>
                <span className={`hidden sm:inline ${state === 'current' ? 'text-ink' : 'text-subtle'}`}>{label}</span>
                {n < 4 && <span className="h-px w-4 bg-line" aria-hidden="true" />}
              </li>
            );
          })}
        </ol>

        {/* «Intentar de nuevo»: what happened last time, and the advice for this one. */}
        {topupStep === 1 && retryWhy && retryNote(retryWhy) && (
          <p role="note" className="rounded-md border border-amber/40 bg-amber/[0.07] px-3 py-2.5 text-xs leading-relaxed text-ink">
            {retryNote(retryWhy)}
          </p>
        )}

        {topupStep === 1 && multiMode && (
          <fieldset className="space-y-3">
            <legend className="label">Alumnos y montos</legend>
            <p className="text-xs text-subtle">
              Un solo pago con tarjeta para varios hijos: escriba el monto de cada uno y deje vacío el de quien no recarga.
            </p>
            {/* Both limits up front, not found through an error (D14). */}
            <p className="rounded-md bg-cream-2 px-3 py-2 text-xs leading-relaxed text-ink">
              De {formatMXN(topupMin)} a {formatMXN(topupMax)} por alumno, y hasta{' '}
              <strong>{formatMXN(groupMax)} en total</strong> por pago.
            </p>
            <ul className="divide-y divide-line rounded-md border border-line">
              {multiRows.map((r) => (
                <li key={r.b.student.id} className="flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <label htmlFor={`multi-amount-${r.b.student.id}`} className="min-w-0 text-sm">
                    <span className="block font-semibold text-ink">{r.b.student.user.full_name}</span>
                    <span className="block text-xs text-subtle">Saldo {formatMXN(r.b.balance)}</span>
                  </label>
                  <div className="sm:w-36">
                    <input
                      id={`multi-amount-${r.b.student.id}`}
                      type="number"
                      inputMode="decimal"
                      min={topupMin}
                      max={topupMax}
                      className="input-field min-h-[44px] text-base"
                      placeholder="Sin recarga"
                      value={r.raw}
                      aria-invalid={r.issue ? true : undefined}
                      aria-describedby={r.issue ? `multi-amount-${r.b.student.id}-error` : undefined}
                      onChange={(e) => setMultiAmounts((prev) => ({ ...prev, [r.b.student.id]: e.target.value }))}
                    />
                    {r.issue && <p id={`multi-amount-${r.b.student.id}-error`} className="mt-1 text-xs text-coral">{r.issue}</p>}
                  </div>
                </li>
              ))}
            </ul>
            <p className="flex items-center justify-between rounded-md bg-cream-2 px-3 py-2.5 text-sm" aria-live="polite">
              <span className="text-muted">Total ({multiPicked.length} {multiPicked.length === 1 ? 'alumno' : 'alumnos'})</span>
              <strong className="text-ink">{formatMXN(multiTotal)} MXN</strong>
            </p>
            {multiOverMax && (
              <p className="text-xs text-coral" role="alert">
                {`El total de un solo pago no puede pasar de ${formatMXN(groupMax)}. Haga dos pagos.`}
              </p>
            )}
            <button type="button" className="min-h-[44px] text-sm font-semibold text-purple underline-offset-2 hover:underline"
              onClick={() => { setMultiMode(false); setMultiAmounts({}); }}>
              Recargar a un solo alumno
            </button>
          </fieldset>
        )}

        {topupStep === 1 && !multiMode && (
          <>
            <div>
              <label className="label" htmlFor="topup-student">{holderLabel}</label>
              <select
                id="topup-student"
                className="input-field min-h-[44px] text-base"
                value={selectedStudent ?? ''}
                onChange={(e) => setSelectedStudent(Number(e.target.value) || null)}
              >
                {(balances ?? []).filter(canTopUp).map((b) => {
                  // An <option> holds text only: the projection in words, no arrow.
                  const ahead = projectBalance(b.balance, b.pending_topups);
                  return (
                    <option key={b.student.id} value={b.student.id}>
                      {b.student.user.full_name} · saldo {formatMXN(b.balance)}
                      {ahead ? `, ${formatCents(ahead.total)} con ${ahead.count === 1 ? 'la recarga pagada' : 'las recargas pagadas'}` : ''}
                    </option>
                  );
                })}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="topup-amount">Monto (MXN)</label>
              <input
                id="topup-amount"
                type="number"
                inputMode="decimal"
                min={topupMin}
                max={topupMax}
                className="input-field min-h-[44px] text-base"
                placeholder="Ej. 200"
                value={topupAmount}
                onChange={(e) => setTopupAmount(e.target.value)}
              />
              <p className="mt-1 text-xs text-subtle">De {formatMXN(topupMin)} a {formatMXN(topupMax)} por recarga</p>
              {topupAmount !== '' && Number.isFinite(topupAmountNum) && topupAmountNum > topupMax && (
                <p className="mt-1 text-xs text-coral">El monto máximo por recarga es {formatMXN(topupMax)}.</p>
              )}
              {topupAmount !== '' && Number.isFinite(topupAmountNum) && topupAmountNum > 0 && topupAmountNum < topupMin && (
                <p className="mt-1 text-xs text-coral">El monto mínimo por recarga es {formatMXN(topupMin)}.</p>
              )}
              <div className="mt-2.5 flex flex-wrap gap-2">
                {TOPUP_PRESETS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setTopupAmount(String(amt))}
                    className={`min-h-[44px] rounded-sm border px-4 text-sm font-semibold transition ${
                      topupAmount === String(amt)
                        ? 'border-purple bg-purple text-white'
                        : 'border-line bg-white text-muted hover:border-purple/40 hover:text-purple'
                    }`}
                  >
                    {formatMXN(amt)}
                  </button>
                ))}
              </div>
            </div>
            {siblingSameAmount && (
              <p role="note" className="rounded-md border border-amber/40 bg-amber/[0.07] px-3 py-2.5 text-xs leading-relaxed text-ink">
                Para que el banco no retenga el segundo pago, recargue a varios hijos en un solo pago.
              </p>
            )}
            {canMulti && (
              <button type="button" className="min-h-[44px] text-left text-sm font-semibold text-purple underline-offset-2 hover:underline"
                onClick={() => {
                  setMultiAmounts(selectedStudent != null && topupAmount ? { [selectedStudent]: topupAmount } : {});
                  setMultiMode(true);
                }}>
                Recargar a varios hijos en un solo pago
              </button>
            )}
          </>
        )}

        {topupStep === 2 && (
          <>
            {/* Card is the only method for families (owner, 2026-10-20): cash
                recargas are made directly at the cafetería POS. */}
            <p className="label">Método de pago</p>
            <div
              className={`flex min-h-[56px] items-start gap-3 rounded-md border p-3 ${
                onlineAvailable ? 'border-purple bg-purple/[0.04]' : 'border-line bg-cream/60 opacity-70'}`}
            >
              <CreditCard className="mt-0.5 h-5 w-5 shrink-0 text-purple" aria-hidden="true" />
              <span>
                <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
                  Pago en línea con tarjeta (Visa y Mastercard)
                  {!onlineAvailable && (
                    <span className="rounded-full bg-amber/10 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-amber">
                      Próximamente
                    </span>
                  )}
                </span>
                {/* When the money arrives is said once (D15): here, or in the
                    school's note below when the payment waits for the load. */}
                {(!onlineAvailable || !applyWaits) && (
                  <span className="block text-xs text-muted">
                    {!onlineAvailable
                      ? 'Muy pronto podrá pagar con tarjeta desde el portal. Mientras tanto, recargue en efectivo en la caja de cafetería.'
                      : loadsInstantly(policy, payAmount)
                        ? 'El saldo se aplica en unos segundos.'
                        : 'El saldo se aplica en minutos.'}
                  </span>
                )}
                {onlineAvailable && (
                  <AmexNotAccepted className="mt-1.5" />
                )}
              </span>
            </div>
            {onlineAvailable && availability?.test_mode && (
              <p className="rounded-md border border-amber/40 bg-amber/10 px-3 py-2 text-xs text-ink">
                <strong>Modo de prueba Banorte:</strong> no se realiza ningún cargo real.
              </p>
            )}
            {onlineAvailable && availability?.certification && (
              <p className="rounded-md border border-coral/40 bg-coral-50 px-3 py-2 text-xs text-ink">
                <strong>Certificación Banorte: cargo real a la tarjeta.</strong> Solo cuentas de prueba
                ven esta opción; el pago puede devolverse desde MultiCobros.
              </p>
            )}
            {onlineAvailable && applyWaits && (
              <p role="note" className="rounded-md border border-amber/40 bg-amber/[0.07] px-3 py-2.5 text-xs leading-relaxed text-ink">
                {applyNotice(policy, payMulti)}
              </p>
            )}
            {onlineAvailable && <BanortePaymentNotice />}
          </>
        )}

        {topupStep === 3 && (
          <CardholderStep
            value={cardholder}
            onChange={setCardholderDraft}
            remember={rememberCardholder}
            onRemember={setRememberCardholder}
            states={billingProfile?.states}
            touched={cardholderTouched}
          />
        )}

        {topupStep === 4 && (
          <dl className="divide-y divide-line rounded-md border border-line text-sm">
            {payMulti ? (
              <>
                {multiPicked.map((r) => (
                  <div key={r.b.student.id} className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">{r.b.student.user.full_name}</dt><dd className="font-medium text-ink">{formatMXN(r.num)}</dd></div>
                ))}
                <div className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">Total (un solo pago)</dt><dd className="font-bold text-ink">{formatMXN(payAmount)} MXN</dd></div>
              </>
            ) : (
              <>
                <div className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">{holderLabel}</dt><dd className="font-medium text-ink">{(balances ?? []).find((b) => b.student.id === payStudent)?.student.user.full_name ?? ''}</dd></div>
                <div className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">Monto</dt><dd className="font-bold text-ink">{formatMXN(payAmount)} MXN</dd></div>
              </>
            )}
            <div className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">Método</dt><dd className="font-medium text-ink">Tarjeta Visa o Mastercard</dd></div>
            <div className="flex justify-between gap-3 px-4 py-3"><dt className="text-muted">Titular</dt><dd className="text-right font-medium text-ink">{`${cardholder.first_name} ${cardholder.last_name}`.trim()} · CP {cardholder.postal_code}</dd></div>
            {scheduled && !loadsInstantly(policy, payAmount) && (
              <div className="flex justify-between gap-3 px-4 py-3"><dt className="whitespace-nowrap text-muted">Se aplica</dt><dd className="text-right font-medium text-ink">{applyPhrase(policy?.next_apply_at)}</dd></div>
            )}
            <div className="px-4 py-3 text-xs text-muted">
              {scheduled
                ? `Al continuar se abrirá la ventana segura de Banorte. No se acepta American Express. ${applyNotice(policy, payMulti)}`
                : 'Al continuar se abrirá la ventana segura de Banorte. No se acepta American Express. Cuando el banco confirme, verá el saldo en el portal.'}
            </div>
          </dl>
        )}
        {/* Two tabs (or a window left open): the server keeps only the newest
            attempt of a child, so the family must not complete both. */}
        {topupStep === 4 && openForSame && inProgress == null && (
          <p role="note" className="rounded-md border border-amber/40 bg-amber/[0.07] px-3 py-2.5 text-xs leading-relaxed text-ink">
            {`Ya abrió la ventana de pago para ${openForSame.children.length > 1 ? 'estos alumnos' : 'este alumno'} (folio ${openForSame.paymentId}), quizá en otra pestaña. `}
            Si continúa aquí, aquel intento se reemplaza por este: no complete los dos.
          </p>
        )}
        {inProgress != null && (
          <div role="alert" className="rounded-md border border-amber/40 bg-amber/[0.07] px-3 py-2.5 text-sm leading-relaxed text-ink">
            <p>Ya hay un pago en curso para esta recarga (folio {inProgress}).</p>
            <p className="mt-1 text-xs text-muted">
              Si no llegó a pagarlo en la ventana de Banorte, presione «Ir a pagar» para empezar de nuevo.
            </p>
            <Link to={`${RETURN_PATH}?payment_id=${inProgress}`}
              className="mt-1 inline-flex min-h-[44px] items-center font-semibold text-purple underline-offset-2 hover:underline">
              Ver el estado del pago
            </Link>
          </div>
        )}

        <div className="sticky bottom-0 -mx-1 flex flex-col gap-2 bg-white pt-2 sm:flex-row">
          {topupStep > 1 ? (
            <Button variant="secondary" onClick={() => {
              // A changed form is a new submission: a new Idempotency-Key.
              submitKey.current = null;
              setInProgress(null);
              setTopupStep((s) => (s - 1) as Step);
            }} disabled={topupMutation.isPending} className="min-h-[44px] flex-1">Atrás</Button>
          ) : (
            <Button variant="secondary" onClick={resetTopup} className="min-h-[44px] flex-1">Cancelar</Button>
          )}
          {topupStep < 4 ? (
            <Button
              variant="primary"
              onClick={() => {
                if (topupStep === 3 && !cardholderReady) { setCardholderTouched(true); return; }
                setTopupStep((s) => (s + 1) as Step);
              }}
              disabled={(topupStep === 1 && !stepOneReady) || (topupStep === 2 && !onlineAvailable)}
              className="min-h-[44px] flex-1"
            >
              Continuar
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={topupMutation.isPending}
              onClick={goPay}
              disabled={!stepOneReady || !payStudent || !onlineAvailable || !cardholderReady}
              className="min-h-[44px] flex-1"
            >
              Ir a pagar
            </Button>
          )}
        </div>
      </Modal>

      {/* Low-balance alert threshold modal (#12) */}
      <Modal open={!!thresholdStudent} onClose={() => setThresholdStudent(null)} title="Alerta de saldo bajo">
        {thresholdStudent && (
          <div className="space-y-4">
            <p className="text-sm text-muted">
              Le avisaremos cuando el saldo de{' '}
              <span className="font-semibold text-ink">{thresholdStudent.student.user.full_name}</span>{' '}
              baje de este monto.
            </p>
            <div>
              <label className="label" htmlFor="threshold-amount">Monto de alerta (MXN)</label>
              <input
                id="threshold-amount"
                type="number"
                inputMode="decimal"
                min="0"
                step="10"
                className="input-field min-h-[44px] text-base"
                max={topupMax}
                placeholder="Ej. 20"
                value={thresholdValue}
                onChange={(e) => setThresholdValue(e.target.value)}
                aria-invalid={thresholdIssue ? true : undefined}
                aria-describedby={thresholdIssue ? 'threshold-amount-error' : undefined}
              />
              {thresholdIssue && <p id="threshold-amount-error" className="mt-1 text-xs text-coral">{thresholdIssue}</p>}
              <p className="mt-1 text-xs text-subtle">Predeterminado: $20 · Máximo ${topupMax.toLocaleString('es-MX')}</p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" onClick={() => setThresholdStudent(null)} className="min-h-[44px] flex-1 focus-visible:ring-2 focus-visible:ring-purple/40">Cancelar</Button>
              <Button
                variant="primary"
                loading={thresholdMutation.isPending}
                onClick={() => thresholdMutation.mutate()}
                disabled={thresholdValue === '' || !!thresholdIssue}
                className="min-h-[44px] flex-1 focus-visible:ring-2 focus-visible:ring-purple/40"
              >
                Guardar
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Spending budget modal (#13) */}
      <Modal open={!!budgetStudent} onClose={() => setBudgetStudent(null)} title="Presupuesto de cafetería">
        {budgetStudent && (
          <div className="space-y-4">
            <p className="text-sm text-muted">
              Establezca cuánto puede gastar{' '}
              <span className="font-semibold text-ink">{budgetStudent.student.user.full_name}</span>{' '}
              en cafetería. Le avisaremos cuando una compra supere el límite. Deje un
              campo vacío o en 0 para desactivarlo.
            </p>
            <div>
              <label className="label" htmlFor="budget-daily">Límite diario (MXN)</label>
              <input
                id="budget-daily"
                type="number"
                inputMode="decimal"
                min="0"
                step="10"
                className="input-field min-h-[44px] text-base"
                placeholder="Sin límite"
                value={budgetDaily}
                onChange={(e) => setBudgetDaily(e.target.value)}
              />
            </div>
            <div>
              <label className="label" htmlFor="budget-weekly">Límite semanal (MXN)</label>
              <input
                id="budget-weekly"
                type="number"
                inputMode="decimal"
                min="0"
                step="50"
                className="input-field min-h-[44px] text-base"
                placeholder="Sin límite"
                value={budgetWeekly}
                onChange={(e) => setBudgetWeekly(e.target.value)}
                aria-invalid={budgetIssue ? true : undefined}
                aria-describedby={budgetIssue ? 'budget-error' : undefined}
              />
              {budgetIssue && <p id="budget-error" className="mt-1 text-xs text-coral">{budgetIssue}</p>}
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" onClick={() => setBudgetStudent(null)} className="min-h-[44px] flex-1 focus-visible:ring-2 focus-visible:ring-purple/40">Cancelar</Button>
              <Button
                variant="primary"
                loading={budgetMutation.isPending}
                onClick={() => budgetMutation.mutate()}
                disabled={
                  (budgetDaily !== '' && parseFloat(budgetDaily) < 0)
                  || (budgetWeekly !== '' && parseFloat(budgetWeekly) < 0)
                  || !!budgetIssue
                }
                className="min-h-[44px] flex-1 focus-visible:ring-2 focus-visible:ring-purple/40"
              >
                Guardar
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Transactions — only when the family actually has cafeteria accounts */}
      {!balancesLoading && balances && balances.length > 0 && (
      <Card title={historyTitle}>
        {/* One filter in sight; dates and order folded; files in «Descargar»
            (D4). The child is the header's switcher: no second picker here (D2).
            Screen only: the printout is the list itself. */}
        <HistoryToolbar
          className="mb-4"
          primary={(
            <>
              <select
                className="input-field min-h-[44px] w-auto text-base sm:text-sm"
                value={filterType}
                onChange={(e) => set({ tipo: e.target.value || null, page: null })}
                aria-label="Filtrar por tipo"
              >
                <option value="">Todos los movimientos</option>
                <option value="purchase">Compras</option>
                <option value="topup">Recargas</option>
                <option value="refund">Devoluciones</option>
              </select>
              {filtersActive && (
                <Button variant="ghost" size="sm" onClick={clearFilters} className="min-h-[44px] text-muted">
                  <X size={16} aria-hidden="true" /> Limpiar filtros
                </Button>
              )}
            </>
          )}
          moreActive={!!filterFrom || !!filterTo || !!sort.key}
          more={(
            <>
              {/* Presets first: "este mes" is what a parent actually wants to see. */}
              <DateRangeFilter
                idPrefix="mov"
                value={{ from: filterFrom, to: filterTo }}
                onChange={(r) => set({ desde: r.from || null, hasta: r.to || null, page: null })}
              />
              <SortChips
                options={TX_SORT_OPTIONS}
                sort={sort}
                onSort={(next) => set({ orden: serializeSort(next), page: null })}
              />
            </>
          )}
          download={(
            <PortalExportButtons
              what="movimientos"
              filenamePrefix="movimientos_cafeteria"
              fetch={exportMovements}
              extra={statementStudent ? [{
                label: 'Estado de cuenta del mes (PDF)',
                hint: 'Saldo y movimientos de este mes',
                run: downloadStatement,
              }] : []}
            />
          )}
        />

        {txError ? (
          <ErrorState onRetry={() => refetchTx()} />
        ) : txLoading ? (
          <ListSkeleton />
        ) : !transactions?.length ? (
          filtersActive ? (
            <EmptyState
              icon={Search}
              title="Sin resultados"
              description="Ningún movimiento coincide con los filtros. Ajústelos o límpielos."
              action={<Button variant="secondary" size="sm" onClick={clearFilters}>Limpiar filtros</Button>}
            />
          ) : (
            <EmptyState
              icon={Coffee}
              title="Sin movimientos"
              description="Los movimientos de cafetería aparecerán aquí."
              action={shownTopUp ? (
                <Button variant="primary" onClick={() => openTopup(shownTopUp.student.id)} className={TOPUP_CTA_CLASS}>
                  <Plus size={16} aria-hidden="true" /> Recargar
                </Button>
              ) : undefined}
            />
          )
        ) : (
          <>
            <p className="mb-3 text-xs text-subtle">
              {txCount} movimiento{txCount === 1 ? '' : 's'}
              {filtersActive ? ' · filtros aplicados' : ''}
            </p>
            <div className="divide-y divide-cream">
            {transactions.map((tx) => {
              const direction = movementDirection(tx);
              return (
              <div key={tx.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 print:break-inside-avoid sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <MovementIcon direction={direction} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">{movementLabel(tx.transaction_type)}</p>
                    <p className="text-xs text-subtle">
                      {format(new Date(tx.date), 'd MMM yyyy · HH:mm', { locale: es })}
                    </p>
                    {tx.items?.length > 0 ? (
                      <ul className="mt-1 space-y-0.5 text-xs text-muted">
                        {tx.items.map((it, i) => (
                          <li key={i}>{it.quantity}× {it.name}</li>
                        ))}
                      </ul>
                    ) : tx.description ? (
                      <p className="mt-1 text-xs text-muted">{tx.description}</p>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-shrink-0 items-baseline justify-between gap-2 pl-11 sm:block sm:pl-0 sm:text-right">
                  <MovementAmount amount={tx.amount} direction={direction} />
                  {tx.applied === false && (
                    // History only: a purchase older than the opening balance, or a
                    // POS refund the balance already holds (opening balance, a
                    // console refund, or a recarga the POS sync detected first).
                    <p className="text-xs text-subtle sm:mt-0.5">
                      {tx.transaction_type === 'refund' ? 'Ya incluida en el saldo' : 'Incluida en el saldo inicial'}
                    </p>
                  )}
                  {tx.balance_after != null && (
                    <p className="text-xs text-subtle sm:mt-0.5">Saldo {formatMXN(tx.balance_after)}</p>
                  )}
                </div>
              </div>
              );
            })}
            </div>
            <div className="print:hidden">
              <Pagination page={page} pageSize={TX_PAGE_SIZE} count={txCount}
                          onChange={setPage} itemLabel="movimientos" />
            </div>
          </>
        )}
      </Card>
      )}
    </div>
  );
}
