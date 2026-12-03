import { ArrowDown, ArrowUp, SlidersHorizontal } from 'lucide-react';
import { signedMXN, type MovementDirection } from './movementRules';

/** Up arrow on green for money in, down arrow in ink for money out (see `movementRules`). */
export function MovementIcon({ direction }: { direction: MovementDirection }) {
  const Icon = direction === 'credit' ? ArrowUp : direction === 'debit' ? ArrowDown : SlidersHorizontal;
  const tone = direction === 'credit' ? 'bg-success-bg text-green-700' : direction === 'debit' ? 'bg-cream text-ink' : 'bg-cream text-subtle';
  return (
    <span className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full ${tone}`} aria-hidden="true">
      <Icon size={16} strokeWidth={2.25} />
    </span>
  );
}

/** «+$200.00» in green or «−$60.00» in ink. */
export function MovementAmount({ amount, direction, className = '' }: {
  amount: string | number; direction: MovementDirection; className?: string;
}) {
  return (
    <span className={`text-sm font-semibold tabular-nums ${direction === 'credit' ? 'text-green-700' : 'text-ink'} ${className}`}>
      {signedMXN(amount, direction)}
    </span>
  );
}
