import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PageHeader } from './PageHeader';

const mount = (ui: React.ReactElement, route = '/admin/alumnos') => render(<MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>);

// C3 (live check 2026-12-02): one page-header pattern on every console page.
describe('PageHeader', () => {
  it('puts the primary action first and the secondary ones in their own group', () => {
    mount(
      <PageHeader
        title="Alumnos"
        subtitle="Todos los alumnos."
        primary={<button type="button">Nuevo alumno</button>}
        secondary={<><button type="button">Importar</button><button type="button">Exportar</button></>}
      />,
    );
    const actions = screen.getByTestId('page-header-actions');
    const [primary, secondary] = Array.from(actions.children);
    expect(primary).toHaveClass('page-header__primary');
    expect(within(primary as HTMLElement).getByRole('button')).toHaveTextContent('Nuevo alumno');
    expect(secondary).toHaveClass('page-header__secondary');
    expect(within(secondary as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['Importar', 'Exportar']);
    // DOM order primary → secondary; the stylesheet lays it out right to left on a laptop.
    expect(actions).toHaveClass('page-header__actions');
  });

  it('keeps `actions` working as the secondary group (portal pages)', () => {
    mount(<PageHeader title="Pagos" actions={<button type="button">Descargar</button>} />, '/portal/pagos');
    expect(screen.getByTestId('page-header-actions').querySelector('.page-header__secondary')).toHaveTextContent('Descargar');
    expect(screen.getByTestId('page-header-actions').querySelector('.page-header__primary')).toBeNull();
  });

  it('a record page shows one back link, with the name of the list, instead of breadcrumbs', () => {
    mount(<PageHeader title="Ana López" back={{ to: '/admin/alumnos', label: 'Alumnos' }} />, '/admin/alumnos/12');
    const back = screen.getByRole('link', { name: 'Alumnos' });
    expect(back).toHaveAttribute('href', '/admin/alumnos');
    expect(back).toHaveClass('back-link');
    expect(screen.queryByRole('navigation', { name: 'Ruta' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Ana López' })).toBeInTheDocument();
  });

  it('renders no action area when there is nothing to do', () => {
    mount(<PageHeader title="Auditoría" />);
    expect(screen.queryByTestId('page-header-actions')).toBeNull();
  });
});
