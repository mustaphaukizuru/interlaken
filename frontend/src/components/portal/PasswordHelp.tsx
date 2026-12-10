import { MessageCircle, Mail, KeyRound } from 'lucide-react';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { waHref } from '@/lib/siteContact';
import { siteText } from '@/lib/siteChrome';
import { PASSWORD_REQUEST_MESSAGE } from '@/lib/passwordRequest';

/**
 * School policy (2026-08-22): families and students never reset their own
 * password. They ask the school (WhatsApp or email) and an admin sets a new
 * one from the portal; since 2026-11-24 that password is temporary and the
 * portal asks for their own at the next sign-in («Cree su contraseña»). This
 * block is the single place that explains it, used on the login page and in
 * "Mi información".
 */
export { PASSWORD_REQUEST_MESSAGE };

/** The inline line's words; the login page passes them (Contenido → Iniciar sesión). */
export interface PasswordInlineCopy { before: string; whatsapp: string; or: string; email: string; after: string }

interface Props {
  /** Compact inline variant for the login card; default is a full card body. */
  variant?: 'inline' | 'card';
  /** Email of the person asking, prefilled into the mail body when known. */
  email?: string;
  /** Inline variant copy (the login page passes the school's edited text). */
  copy?: PasswordInlineCopy;
}

export function PasswordHelp({ variant = 'card', email, copy }: Props) {
  const s = useSiteSettings();
  // The WhatsApp/e-mail request text is editable in Navegación → «Textos del sitio».
  const request = siteText(s.chrome, 'wa_password', PASSWORD_REQUEST_MESSAGE);
  const wa = s.whatsapp_number ? waHref(s.whatsapp_number, request) : null;
  const body = email ? `${request}\n\nCorreo de acceso: ${email}` : request;
  const mailto = `mailto:${s.contact_email}?subject=${encodeURIComponent('Solicitud de contraseña del portal')}&body=${encodeURIComponent(body)}`;

  if (variant === 'inline' && copy) {
    const c = copy;
    return (
      <p className="mt-3.5 text-balance text-center text-[12px] leading-relaxed text-subtle">
        {c.before}{' '}
        {wa && (
          <>
            <a href={wa} target="_blank" rel="noopener noreferrer" className="font-semibold text-purple hover:underline">{c.whatsapp}</a>
            {` ${c.or} `}
          </>
        )}
        <a href={mailto} className="font-semibold text-purple hover:underline">{c.email}</a>.
        {' '}{c.after}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <h2 className="flex items-center gap-2 font-head text-base font-semibold text-ink">
        <KeyRound className="h-4 w-4 text-purple" aria-hidden="true" /> Contraseña
      </h2>
      <p className="text-sm text-muted">
        La contraseña que le da el colegio es temporal: la primera vez que entra, el portal le
        pide crear la suya. Si la olvida, solicítela y un administrador le enviará una nueva
        por el mismo medio.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        {wa && (
          <a href={wa} target="_blank" rel="noopener noreferrer" className="btn-secondary min-h-[44px] justify-center text-sm">
            <MessageCircle className="h-4 w-4" aria-hidden="true" /> Solicitar por WhatsApp
          </a>
        )}
        <a href={mailto} className="btn-outline min-h-[44px] justify-center text-sm">
          <Mail className="h-4 w-4" aria-hidden="true" /> Solicitar por correo
        </a>
      </div>
    </div>
  );
}

export default PasswordHelp;
