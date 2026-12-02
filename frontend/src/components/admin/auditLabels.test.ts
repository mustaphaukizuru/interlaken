import { describe, it, expect } from 'vitest';
import {
  activitySentence, actorLabel, auditValueText, changesSummary, contextLabel, fieldLabel, objectRef, objectTypeLabel,
} from './auditLabels';

describe('auditLabels (C6/C32: Auditoría and Actividad reciente in plain Spanish)', () => {
  it('names records, never their codes', () => {
    expect(objectRef('cafeteria.cafeteriatransaction', '123')).toBe('Movimiento de cafetería #123');
    expect(objectRef('StudentProfile', '9')).toBe('Alumno #9');
    expect(objectRef('bulk:accounts.studentprofile', '')).toBe('Acción masiva: alumnos');
    expect(objectTypeLabel('export:cafeteria.balances')).toBe('Exportación: saldos de cafetería');
    expect(objectTypeLabel('import:multicobros')).toBe('Importación: MultiCobros');
    expect(objectTypeLabel('app.unknownmodel')).toBe('Registro');
  });

  it('reads a feed line as a sentence', () => {
    expect(activitySentence('update', 'cafeteria.cafeteriabalance')).toBe('modificó un saldo de cafetería');
    expect(activitySentence('create', 'cafeteria.topuprequest')).toBe('creó una recarga');
    expect(activitySentence('delete', 'bulk:accounts.studentprofile')).toBe('eliminó alumnos (acción masiva)');
    expect(activitySentence('export', 'export:students')).toBe('exportó alumnos');
  });

  it('the system is «Sistema», whatever job wrote the row', () => {
    for (const label of ['', null, undefined, 'system', 'system:banorte', 'system:sync_roster', 'sistema']) {
      expect(actorLabel(label)).toBe('Sistema');
    }
    expect(actorLabel('ada@interlaken.mx')).toBe('ada@interlaken.mx');
  });

  it('contexts in words; screens keep theirs; unknown codes are left out', () => {
    expect(contextLabel('cafeteria.wallet')).toBe('Monedero de cafetería');
    expect(contextLabel('payments.banorte.verify')).toBe('Verificación con Banorte');
    expect(contextLabel('bulk:bookings.availabilityslot:delete')).toBe('Acción masiva: horarios de visita');
    expect(contextLabel('bulk:bookings.availabilityslot:delete', { hideBulk: true })).toBe('');
    expect(contextLabel('admissions: expediente: envío (cuotas por nivel)')).toBe('Expediente: envío (cuotas por nivel)');
    expect(contextLabel('portal: edición de alumno')).toBe('Edición de alumno');
    expect(contextLabel('some.new_code')).toBe('');
    expect(contextLabel('')).toBe('');
  });

  it('fields and values as the office reads them', () => {
    expect(fieldLabel('balance_after')).toBe('Saldo después');
    expect(fieldLabel('madre.email')).toBe('Madre: correo');
    expect(fieldLabel('some_new_key')).toBe('Some new key');
    expect(auditValueText('amount', '150.00')).toBe('$150.00');
    expect(auditValueText('balance', -12.5)).toBe('-$12.50');
    expect(auditValueText('transaction_type', 'topup')).toBe('Recarga');
    expect(auditValueText('status', 'withdrawn')).toBe('Baja definitiva');
    expect(auditValueText('is_active', false)).toBe('No');
    expect(auditValueText('birth_date', '2019-03-04')).toBe('4 mar 2019');
    expect(auditValueText('note', '')).toBe('—');
  });

  it('summarises a row with the reason first', () => {
    expect(changesSummary({ amount: '-12.50', reason: 'Cobro duplicado', balance_after: '107.50' }))
      .toBe('Motivo: Cobro duplicado · Monto: -$12.50 · Saldo después: $107.50');
    expect(changesSummary({ balance: ['120.00', '100.00'] })).toBe('Saldo: $120.00 → $100.00');
    expect(changesSummary({ amount: [null, '25.00'], transaction_type: [null, 'refund'], balance_after: [null, null] }))
      .toBe('Monto: $25.00 · Tipo de movimiento: Devolución');
    expect(changesSummary({ counts: { a: 1, b: 2 } })).toBe('Conteos: 2 datos');
    expect(changesSummary(null)).toBe('—');
  });
});
