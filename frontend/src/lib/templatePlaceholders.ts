/** Helpers for the message-template editors in Ajustes (LIVE-CHECK 2026-12-02, C28). */

/**
 * `text` with `placeholder` put in at the textarea's selection (or at the end),
 * and a callback that puts the cursor right after it once React has rendered.
 */
export function insertAtCursor(
  el: HTMLTextAreaElement | null,
  text: string,
  placeholder: string,
): { next: string; placeCursor: () => void } {
  const at = el ? el.selectionStart ?? text.length : text.length;
  const end = el ? el.selectionEnd ?? at : at;
  const next = `${text.slice(0, at)}${placeholder}${text.slice(end)}`;
  const caret = at + placeholder.length;
  return {
    next,
    placeCursor: () => window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    }),
  };
}

/**
 * `{name}` with every brace around it. A token is only the plain `{name}`:
 * `{{name}}` is an escaped brace pair and stays as written. (This used a
 * look-behind, `(?<!\{)`, which is a syntax error in Safari before 16.4: the
 * templates card would have broken on an older iPad.)
 */
const braced = (name: string) => new RegExp(`\\{+${name.replace(/[^\w]/g, '\\$&')}\\}+`, 'g');
const bare = (old: string) => old.replace(/[{}]/g, '');

/**
 * The text with the older English names swapped for the Spanish ones
 * (`{parent_name}` → `{tutor}`…). Only plain `{name}` tokens change, never an
 * escaped `{{name}}`, so the message renders exactly the same.
 */
export function withSpanishNames(text: string, legacy: Record<string, string>): string {
  let out = text;
  for (const [old, next] of Object.entries(legacy)) {
    const token = `{${bare(old)}}`;
    out = out.replace(braced(bare(old)), (found) => (found === token ? next : found));
  }
  return out;
}

/** The older English names a text still uses. */
export function legacyNamesIn(text: string, legacy: Record<string, string>): string[] {
  return Object.keys(legacy).filter((old) => {
    const token = `{${bare(old)}}`;
    return (text.match(braced(bare(old))) ?? []).some((found) => found === token);
  });
}
