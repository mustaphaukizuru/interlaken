/** GET /payments/admin/attempts/: how card payment attempts ended (backend apps/payments/attempts.py). */
export interface AttemptGroup {
  key: string;
  label: string;
  count: number;
}

export interface PaymentAttemptsReport {
  days: number;
  since: string;
  until: string;
  attempts: number;
  approved: number;
  refused: number;
  /** The family closed the window, left it open, or opened another attempt. */
  walked_away: number;
  families: number;
  families_paid: number;
  /** Largest first. */
  outcomes: AttemptGroup[];
  /** In order: first try, second, third or later, never. */
  tries: AttemptGroup[];
  weekly: { week: string; attempts: number; approved: number }[];
  median_minutes: { approved: number | null; cancelled: number | null; expired: number | null };
  /** Attempts of known outages, kept out of every number above. */
  left_out: { count: number; periods: string[] };
}
