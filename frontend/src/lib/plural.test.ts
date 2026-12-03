import { describe, expect, it } from 'vitest';
import { plural, pluralWord, singularOf } from './plural';

describe('plural', () => {
  it('agrees in number instead of «(s)»', () => {
    expect(plural(1, 'compra nueva', 'compras nuevas')).toBe('1 compra nueva');
    expect(plural(0, 'compra nueva', 'compras nuevas')).toBe('0 compras nuevas');
    expect(plural(3, 'imagen subida', 'imágenes subidas')).toBe('3 imágenes subidas');
  });

  it('writes thousands the es-MX way', () => {
    expect(plural(1250, 'consentimiento', 'consentimientos')).toBe('1,250 consentimientos');
  });

  it('pluralWord gives only the word (the number is shown apart)', () => {
    expect(pluralWord(1, 'alta', 'altas')).toBe('alta');
    expect(pluralWord(2, 'alta', 'altas')).toBe('altas');
  });
});

describe('singularOf (C25 count headings)', () => {
  it('gives the singular of every console list noun', () => {
    const cases: Record<string, string> = {
      alumnos: 'alumno', expedientes: 'expediente', comunicados: 'comunicado', registros: 'registro',
      reservas: 'reserva', horarios: 'horario', movimientos: 'movimiento', depósitos: 'depósito',
      recargas: 'recarga', clientes: 'cliente', eventos: 'evento', mensajes: 'mensaje', familias: 'familia',
      sugerencias: 'sugerencia', formularios: 'formulario', envíos: 'envío', pagos: 'pago', cuentas: 'cuenta',
      testimonios: 'testimonio', ajustes: 'ajuste', cambios: 'cambio', personas: 'persona', resultados: 'resultado',
      solicitudes: 'solicitud', inscripciones: 'inscripción', redirecciones: 'redirección', imágenes: 'imagen',
    };
    for (const [many, one] of Object.entries(cases)) expect(singularOf(many)).toBe(one);
  });

  it('reads «1 alumno» and «231 alumnos» with plural()', () => {
    expect(plural(1, singularOf('alumnos'), 'alumnos')).toBe('1 alumno');
    expect(plural(231, singularOf('alumnos'), 'alumnos')).toBe('231 alumnos');
  });
});
