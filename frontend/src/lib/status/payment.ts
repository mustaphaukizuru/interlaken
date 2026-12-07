import type { BadgeVariant } from './importRow';

/**
 * Payment status vocabulary (Data Ops C6): one label/variant map for the admin
 * Pagos console and the family Pagos page. Keys MUST match the backend
 * `Payment.Status` values (`backend/apps/payments/models.py`).
 */
export const PAYMENT_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  success: { label: 'Completado', variant: 'success' },
  pending: { label: 'Pendiente', variant: 'warning' },
  processing: { label: 'Procesando', variant: 'info' },
  failed: { label: 'Fallido', variant: 'error' },
  refunded: { label: 'Reembolsado', variant: 'neutral' },
};

export const PAYMENT_STATUS_OPTIONS = Object.entries(PAYMENT_STATUS_META).map(([value, m]) => ({ value, label: m.label }));

/**
 * Why a failed payment failed (backend `FAILURE_LABELS`, `failure_reason` on
 * the API): never a bare "Fallido". `family` is the label and help line the
 * family portal shows, phrased for the parent (who never sees MultiCobros).
 */
export const PAYMENT_FAILURE: Record<string, { label: string; variant: BadgeVariant; family: string; help: string }> = {
  cancelled: {
    label: 'Cancelado por el usuario', variant: 'neutral', family: 'Cancelado',
    help: 'Se canceló el pago en la ventana de Banorte antes de completarlo; no se hizo ningún cargo.',
  },
  expired: {
    label: 'Expirado', variant: 'warning', family: 'Expirado',
    help: 'La ventana de pago se cerró sin respuesta de Banorte. Si ve el cargo en su estado de cuenta, avise al colegio: lo revisamos con el banco.',
  },
  superseded: {
    label: 'Reemplazado por otro intento', variant: 'neutral', family: 'Reemplazado por otro intento',
    help: 'Se abrió un nuevo intento de pago y este quedó sin usar. Si ve dos cargos, avise al colegio.',
  },
  declined: {
    label: 'Rechazado por el banco', variant: 'error', family: 'Rechazado por el banco',
    help: 'El banco rechazó el cargo. Puede intentar con otra tarjeta desde Cafetería.',
  },
  card_not_accepted: {
    label: 'Tarjeta no aceptada (American Express)', variant: 'error', family: 'Tarjeta no aceptada',
    help: 'El colegio solo acepta tarjetas Visa y Mastercard; American Express no se acepta. Intente con otra tarjeta desde Cafetería; no se hizo ningún cargo.',
  },
  bank_timeout: {
    label: 'Sin respuesta del banco', variant: 'warning', family: 'Sin respuesta del banco',
    help: 'El banco emisor no respondió a tiempo. Si ve el cargo en su estado de cuenta, avise al colegio: lo revisamos con Banorte.',
  },
  config_error: {
    label: 'Error de configuración', variant: 'error', family: 'Error de configuración',
    help: 'El pago en línea tuvo un problema técnico del colegio; no se hizo ningún cargo. Intente más tarde o recargue en efectivo en la caja de cafetería.',
  },
  // Closed by staff («No aparece en MultiCobros») or by an uploaded MultiCobros
  // report that covers the attempt plus 2 bank days without it (owner points D4).
  not_found: {
    label: 'No cobrado (no aparece en MultiCobros)', variant: 'neutral', family: 'No completado',
    help: 'El colegio revisó la operación con el banco y no encontró ningún cargo. Puede intentar de nuevo desde Cafetería.',
  },
  // Banorte's window stopped at 3-D Secure, before the charge (status3D other than 200).
  auth_3ds: {
    label: 'Autenticación 3-D Secure no completada', variant: 'error', family: 'Autenticación 3-D Secure no completada',
    help: 'No se completó la verificación de su banco (3-D Secure); no se hizo ningún cargo. Puede intentarlo de nuevo o usar otra tarjeta.',
  },
  card_invalid: {
    label: 'Tarjeta no válida o vencida', variant: 'error', family: 'Tarjeta no válida',
    help: 'Los datos de la tarjeta no son válidos o la tarjeta no permite compras en línea; no se hizo ningún cargo. Intente con otra tarjeta.',
  },
  billing_incomplete: {
    label: 'Faltan datos del titular de la tarjeta', variant: 'warning', family: 'Faltan datos del titular de la tarjeta',
    help: 'Los datos del titular de la tarjeta están incompletos; no se hizo ningún cargo. Revise el paso «Titular de la tarjeta» e intente de nuevo.',
  },
  // Banorte answered «Por el momento no se pudo realizar la operación. Intente
  // más tarde» (2026-12-07): temporary, on the bank's side, not a set-up error.
  bank_unavailable: {
    label: 'Banorte no pudo procesar el pago en ese momento', variant: 'warning', family: 'Banorte no pudo procesar el pago en ese momento',
    help: 'Banorte no pudo procesar el pago en ese momento; no se hizo ningún cargo. Intente de nuevo en unos minutos. Si la ventana de pago estuvo abierta mucho tiempo, ábrala de nuevo y termine el pago sin pausas.',
  },
};

/**
 * `failure.family` inside a sentence: only the first letter lowered («3-D
 * Secure» stays), and never a name («Banorte no pudo…»).
 */
export const familyReasonInline = (family: string) =>
  /^(Banorte|American Express|Visa|Mastercard)\b/.test(family) ? family : family.charAt(0).toLowerCase() + family.slice(1);

/**
 * What the family can do on the next attempt, by the server's `retry_hint`
 * (payments/models.py `RETRY_HINTS`). An unknown or missing hint is ignored.
 */
export const RETRY_HINT_COPY: Record<string, string> = {
  try_again: 'Puede intentarlo de nuevo con la misma tarjeta.',
  another_card: 'Le sugerimos intentar con otra tarjeta Visa o Mastercard.',
  visa_or_mastercard: 'Use una tarjeta Visa o Mastercard: American Express no se acepta.',
  check_billing: 'Revise los datos del titular de la tarjeta (nombre, domicilio y código postal) e intente de nuevo.',
  // The card may have been charged: never a one-tap retry for this one.
  check_statement:
    'Es posible que el cargo sí se haya hecho: no pague de nuevo todavía. Revise su estado de cuenta o espere a que el colegio lo confirme con el banco.',
  try_later: 'Le sugerimos intentarlo de nuevo en unos minutos.',
  one_payment_for_siblings:
    'Si recarga a varios hijos, hágalo en un solo pago: el banco puede retener un segundo pago parecido hecho minutos después.',
};

// Without a hint from the server (an older payment), the reason decides:
// the same table as the backend's RETRY_HINTS.
export const REASON_RETRY_HINT: Record<string, string> = {
  cancelled: 'try_again',
  not_found: 'try_again',
  bank_unavailable: 'try_again',
  declined: 'another_card',
  auth_3ds: 'another_card',
  card_invalid: 'another_card',
  card_not_accepted: 'visa_or_mastercard',
  billing_incomplete: 'check_billing',
  expired: 'check_statement',
  superseded: 'check_statement',
  bank_timeout: 'check_statement',
  config_error: 'try_later',
};

/** The hint that applies: the server's when it is one we know, else the reason's. */
export function retryHintFor(reason?: string | null, hint?: string | null): string {
  if (hint && RETRY_HINT_COPY[hint]) return hint;
  return (reason && REASON_RETRY_HINT[reason]) || '';
}

/** The advice for the next attempt: the server's hint first, else the reason's. */
export function retryAdvice(reason?: string | null, hint?: string | null): string | null {
  return RETRY_HINT_COPY[retryHintFor(reason, hint)] ?? null;
}

/**
 * «Intentar de nuevo» in one tap, or not: when Banorte never answered the
 * card may have been charged (`check_statement`), so the family is told to
 * check before paying again instead.
 */
export const quickRetryAllowed = (reason?: string | null, hint?: string | null) =>
  retryHintFor(reason, hint) !== 'check_statement';

/** Status label of a payment row: the failure cause when it failed. */
export function paymentStatusMeta(p: { status: string; failure_reason?: string }, audience: 'staff' | 'family' = 'staff') {
  const failure = p.status === 'failed' && p.failure_reason ? PAYMENT_FAILURE[p.failure_reason] : undefined;
  if (failure) return { label: audience === 'family' ? failure.family : failure.label, variant: failure.variant };
  return PAYMENT_STATUS_META[p.status] ?? { label: p.status, variant: 'neutral' as BadgeVariant };
}

/** Gateway labels: Banorte is the only gateway; Global Payments survives on legacy rows. */
export const GATEWAY_LABELS: Record<string, string> = {
  banorte: 'Banorte',
  global_payments: 'Global Payments (retirado)',
};

export const gatewayLabel = (gateway?: string | null) => (gateway ? GATEWAY_LABELS[gateway] ?? gateway : '');
