import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StageBar, stepStates } from './StageBar';
import { StageCard } from './StageCard';
import { SentRow, notOpenReason } from './caseBits';
import { describeChanges } from './CaseHistory';
import { StageChip } from '../StageChip';
import { STAGE_META, fromLocalInput, money, phoneDigits, toLocalInput, waitingText } from '@/lib/caseStages';

describe('stepStates', () => {
  it('marks the steps before the stage done and the stage current', () => {
    expect(stepStates('examen')).toEqual({
      informes: 'done', visita: 'done', becas: 'done', documentacion: 'done', examen: 'current', inscripcion: 'pending',
    });
    expect(stepStates('becas')).toEqual({
      informes: 'done', visita: 'done', becas: 'current', documentacion: 'pending', examen: 'pending', inscripcion: 'pending',
    });
  });
  it('an enrolled case has every step done', () => {
    expect(Object.values(stepStates('inscrito'))).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
  });
  it('a closed case marks where it closed and the later steps as not applicable (A13)', () => {
    expect(stepStates('cerrado', 'visita')).toEqual({
      informes: 'done', visita: 'closed', becas: 'skipped', documentacion: 'skipped', examen: 'skipped', inscripcion: 'skipped',
    });
    expect(Object.values(stepStates('cerrado', 'informes'))).not.toContain('pending');
  });
});

describe('StageBar', () => {
  it('says each state in words and jumps to the card', async () => {
    const onJump = vi.fn();
    render(<StageBar stage="visita" onJump={onJump} />);
    expect(screen.getByRole('button', { name: '1. Informes: completada' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2. Visita guiada: etapa actual' })).toHaveAttribute('aria-current', 'step');
    await userEvent.click(screen.getByRole('button', { name: '4. Ficha de inscripción y documentación: pendiente' }));
    expect(onJump).toHaveBeenCalledWith('documentacion');
  });
  it('a closed case reads «no aplica» after the closing step, never «pendiente» (A13)', () => {
    render(<StageBar stage="cerrado" closedFrom="informes" onJump={vi.fn()} />);
    expect(screen.getByRole('button', { name: '1. Informes: aquí se cerró' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^6\. .*: no aplica, el expediente se cerró antes$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pendiente$/ })).toBeNull();
  });
});

describe('StageCard', () => {
  it('a skipped step says it was not done instead of its own summary (A13)', () => {
    render(
      <StageCard stage="inscripcion" state="skipped" summary="Faltan 4 de 4 requisitos" open={false} onToggle={vi.fn()}>
        <p>cuerpo</p>
      </StageCard>,
    );
    expect(screen.getByText('No aplica')).toBeInTheDocument();
    expect(screen.getByText('No se realizó: el expediente se cerró antes de esta etapa.')).toBeInTheDocument();
    expect(screen.queryByText('Faltan 4 de 4 requisitos')).toBeNull();
    expect(screen.queryByText('Pendiente')).toBeNull();
  });
});

describe('SentRow', () => {
  it('a closed case keeps the button off and says why (A13)', () => {
    const onSend = vi.fn();
    render(<SentRow label="Cuotas del nivel (PDF)" sentAt={null} buttonLabel="Enviar cuotas" onSend={onSend}
      disabled disabledReason={notOpenReason('cerrado')} />);
    const btn = screen.getByRole('button', { name: /Enviar cuotas/ });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAccessibleDescription('No se envía: el expediente está cerrado. Reábralo para enviar.');
    expect(notOpenReason('inscrito')).toBe('No se envía: el alumno ya está inscrito.');
    expect(notOpenReason('informes')).toBe('');
  });
  it('an open case shows no reason', () => {
    render(<SentRow label="Cuotas del nivel (PDF)" sentAt={null} buttonLabel="Enviar cuotas" onSend={vi.fn()}
      disabledReason={notOpenReason('informes')} />);
    expect(screen.getByRole('button', { name: /Enviar cuotas/ })).toBeEnabled();
    expect(screen.queryByText(/No se envía/)).toBeNull();
  });
});

describe('StageChip', () => {
  it('icon + words, and the outcome of a closed case', () => {
    const { container } = render(<StageChip stage="cerrado" outcome="No asistió" />);
    expect(container).toHaveTextContent('Cerrado · No asistió');
    expect(container.querySelector('svg')).not.toBeNull();
  });
});

describe('stage colours (C15)', () => {
  it('«Inscripción» and «Inscrito» differ clearly; «Examen» is not the red of «Cerrado»', () => {
    expect(STAGE_META.inscripcion.dot).not.toBe(STAGE_META.inscrito.dot);
    expect(STAGE_META.inscrito.chip).toContain('text-white'); // done: solid
    expect(STAGE_META.inscripcion.chip).toContain('bg-green-50'); // in progress: tinted
    expect(STAGE_META.examen.dot).not.toBe(STAGE_META.cerrado.dot);
    expect(STAGE_META.examen.dot).toBe('bg-pink-hot');
    expect(STAGE_META.cerrado.dot).toMatch(/coral/);
    // Every stage keeps a colour of its own on the board.
    const dots = Object.values(STAGE_META).map((m) => m.dot);
    expect(new Set(dots).size).toBe(dots.length);
  });
});

describe('StageBar labels on a phone (C16)', () => {
  it('are never cut with an ellipsis', () => {
    const { container } = render(<StageBar stage="informes" onJump={vi.fn()} />);
    expect(container.querySelector('.truncate')).toBeNull();
    expect(screen.getAllByText('Informes')[0].closest('.whitespace-nowrap')).not.toBeNull();
  });
});

describe('describeChanges', () => {
  it('reads stage moves, sends, outcomes and dates', () => {
    expect(describeChanges({ stage: ['informes', 'visita'], status: ['pending', 'contacted'] })).toEqual(['Etapa: Informes → Visita guiada']);
    expect(describeChanges({ sent: 'costs', channel: 'email', email_sent: true })).toEqual(['Envío: Cuotas por nivel, por correo']);
    expect(describeChanges({ sent: 'ficha_link', channel: 'whatsapp', email_sent: false, override: true })).toEqual([
      'Envío: Liga de la ficha de inscripción, por WhatsApp', 'Excepción de administrador: Sí',
    ]);
    expect(describeChanges({ visit_outcome: ['', 'agenda_examen'] })).toEqual(['Resultado de la visita: Asistió y agenda examen']);
    expect(describeChanges({ exam_notes: ['Traer lápiz', ''] })).toEqual(['Notas del examen: Traer lápiz → sin dato']);
    expect(describeChanges({ case: 7, voided: true, reason: 'Duplicado', summary: '$9,500.00 · transferencia' })).toEqual([
      'Anulado', 'Motivo: Duplicado', 'Detalle: $9,500.00 · transferencia',
    ]);
    expect(describeChanges({ status: ['confirmed', 'attended'] })).toEqual(['Estado: Confirmada → Asistió']);
  });
});

describe('caseStages helpers', () => {
  it('formats waits, money and phones', () => {
    expect(waitingText(0)).toBe('Hoy');
    expect(waitingText(1)).toBe('1 día');
    expect(waitingText(12)).toBe('12 días');
    expect(money('9500.00')).toContain('9,500.00');
    expect(phoneDigits('+52 (55) 1234-5678')).toBe('5512345678');
    expect(phoneDigits('123')).toBe('');
  });
  it('round-trips a datetime-local value', () => {
    const iso = fromLocalInput('2026-12-07T09:30')!;
    expect(toLocalInput(iso)).toBe('2026-12-07T09:30');
    expect(fromLocalInput('')).toBeNull();
  });
});
