import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { makeCase } from '@/test/caseFixtures';
import type { CaseFicha } from '@/hooks/queries/cases';
import { CaseHeaderFacts } from './CaseHeaderFacts';

const ficha = (over: Partial<CaseFicha> = {}): CaseFicha => ({
  id: 4, status: 'submitted', status_label: 'Enviada', ficha_version: 2, submitted_at: null,
  invite_expires_at: null, invite_used_at: null, completeness: null,
  documents: { state: 'unknown', ok: true, detail: '', missing: [], counts: null }, student: null,
  ...over,
});

describe('CaseHeaderFacts (owner points C2 / C7)', () => {
  it('shows the ficha\'s celular as a call link, else the one in Informes', () => {
    const { unmount } = render(<CaseHeaderFacts detail={makeCase('documentacion', { ficha: ficha({ contact_phone: '5544332211' }) })} />);
    expect(screen.getByTestId('case-celular')).toHaveTextContent('Celular 55 4433 2211');
    expect(screen.getByTestId('case-celular')).toHaveAttribute('href', 'tel:+525544332211');
    unmount();
    render(<CaseHeaderFacts detail={makeCase('informes')} />);
    expect(screen.getByTestId('case-celular')).toHaveTextContent('Celular 55 1234 5678');
    expect(screen.queryByTestId('case-curp-warning')).not.toBeInTheDocument();
  });

  it('«CURP con advertencia» names whose CURP and why', () => {
    const warnings = {
      alumno: { child_curp: ['Revise la CURP: el último dígito no corresponde a los demás.'] },
      madre: { curp: ['Revise la CURP: tiene 17 caracteres y una CURP tiene 18.'] },
    };
    render(<CaseHeaderFacts detail={makeCase('documentacion', { ficha: ficha({ curp_warnings: warnings }) })} />);
    const badge = screen.getByTestId('case-curp-warning');
    expect(badge).toHaveTextContent('CURP con advertencia');
    expect(badge).toHaveAttribute('title', expect.stringContaining('Revise la CURP del alumno y de la madre en la ficha'));
    expect(badge).toHaveAttribute('title', expect.stringContaining('el último dígito no corresponde a los demás.'));
  });
});
