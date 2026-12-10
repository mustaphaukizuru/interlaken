/**
 * The Auditoría export is written by the server, in the same words as the
 * page. The server reads them from backend/apps/core/audit_labels.json: a copy
 * of AUDIT_LABEL_DATA plus examples (input → words) that its own tests replay
 * through the Python port. This test keeps that file equal to what this code
 * produces today.
 *
 * After changing a label, refresh the file and commit it:
 *   PowerShell:  $env:UPDATE_AUDIT_LABELS='1'; npx vitest run src/components/admin/auditLabels.shared.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_LABEL_DATA, actorLabel, auditValueText, changesSummary, contextLabel, fieldLabel, objectRef, objectTypeLabel,
} from './auditLabels';

const FILE = resolve(__dirname, '../../../../backend/apps/core/audit_labels.json');

type Case = { fn: string; args: unknown[]; out: string };

function examples(): Case[] {
  const cases: Case[] = [];
  const add = (fn: string, args: unknown[], out: string) => cases.push({ fn, args, out });

  for (const model of Object.keys(AUDIT_LABEL_DATA.model)) {
    add('objectTypeLabel', [`app.${model}`], objectTypeLabel(`app.${model}`));
    add('objectRef', [`app.${model}`, 12], objectRef(`app.${model}`, 12));
    add('objectRef', [`bulk:app.${model}`, ''], objectRef(`bulk:app.${model}`, ''));
  }
  for (const dataset of Object.keys(AUDIT_LABEL_DATA.dataset)) {
    add('objectRef', [`export:${dataset} csv`, null], objectRef(`export:${dataset} csv`, null));
    add('objectRef', [`import:${dataset}`, '3'], objectRef(`import:${dataset}`, '3'));
  }
  for (const type of ['demo.thing', 'studentprofile', '', 'bulk:nope', 'export:', 'import:unknown x', 'accounts.User']) {
    add('objectRef', [type, 7], objectRef(type, 7));
    add('objectRef', [type, null], objectRef(type, null));
    add('objectRef', [type, '  '], objectRef(type, '  '));
  }

  const contexts = [
    'import:loyverse', 'import:personal file.xlsx', 'import:students', 'import:other', 'export:payments', 'system:sync_roster',
    'student.personal', 'student.medical', 'account.permission', 'accounts.set_password', 'accounts.staff_set_password',
    'accounts.change_own_password', 'accounts.temporary_password_retired', 'accounts.notify_email', 'cafeteria.wallet',
    'cafeteria.adjust', 'cafeteria.caja.corte', 'cafeteria.caja.topup', 'cafeteria.topup.loyverse_push', 'cafeteria.topup.apply',
    'cafeteria.refund.desk', 'cafeteria.phantom_reversal', 'cafeteria.relink', 'cafeteria.reseed',
    'payments.banorte.multicobros_upload', 'payments.banorte.verify', 'payments.banorte.reconcile', 'payments.retry',
    'guardian.merge', 'school-year.rollover', 'retention.purge', 'cms.publish', 'content.settings', 'header-v3',
    'portal.announcement', 'contact.handled', 'contact.facturacion_confirmada', 'legal.arco.resolve', 'legal.notice.publish',
    'notifications.dispatch', 'portal', 'bulk:accounts.studentprofile:archive', 'bulk:nope:delete',
    'portal: edición de alumno', 'admissions: expediente: examen', 'unknown_code', 'texto con espacios', '', null,
  ];
  for (const context of contexts) add('contextLabel', [context], contextLabel(context));

  for (const key of Object.keys(AUDIT_LABEL_DATA.field)) add('fieldLabel', [key], fieldLabel(key));
  for (const section of Object.keys(AUDIT_LABEL_DATA.section)) {
    for (const sub of [...Object.keys(AUDIT_LABEL_DATA.subfield).slice(0, 6), 'algo_nuevo']) add('fieldLabel', [`${section}.${sub}`], fieldLabel(`${section}.${sub}`));
  }
  for (const key of ['some_new_field', 'otro.campo', 'x', 'ALGO', 'madre', 'tutor.email']) add('fieldLabel', [key], fieldLabel(key));

  for (const value of Object.keys(AUDIT_LABEL_DATA.value)) add('auditValueText', ['status', value], auditValueText('status', value));
  for (const type of [...Object.keys(AUDIT_LABEL_DATA.txType), 'otro']) add('auditValueText', ['transaction_type', type], auditValueText('transaction_type', type));
  for (const key of AUDIT_LABEL_DATA.moneyKeys) {
    for (const value of ['150.00', 0, 1234.5, -20, '12', 'no es número', '']) add('auditValueText', [key, value], auditValueText(key, value));
  }
  for (const value of [null, '', true, false, 12, 12.5, 0, 'texto libre', [], ['active', 'withdrawn'], [1, 2, 3], {}, { a: 1 },
    { amount: '25.00', note: 'Pago en caja' }, [{ a: 1 }, { b: 2, c: 3 }], '2026-12-02', '2026-01-31', '2026-12-02-x', 'active']) {
    add('auditValueText', ['note', value], auditValueText('note', value));
  }

  const changes: unknown[] = [
    null, 'texto', [], {}, { reason: 'Pago en caja', amount: ['', '150.00'] }, { amount: [null, '25.00'], balance_after: ['100.00', '125.00'] },
    { status: ['active', 'withdrawn'], is_active: [true, false] }, { reason: '', note: 'Sin motivo' }, { grade: [null, null] },
    { bulk: 'archive', counts: { ok: 3, failed: 1 } }, { staff_areas: [['alumnos'], ['alumnos', 'caja']] }, { role: ['staff', 'admin'], staff_title: ['Recepción', ''] },
    { enrollment_date: ['2026-08-24', '2026-09-01'] }, { 'madre.email': ['', 'x'], 'alumno.child_dob': ['2020-05-01', '2020-05-02'] },
    { transaction_type: 'topup', amount: '200.00', applied_via: 'caja' }, { deleted: 4, errors: [] }, { payload: { a: { b: 1 } } },
    { verified: true, banorte_verified: [false, true], referencia: 'IK140ABC' }, { reason: 'Corrección', loyverse_gap: ['-10', '0'] },
  ];
  for (const change of changes) add('changesSummary', [change], changesSummary(change));

  for (const actor of ['', null, 'system', 'System:cron', 'sistema', 'sistemas', ' Ana López ', 'system_x']) add('actorLabel', [actor], actorLabel(actor as string | null));
  return cases;
}

describe('the words the server exports are the words of this page', () => {
  it('backend/apps/core/audit_labels.json is up to date', () => {
    const current = `${JSON.stringify({ data: AUDIT_LABEL_DATA, cases: examples() }, null, 1)}\n`;
    if (process.env.UPDATE_AUDIT_LABELS === '1') writeFileSync(FILE, current, 'utf8');
    let stored = '';
    try { stored = readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n'); } catch { /* not created yet */ }
    expect(stored === current, 'audit_labels.json is out of date: run this test once with UPDATE_AUDIT_LABELS=1 and commit the file').toBe(true);
  });

  it('holds an example for every table', () => {
    const fns = new Set(examples().map((c) => c.fn));
    expect([...fns].sort()).toEqual(['actorLabel', 'auditValueText', 'changesSummary', 'contextLabel', 'fieldLabel', 'objectRef', 'objectTypeLabel']);
    expect(examples().length).toBeGreaterThan(400);
  });
});
