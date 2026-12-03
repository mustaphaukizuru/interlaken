import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/api', () => ({
  cafeteriaApi: {
    syncHealth: vi.fn(),
    syncRoster: vi.fn(),
  },
}));

vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

import toast from 'react-hot-toast';
import { buildChecks, healthSummary, SyncHealthPanel } from './SyncHealthPanel';
import { cafeteriaApi, type SyncHealth } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';

const base: SyncHealth = {
  loyverse_ok: true,
  loyverse_error: '',
  last_purchases_cursor: new Date().toISOString(),
  last_full_fetch_at: new Date().toISOString(),
  active_students: 10,
  linked_students: 10,
  last_transaction_at: new Date().toISOString(),
  transactions_last_7d: 12,
  purchases_last_7d: 12,
  last_poll_at: new Date().toISOString(),
  last_roster_sync_at: new Date().toISOString(),
  last_webhook_at: new Date().toISOString(),
  last_webhook_type: 'receipts.update',
  backup: {
    at: new Date().toISOString(), ok: true, path: '/var/backups/interlaken/db-x.sql.gz',
    size: 257_355, target: 'external (supabase)', offsite: 'colegio-respaldos/interlaken-db/db-x.sql.gz.gpg',
    offsite_at: new Date().toISOString(), offsite_error: null, offsite_error_at: null,
  },
  backup_offsite_configured: true,
  restore_drill: {
    at: new Date().toISOString(), ok: true, dump: 'db-x.sql.gz', detail: 'users 391,students 387,ledger 12,pages 8',
  },
  wallet_audit: {
    at: new Date().toISOString(), compared: 10, in_sync: 10, credited: 0, drifting: 0,
    drift_total: '0', deferred: 0, unseeded: 0, stale_links: 0, unlinked_customers: 3,
    unlinked_students: 0, unmatched_receipts: 0, unmatched_points: '0',
  },
  stale_links: 0,
  unmatched_receipts: 0,
};

const hoursAgo = (h: number) => new Date(Date.now() - h * 36e5).toISOString();
const check = (h: Partial<SyncHealth>, key: string) =>
  buildChecks({ ...base, ...h }).find((c) => c.key === key)!;

describe('buildChecks — the four questions the sync panel answers', () => {
  it('is all-clear when everything is current', () => {
    expect(buildChecks(base).every((c) => c.tone === 'ok')).toBe(true);
  });

  it('flags a dead Loyverse token as the blocking failure', () => {
    const c = check({ loyverse_ok: false, loyverse_error: '401 Unauthorized' }, 'api');
    expect(c.tone).toBe('bad');
    expect(c.detail).toContain('401');
  });

  it('measures the poll on when it last RAN, so a weekend with no receipts is not an outage', () => {
    // Cursor two days old (nothing sold), poll ran minutes ago: healthy.
    expect(check({ last_purchases_cursor: hoursAgo(48), last_poll_at: hoursAgo(0.1) }, 'poll').tone).toBe('ok');
    // Poll has not run for hours: the cron stopped.
    expect(check({ last_poll_at: hoursAgo(3) }, 'poll').tone).toBe('bad');
    expect(check({ last_poll_at: null, last_purchases_cursor: null }, 'poll').tone).toBe('bad');
  });

  it('falls back to the cursor against a server that has not shipped last_poll_at yet', () => {
    expect(check({ last_poll_at: null, last_purchases_cursor: hoursAgo(0.2) }, 'poll').tone).toBe('ok');
  });

  it('escalates unlinked students by how much of the roster is affected', () => {
    expect(check({ linked_students: 10 }, 'linked').tone).toBe('ok');
    expect(check({ linked_students: 8 }, 'linked').tone).toBe('warn');
    expect(check({ linked_students: 2 }, 'linked').tone).toBe('bad');
  });

  it('distinguishes "nothing polled" from "polled but recorded nothing"', () => {
    // Poll stale too → the ledger silence is merely expected, not the cause.
    expect(check({ purchases_last_7d: 0, last_poll_at: hoursAgo(3) }, 'ledger').tone)
      .toBe('warn');

    // Poll fresh but no purchases recorded → the POS is charging the wallet by
    // a route the receipt parser does not recognise. This is the real bug.
    const c = check({ purchases_last_7d: 0, last_poll_at: hoursAgo(0.1) }, 'ledger');
    expect(c.tone).toBe('bad');
    expect(c.detail).toContain('no reconoce');
  });
});

describe('buildChecks — real-time and backup lights', () => {
  it('warns (not fails) when Loyverse has not delivered in a school day: the poll still runs', () => {
    expect(check({ last_webhook_at: hoursAgo(1) }, 'webhook').tone).toBe('ok');
    expect(check({ last_webhook_at: hoursAgo(40) }, 'webhook').tone).toBe('warn');
    expect(check({ last_webhook_at: null }, 'webhook').tone).toBe('warn');
  });

  it('backup: the local nightly dump, red when stale or failed', () => {
    expect(check({}, 'backup').tone).toBe('ok');
    expect(check({}, 'backup').label).toMatch(/^Respaldo nocturno hace/);
    expect(check({ backup: { ...base.backup!, at: hoursAgo(50) } }, 'backup').tone).toBe('bad');
    expect(check({ backup: { ...base.backup!, ok: false } }, 'backup').tone).toBe('bad');
    expect(check({ backup: null }, 'backup').tone).toBe('bad');
    expect(check({ backup: { ...base.backup!, ok: false } }, 'backup').label).toMatch(/falló/);
    // The local light no longer turns amber for a missing off-site copy: that has its own light.
    expect(check({ backup_offsite_configured: false }, 'backup').tone).toBe('ok');
  });

  it('off-site: «sin copia externa» in amber until a bucket is configured', () => {
    const c = check({ backup_offsite_configured: false, backup: { ...base.backup!, offsite: null, offsite_at: null } }, 'offsite');
    expect(c.tone).toBe('warn');
    expect(c.label).toBe('Sin copia externa');
    // C1: the setting names are for a superuser («Detalles técnicos»), not the office.
    expect(c.detail).not.toMatch(/BACKUP_S3_|deploy/);
    expect(c.detail).toMatch(/soporte técnico/);
    expect(c.tech).toMatch(/BACKUP_S3_/);
  });

  it('off-site: green when fresh, red when configured but old, missing or failed', () => {
    expect(check({}, 'offsite').tone).toBe('ok');
    expect(check({}, 'offsite').label).toMatch(/^Copia externa hace/);
    expect(check({ backup: { ...base.backup!, offsite_at: hoursAgo(50) } }, 'offsite').tone).toBe('bad');
    const never = check({ backup: { ...base.backup!, offsite: null, offsite_at: null } }, 'offsite');
    expect([never.tone, never.label]).toEqual(['bad', 'Aún no hay copia externa']);
    const failed = check({ backup: { ...base.backup!, offsite_error: 'no se pudo subir (AccessDenied)' } }, 'offsite');
    expect([failed.tone, failed.label]).toEqual(['bad', 'La copia externa falló']);
    expect(failed.detail).toMatch(/^No se pudo subir \(AccessDenied\)/);
  });

  it('off-site: an older server without the flag still reads its stamp', () => {
    const { backup_offsite_configured: _omit, ...older } = base;
    expect(buildChecks(older as SyncHealth).find((c) => c.key === 'offsite')!.tone).toBe('ok');
  });

  it('restore drill: counts in Spanish when it passed, amber before the first, red when failed or stopped', () => {
    const ok = check({}, 'drill');
    expect(ok.tone).toBe('ok');
    expect(ok.detail).toContain('391 usuarios, 387 alumnos, 12 movimientos, 8 páginas');
    expect(check({ restore_drill: null }, 'drill').tone).toBe('warn');
    expect(check({ restore_drill: { ...base.restore_drill!, ok: false, detail: 'la restauración se detuvo (código 3)' } }, 'drill').label).toMatch(/falló/);
    expect(check({ restore_drill: { ...base.restore_drill!, at: hoursAgo(45 * 24) } }, 'drill').label).toMatch(/dejó de correr/);
  });
});

describe('buildChecks — convergence lights (2026-09-23 drift audit)', () => {
  it('drift: green when the last full pass found nobody above Loyverse', () => {
    const c = check({}, 'drift');
    expect(c.tone).toBe('ok');
    expect(c.detail).toMatch(/10 alumnos comparados/);
  });

  it('drift: amber with the peso total when wallets sit above Loyverse', () => {
    const c = check({ wallet_audit: { ...base.wallet_audit!, drifting: 27, drift_total: '-623.00' } }, 'drift');
    expect(c.tone).toBe('warn');
    expect(c.label).toMatch(/27 alumno/);
    expect(c.detail).toMatch(/\$623\.00/);
  });

  it('drift: amber, not silent, before the cron has ever compared the roster', () => {
    expect(check({ wallet_audit: null }, 'drift').tone).toBe('warn');
  });

  it('roster: names stale links, new pupils and parked receipts, and points at Dar de baja', () => {
    expect(check({}, 'roster').tone).toBe('ok');
    const c = check({ stale_links: 36, unmatched_receipts: 4,
                      wallet_audit: { ...base.wallet_audit!, unlinked_students: 2 } }, 'roster');
    expect(c.tone).toBe('warn');
    expect(c.label).toMatch(/36 alumnos sin cliente en Loyverse/);
    expect(c.label).toMatch(/2 alumnos nuevos/);
    expect(c.label).toMatch(/4 recibo/);
    expect(c.detail).toMatch(/darlos de baja/);
  });
});

describe('buildChecks — the Roster light (2026-09-24: sync_roster had never run)', () => {
  it('is green with the last run time when the daily job ran within 30 h', () => {
    const c = check({ last_roster_sync_at: hoursAgo(3) }, 'roster_sync');
    expect(c.tone).toBe('ok');
    expect(c.label).toMatch(/^Datos de los alumnos al día \(hace/);
    expect(c.detail).toMatch(/06:07/);
  });

  it('is red after 30 h and names the date it last ran plus what to do, in plain Spanish (QA 2026-11-24)', () => {
    const c = check({ last_roster_sync_at: hoursAgo(31) }, 'roster_sync');
    expect(c.tone).toBe('bad');
    expect(c.label).toMatch(/^Los datos de los alumnos no se actualizan desde el /);
    expect(c.detail).toMatch(/avise a soporte técnico/);
    expect(c.detail).not.toMatch(/crontab|cron\b|roster/);
    expect(c.detail).toMatch(/Actualizar alumnos desde Loyverse/);
  });

  it('is red, not "never" in fine print, when it has never run', () => {
    const c = check({ last_roster_sync_at: null }, 'roster_sync');
    expect(c.tone).toBe('bad');
    expect(c.label).toBe('Los datos de los alumnos nunca se han actualizado desde Loyverse');
  });
});

describe('buildChecks — words for the office (C1, live check 2026-12-02)', () => {
  const broken: Partial<SyncHealth> = {
    loyverse_ok: false, loyverse_error: 'Loyverse rechazó la clave de acceso de la app. Avise a soporte técnico.',
    last_poll_at: null, last_purchases_cursor: null, last_roster_sync_at: null, last_webhook_at: null,
    purchases_last_7d: 0, linked_students: 4, stale_links: 3,
    backup: { ...base.backup!, ok: false, offsite_error: 'falló la subida', offsite_at: null },
    backup_offsite_configured: false,
    restore_drill: { ...base.restore_drill!, ok: false, detail: 'código 3' },
  };

  it('no developer words in any label or detail, healthy or broken', () => {
    for (const h of [base, { ...base, ...broken }, { ...base, ...broken, wallet_audit: null }]) {
      for (const c of buildChecks(h as SyncHealth)) {
        expect(`${c.label} ${c.detail}`).not.toMatch(/roster|webhook|sondeo|token|BACKUP_S3|deploy\/|\/var\/log|\.sh\b|crontab|bucket/i);
      }
    }
  });

  it('keeps the server paths and settings for «Detalles técnicos»', () => {
    const checks = buildChecks({ ...base, ...broken } as SyncHealth);
    const tech = checks.map((c) => c.tech ?? '').join(' ');
    expect(tech).toMatch(/BACKUP_S3_/);
    expect(tech).toMatch(/restore-drill\.log/);
    expect(tech).toMatch(/sync_roster/);
  });

  it('says nothing about the Loyverse customers before the first full comparison (no «en orden» beside «sin vincular»)', () => {
    expect(buildChecks({ ...base, wallet_audit: null, linked_students: 7 }).some((c) => c.key === 'roster')).toBe(false);
    expect(check({ wallet_audit: null, stale_links: 2 }, 'roster').tone).toBe('warn');
  });

  it('the one-line summary: ⚠ only when a check fails', () => {
    expect(healthSummary(buildChecks(base))).toEqual({ tone: 'ok', text: 'Todo en orden' });
    expect(healthSummary(buildChecks({ ...base, last_webhook_at: null }))).toEqual({ tone: 'warn', text: 'Funciona, con 1 aviso' });
    expect(healthSummary(buildChecks({ ...base, last_webhook_at: null, last_poll_at: hoursAgo(3) }))).toEqual({ tone: 'bad', text: '1 falla, 1 aviso' });
  });
});

describe('SyncHealthPanel — one line, then the checks and «Actualizar alumnos desde Loyverse»', () => {
  const syncHealth = vi.mocked(cafeteriaApi.syncHealth);
  const syncRoster = vi.mocked(cafeteriaApi.syncRoster);

  beforeEach(() => {
    vi.clearAllMocks();
    syncHealth.mockResolvedValue({ data: { ...base, last_roster_sync_at: hoursAgo(40) } } as never);
  });

  const openPanel = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: /Estado de la sincronización/ }));
  };

  it('opens on one closed line (C1): the balances come first, the checks on demand', async () => {
    const user = userEvent.setup();
    syncHealth.mockResolvedValue({ data: base } as never);
    renderWithProviders(<SyncHealthPanel actions={<button type="button">Sincronizar todos</button>} />);
    const toggle = await screen.findByRole('button', { name: /Estado de la sincronización Todo en orden/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Loyverse responde')).toBeNull();
    // The tab's own buttons share the line.
    expect(screen.getByRole('button', { name: 'Sincronizar todos' })).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Loyverse responde')).toBeInTheDocument();
    // An office account sees no technical details.
    expect(screen.queryByText('Detalles técnicos')).toBeNull();
  });

  it('a warning is not a ⚠: «Funciona, con 1 aviso»; a failure says so', async () => {
    syncHealth.mockResolvedValue({ data: { ...base, last_webhook_at: null } } as never);
    const { unmount } = renderWithProviders(<SyncHealthPanel />);
    expect(await screen.findByText('Funciona, con 1 aviso')).toBeInTheDocument();
    expect(screen.queryByText(/falla/)).toBeNull();
    unmount();
    syncHealth.mockResolvedValue({ data: { ...base, last_roster_sync_at: hoursAgo(40) } } as never);
    renderWithProviders(<SyncHealthPanel />);
    expect(await screen.findByText('1 falla')).toBeInTheDocument();
  });

  it('a superuser can open «Detalles técnicos» with the server paths', async () => {
    const user = userEvent.setup();
    syncHealth.mockResolvedValue({ data: { ...base, backup_offsite_configured: false, show_technical: true } } as never);
    renderWithProviders(<SyncHealthPanel />);
    await openPanel(user);
    expect(screen.getByText('Detalles técnicos')).toBeInTheDocument();
    expect(screen.getByText(/BACKUP_S3_\* en deploy\/\.env/)).toBeInTheDocument();
  });

  it('shows the red light and runs the update on click, reporting the counts', async () => {
    const user = userEvent.setup();
    syncRoster.mockResolvedValue({ data: {
      commit: true, detail: 'sync_roster (written): …', synced_at: new Date().toISOString(), stale_links: 0,
      summary: { linked: 2, conflicts: 0, created: 1, updated: 5, unchanged: 340, renamed: 3, skipped: 42,
                 errors: 0, replayed: 0, absorbed: 0, stale_links: 0, unmatched_students: 0,
                 possible_leavers: 4, unlinked_customers: 0 },
      import: { created: 1, updated: 5, unchanged: 340, renamed: 3, changes: [] },
      link: { linked: 2, already_linked: 340, possible_leavers: [] },
    } } as never);

    renderWithProviders(<SyncHealthPanel />);
    await openPanel(user);
    expect(screen.getByText(/Los datos de los alumnos no se actualizan desde el/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Actualizar alumnos desde Loyverse/ }));
    // A dry run first: nothing is written until the admin applies the preview.
    await waitFor(() => expect(syncRoster).toHaveBeenCalledWith(true));
    expect(syncRoster).not.toHaveBeenCalledWith(false);
    const dialog = await screen.findByRole('dialog', { name: 'Actualizar alumnos desde Loyverse' });
    expect(within(dialog).getByRole('list', { name: 'Resumen de la vista previa' })).toHaveTextContent('1alta5actualizados3nombres2vínculos');
    await user.click(within(dialog).getByRole('button', { name: 'Aplicar cambios' }));

    await waitFor(() => expect(syncRoster).toHaveBeenCalledWith(false));
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith(
      expect.stringMatching(/1 alta, 5 actualizados, 3 nombres, 2 vinculados, 4 sin grado en Loyverse/),
      expect.anything(),
    );
    // The panel re-reads the health payload so the light can turn green.
    await waitFor(() => expect(syncHealth).toHaveBeenCalledTimes(2));
  });

  it('surfaces the server detail when Loyverse is down', async () => {
    const user = userEvent.setup();
    syncRoster.mockRejectedValue({ response: { data: { detail: 'No se pudo conectar con Loyverse: 401' } } });
    renderWithProviders(<SyncHealthPanel />);
    await openPanel(user);
    await user.click(screen.getByRole('button', { name: /Actualizar alumnos desde Loyverse/ }));
    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith('No se pudo conectar con Loyverse: 401'));
  });

  it('shows an error line with retry when the health check fails (instead of nothing)', async () => {
    const user = userEvent.setup();
    syncHealth.mockRejectedValueOnce(new Error('500'));
    renderWithProviders(<SyncHealthPanel />);
    expect(await screen.findByText('No se pudo consultar el estado de la sincronización')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(await screen.findByText('1 falla')).toBeInTheDocument();
  });
});
