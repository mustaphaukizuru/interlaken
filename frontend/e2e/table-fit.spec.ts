import { test, expect, type Page } from '@playwright/test';
import { login } from './helpers';

/**
 * A table whose low-priority columns come and go must settle, whatever the
 * window size (Usuarios, 2026-12-09). With the columns in, the rows are
 * taller, the console's scroll area needs a scroll bar, and the bar takes its
 * width from the table's box: at one window size the table no longer fitted,
 * dropped the columns, the bar left, it fitted again, and so on until React
 * stopped the loop and the page fell to its error screen.
 *
 * Playwright starts Chromium with `--hide-scrollbars`, and without a scroll
 * bar the loop cannot happen: that is how every earlier check missed it. This
 * file runs with real scroll bars, finds the critical window sizes by
 * measuring the page (so it keeps aiming at them when the design changes) and
 * loads the page at each one.
 */
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const AREAS = ['alumnos', 'accesos', 'admisiones', 'visitas', 'mensajes', 'comunicados', 'cafeteria', 'caja'];
const row = (id: number, extra: Record<string, unknown>) => ({
  id, is_active: true, is_superuser: false, has_password: true, has_cafeteria: false, staff_title: '', staff_areas: [],
  archived_at: null, date_joined: '2026-10-18T10:00:00-06:00', last_login: '2026-12-09T07:56:00-06:00', role: 'staff', ...extra,
});
/** Five accounts shaped like the school's: two administrators, three of staff, one with every area. */
const STAFF = {
  count: 5, next: null, previous: null,
  results: [
    row(9001, { email: 'direccion@ejemplo.test', first_name: 'Dirección', last_name: 'General', full_name: 'Dirección General', role: 'admin', is_superuser: true }),
    row(9002, { email: 'maria.fernanda@ejemplo.test', first_name: 'María Fernanda', last_name: 'Gutiérrez Ramírez', full_name: 'María Fernanda Gutiérrez Ramírez', role: 'admin', has_cafeteria: true }),
    row(9003, { email: 'recepcion@ejemplo.test', first_name: 'Verónica', last_name: 'Vega Hernández', full_name: 'Verónica Vega Hernández', has_cafeteria: true, staff_title: 'Recepción y caja', staff_areas: AREAS }),
    row(9004, { email: 'admisiones@ejemplo.test', first_name: 'Paola', last_name: 'Maya', full_name: 'Paola Maya', staff_title: 'Admisiones', staff_areas: AREAS.slice(0, 5) }),
    row(9005, { email: 'cafeteria@ejemplo.test', first_name: 'Cafetería', last_name: 'Ejemplo', full_name: 'Cafetería Ejemplo', has_password: false, last_login: null }),
  ],
};

async function stubStaff(page: Page) {
  await page.route('**/api/v1/accounts/admin/staff/**', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const archived = route.request().url().includes('archivadas');
    return route.fulfill({ json: archived ? { count: 0, next: null, previous: null, results: [] } : STAFF });
  });
}

async function openUsuarios(page: Page) {
  await page.goto('/admin/usuarios');
  // Rows on screen, or the error screen: either way the page has settled.
  await expect(page.locator('tbody tr').first().or(page.getByRole('alert').getByRole('heading'))).toBeVisible();
  await page.waitForTimeout(300);
}

/** The page's own sizes, read from the page. */
const measure = (page: Page) => page.evaluate(() => {
  const wrap = document.querySelector<HTMLElement>('.admin-table-wrap')!;
  const table = wrap.querySelector<HTMLElement>('table')!;
  let column = wrap.parentElement!;
  while (!/auto|scroll/.test(getComputedStyle(column).overflowY)) column = column.parentElement!;
  const before = table.style.width;
  table.style.width = 'min-content';
  const natural = table.offsetWidth;
  table.style.width = before;
  return {
    natural,
    columns: table.querySelectorAll('thead th').length,
    box: wrap.clientWidth,
    bar: column.offsetWidth - column.clientWidth,
    beside: window.innerWidth - wrap.clientWidth,
    above: window.innerHeight - column.clientHeight,
    content: column.scrollHeight,
  };
});

test('Usuarios settles at the window sizes where its columns and the scroll bar depend on each other', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await login(page);
  await stubStaff(page);

  // 1. Any wide window, too short for the page: the table's natural width and the scroll bar.
  await page.setViewportSize({ width: 1800, height: 300 });
  await openUsuarios(page);
  const wide = await measure(page);
  expect(wide.bar, 'this test needs real scroll bars (launched without --hide-scrollbars)').toBeGreaterThan(0);
  const besideWithoutBar = wide.beside - wide.bar;

  // 2. Just above and just below the width where the table stops fitting: the
  //    page's height with every column, and without the low-priority ones.
  await page.setViewportSize({ width: wide.natural + wide.beside + 20, height: 300 });
  await openUsuarios(page);
  const full = await measure(page);
  await page.setViewportSize({ width: wide.natural + besideWithoutBar - 10, height: 300 });
  await openUsuarios(page);
  const squeezed = await measure(page);
  expect(squeezed.columns, 'a window a little too narrow hides the low-priority columns').toBeLessThan(full.columns);
  expect(full.content, 'with every column the page is taller: that is what makes the bar come and go').toBeGreaterThan(squeezed.content + 20);

  // 3. The critical sizes: tall enough for the short page, too short for the
  //    tall one, and a table box between «fits without the bar» and «fits with it».
  const height = squeezed.above + Math.round((squeezed.content + full.content) / 2);
  const first = wide.natural + besideWithoutBar - 3;
  const last = wide.natural + besideWithoutBar + wide.bar + 3;

  for (let width = first; width <= last; width += 1) {
    await page.setViewportSize({ width, height });
    await openUsuarios(page);
    await expect(page.getByRole('alert').getByRole('heading'), `error screen at ${width}x${height}`).toHaveCount(0);
    await expect(page.locator('tbody tr'), `rows at ${width}x${height}`).toHaveCount(5);
  }

  // 4. The same range by resizing an open page (the browser's own window drag).
  for (let width = first - 20; width <= last + 20; width += 1) await page.setViewportSize({ width, height });
  await page.waitForTimeout(300);
  await expect(page.getByRole('alert').getByRole('heading')).toHaveCount(0);
  await expect(page.locator('tbody tr')).toHaveCount(5);

  expect(errors.filter((e) => /Maximum update depth|Too many re-renders/.test(e))).toEqual([]);
});
