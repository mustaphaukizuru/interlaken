/** Brings a section to the top of the console's scroll area and keeps its address (#contacto). */
export function goToSection(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  try { window.history.replaceState(window.history.state, '', `#${id}`); } catch { /* not in a browser */ }
  // Keyboard and screen-reader users land in the section too, not only the eye.
  el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}
