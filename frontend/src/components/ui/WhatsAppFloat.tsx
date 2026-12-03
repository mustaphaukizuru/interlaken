import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CalendarCheck, KeyRound, X } from 'lucide-react';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { waHref } from '@/lib/siteContact';
import { siteTexts } from '@/lib/siteChrome';
import { PASSWORD_REQUEST_MESSAGE } from '@/lib/passwordRequest';
import { trackEvent, ConversionEvent } from '@/services/analytics';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { isRootScroll, scrollTop, viewHeight } from '@/lib/scrollRoot';

/** Built-in copy; Navegación → «Textos del sitio» edits it (SiteSettings.chrome). */
export const FLOAT_DEFAULTS = {
  wa_float: 'Hola, me gustaría obtener más información sobre el Colegio Interlaken.',
  wa_password: PASSWORD_REQUEST_MESSAGE,
  float_whatsapp: 'WhatsApp',
  float_visit: 'Agendar visita',
  float_password: 'Recuperar contraseña',
} as const;

/**
 * Floating launcher on every public page (BACKLOG P2-14): one bubble that opens
 * three actions: WhatsApp, Agendar visita, Solicitar contraseña. The number is
 * admin-editable; with no number the launcher only offers the visit link.
 * On phones the bottom bar («Pagos» + WhatsApp) already carries WhatsApp, so while
 * that bar is visible the bubble renders from md up only. The ficha's steps
 * (FichaWizard, `data-ficha-steps` on <html>) put their own action bar at the
 * bottom of a phone, so there too the bubble waits for md.
 * `above` (PublicLayout: «Volver arriba») stacks over the bubble in the same
 * column, right edges on one line (owner, 2026-11-23); it steps aside while
 * the three actions are open.
 *
 * Below 1280 px there is no free margin beside the 72 rem column, so the column
 * covered card text, prices and form fields (live check 12-02, E7). There it
 * steps out of the way while the page is read: it slides away on the way down,
 * comes back on the way up and near the top, and stays away while a form field
 * has the focus (a phone keyboard is up); from 768 px it also stays away while
 * the footer (same contacts, no room kept for it) reaches its corner. Keyboard
 * focus brings it back. From 1280 px it sits in the margin and always shows.
 */
const TEXT_ENTRY = 'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=range]):not([type=file]),select,textarea,[contenteditable="true"]';

/** True while the floating column should step aside (see above). */
function useTucked(): boolean {
  const [tucked, setTucked] = useState(false);
  useEffect(() => {
    let last = scrollTop();
    let down = false;
    let typing = false;
    let timer = 0;
    // From 768 px the footer keeps no room for the column, and it carries the same contacts:
    // while it reaches the column's corner (short pages too) the column steps aside.
    const wide = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 768px)') : null;
    const footerUnder = () => {
      if (!wide?.matches) return false;
      const footer = document.querySelector('[data-site-footer]');
      return !!footer && footer.getBoundingClientRect().top < viewHeight() - 96;
    };
    const apply = () => setTucked(typing || footerUnder() || (down && scrollTop() > viewHeight() * 0.6));
    const check = () => {
      timer = 0;
      const y = scrollTop();
      if (Math.abs(y - last) > 12) { down = y > last; last = y; }
      apply();
    };
    const onScroll = (e: Event) => {
      if (!isRootScroll(e.target) || timer) return;
      timer = window.setTimeout(check, 80);
    };
    // A page that does not scroll (a short one, or the next route) is checked when its height changes.
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (!timer) timer = window.setTimeout(check, 80); }) : null;
    resize?.observe(document.body);
    const onFocus = () => {
      window.setTimeout(() => {
        const el = document.activeElement;
        typing = !!el && el instanceof Element && el.matches(TEXT_ENTRY);
        apply();
      }, 0);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onFocus);
    return () => {
      window.clearTimeout(timer);
      resize?.disconnect();
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onFocus);
    };
  }, []);
  return tucked;
}

export function WhatsAppFloat({ stickyCtaVisible = true, above }: { stickyCtaVisible?: boolean; above?: ReactNode }) {
  const { whatsapp_number, chrome } = useSiteSettings();
  const text = siteTexts(chrome, FLOAT_DEFAULTS);
  const [open, setOpen] = useState(false);
  const listId = useId();
  const tucked = useTucked() && !open;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!whatsapp_number) return null;
  // The column itself lets clicks through (a hidden «Volver arriba» keeps its place); its buttons take them.
  const wrap = `pointer-events-none fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-sticky ${stickyCtaVisible ? 'hidden md:flex' : 'flex'} flex-col items-end gap-2 transition-[opacity,transform] duration-300 motion-reduce:transition-none md:right-6 md:bottom-6 max-[767px]:[html[data-ficha-steps]_&]:hidden print:hidden ${
    // Tucked below the screen edge (below 1280 px only); a keyboard focus inside brings it back.
    tucked ? 'max-xl:translate-y-[calc(100%+2rem)] max-xl:opacity-0 max-xl:focus-within:translate-y-0 max-xl:focus-within:opacity-100' : ''
  }`;
  const item = 'flex min-h-[44px] items-center gap-2 rounded-sm bg-white px-4 text-sm font-semibold text-ink shadow-raised hover:bg-cream-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40';

  return (
    <div className={wrap} data-whatsapp-float="" data-tucked={tucked ? '' : undefined}>
      {open && (
        // A plain list of links (no role="menu": that promises arrow-key
        // navigation these links don't implement). Tab reaches them in order.
        <ul id={listId} aria-label="Contacto rápido" className="pointer-events-auto flex flex-col items-end gap-2">
          <li>
            <a href={waHref(whatsapp_number, text.wa_float)} target="_blank" rel="noopener noreferrer" className={item}
              onClick={() => { trackEvent(ConversionEvent.WhatsappCta, { context: 'burbuja_flotante' }); setOpen(false); }}>
              <WhatsAppIcon className="h-4 w-4 text-green-600" /> {text.float_whatsapp}
            </a>
          </li>
          <li>
            <Link to="/agendar-visita" className={item} onClick={() => setOpen(false)}>
              <CalendarCheck className="h-4 w-4 text-purple" aria-hidden="true" /> {text.float_visit}
            </Link>
          </li>
          <li>
            <a href={waHref(whatsapp_number, text.wa_password)} target="_blank" rel="noopener noreferrer" className={item} onClick={() => setOpen(false)}>
              <KeyRound className="h-4 w-4 text-coral" aria-hidden="true" /> {text.float_password}
            </a>
          </li>
        </ul>
      )}
      <div className="flex flex-col items-end gap-3">
        {!open && above}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={open ? 'Cerrar contacto rápido' : 'Contactar al colegio'}
          title="Contactar al colegio"
          className="pointer-events-auto flex h-12 w-12 items-center justify-center rounded-md bg-green-600 md:h-14 md:w-14 text-white shadow-green transition-transform hover:scale-105 hover:bg-green-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-500 focus-visible:ring-offset-2"
        >
          {open ? <X className="h-6 w-6" aria-hidden="true" /> : <WhatsAppIcon className="h-6 w-6" />}
        </button>
      </div>
    </div>
  );
}

export default WhatsAppFloat;
