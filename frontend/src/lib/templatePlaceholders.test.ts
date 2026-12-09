import { describe, expect, it } from 'vitest';
import { legacyNamesIn, withSpanishNames } from './templatePlaceholders';

const LEGACY = { '{parent_name}': '{tutor}', '{child_name}': '{alumno}', '{upload_url}': '{liga}' };

describe('withSpanishNames', () => {
  it('swaps plain tokens, also two in a row and at both ends', () => {
    expect(withSpanishNames('{parent_name}{parent_name} y {child_name}', LEGACY)).toBe('{tutor}{tutor} y {alumno}');
    expect(withSpanishNames('{upload_url}', LEGACY)).toBe('{liga}');
  });

  it('leaves escaped and unbalanced braces as written', () => {
    expect(withSpanishNames('{{parent_name}} {{parent_name} {parent_name}} {{{parent_name}}}', LEGACY))
      .toBe('{{parent_name}} {{parent_name} {parent_name}} {{{parent_name}}}');
  });

  it('does not touch a longer name that starts the same', () => {
    expect(withSpanishNames('{parent_name_full} {parent_name}', LEGACY)).toBe('{parent_name_full} {tutor}');
  });
});

describe('legacyNamesIn', () => {
  it('lists the old names still in use, not the escaped ones', () => {
    expect(legacyNamesIn('Hola {parent_name}, {{child_name}} y {liga}', LEGACY)).toEqual(['{parent_name}']);
    expect(legacyNamesIn('{{upload_url}} {upload_url}', LEGACY)).toEqual(['{upload_url}']);
    expect(legacyNamesIn('sin nombres', LEGACY)).toEqual([]);
  });

  // Safari before 16.4 throws on a look-behind when the RegExp is built.
  it('builds no look-behind expression', () => {
    const made: string[] = [];
    const Real = RegExp;
    (globalThis as any).RegExp = function Spy(source: string, flags?: string) { made.push(String(source)); return new Real(source, flags); };
    try {
      withSpanishNames('{parent_name}', LEGACY);
      legacyNamesIn('{parent_name}', LEGACY);
    } finally {
      globalThis.RegExp = Real;
    }
    expect(made.length).toBeGreaterThan(0);
    expect(made.some((source) => source.includes('(?<'))).toBe(false);
  });
});
