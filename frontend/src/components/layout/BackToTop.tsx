import { useEffect, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { isRootScroll, scrollTop, scrollToY, viewHeight } from '@/lib/scrollRoot';

/**
 * «Volver arriba»: appears once the page has been scrolled about a screen and
 * a half, scrolls back to the top and gives the focus to the page title (so a
 * keyboard user is not left on a button that just disappeared). `className`
 * places it above whatever else floats at the bottom of each layout.
 * `inline`: it sits in another floating column (the public site's WhatsApp
 * button, WhatsAppFloat `above`) instead of being fixed on its own, so the two
 * keep their right edges on one line whatever their sizes.
 * `bar`: a square button inside the phone's bottom bar (PublicLayout), shown
 * only while it is useful, so nothing floats over the page above that bar.
 */
export function BackToTop({ className = '', inline = false, bar = false }: { className?: string; inline?: boolean; bar?: boolean }) {
  const [show, setShow] = useState(false);

  useEffect(() => {
    let timer = 0;
    const check = () => { timer = 0; setShow(scrollTop() > viewHeight() * 1.5); };
    const onScroll = (e: Event) => {
      if (!isRootScroll(e.target) || timer) return;
      timer = window.setTimeout(check, 100);
    };
    check();
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, []);

  const toTop = () => {
    scrollToY(0, true);
    const h1 = document.querySelector<HTMLElement>('#contenido h1');
    if (h1) {
      if (!h1.hasAttribute('tabindex')) h1.setAttribute('tabindex', '-1');
      h1.setAttribute('data-route-focus', '');
      h1.focus({ preventScroll: true });
    }
  };

  if (bar) {
    // In the bar: present only once the page is long enough to need it («Pagos» gives it the room).
    return show ? (
      <button
        type="button"
        onClick={toTop}
        aria-label="Volver arriba"
        title="Volver arriba"
        data-back-to-top=""
        className={`flex w-[52px] flex-shrink-0 items-center justify-center rounded-sm border border-line bg-white text-ink shadow-lg hover:bg-cream-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 print:hidden ${className}`}
      >
        <ArrowUp className="h-5 w-5" aria-hidden="true" />
      </button>
    ) : null;
  }

  return (
    <button
      type="button"
      onClick={toTop}
      aria-label="Volver arriba"
      title="Volver arriba"
      tabIndex={show ? 0 : -1}
      aria-hidden={show ? undefined : true}
      data-back-to-top=""
      className={`${inline ? '' : 'fixed z-sticky '}flex h-11 w-11 items-center justify-center rounded-md border border-line bg-white text-ink shadow-raised transition-[opacity,transform] duration-300 hover:bg-cream-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 motion-reduce:transition-none print:hidden ${
        show ? 'pointer-events-auto translate-y-0 opacity-100' : 'pointer-events-none translate-y-2 opacity-0'
      } ${className}`}
    >
      <ArrowUp className="h-5 w-5" aria-hidden="true" />
    </button>
  );
}

export default BackToTop;
