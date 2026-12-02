import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardCopy, Lock, Mail, MessageCircle, RotateCcw, Users } from 'lucide-react';
import toast from 'react-hot-toast';
import { clsx } from 'clsx';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/admin/CopyButton';
import { apiErrorCode, apiErrorMessage, apiFieldErrors } from '@/lib/apiErrors';
import { fmtDay, fmtDayTime } from '@/lib/caseStages';
import {
  casesApi, useCaseDraft, useCaseSideWrite,
  type CaseAction, type CaseDetail, type CaseDraft, type CopyOption, type SendInput, type SendResult,
} from '@/hooks/queries/cases';
import { useSingleFlight } from '@/hooks/useSingleFlight';

type Channel = 'email' | 'whatsapp' | 'copy';

interface ActionCopy {
  title: string;
  intro: string;
  /** The action shares a link (copy offers «Copiar liga»); else the message is copied. */
  hasLink: boolean;
  lastSent: (c: CaseDetail) => string | null;
}

export const ACTION_COPY: Record<CaseAction, ActionCopy> = {
  'send-costs': {
    title: 'Enviar cuotas',
    intro: 'Las cuotas del nivel en PDF. Por correo van adjuntas; por WhatsApp o copiadas, como liga.',
    hasLink: true,
    lastSent: (c) => c.informes.costs_sent_at,
  },
  'send-visit-link': {
    title: 'Enviar liga de visita',
    intro: 'Una liga personal para que la familia elija el día de su visita guiada. La visita que agende se suma a este expediente.',
    hasLink: true,
    lastSent: (c) => c.informes.visit_link_sent_at,
  },
  'send-ficha-link': {
    title: 'Enviar ficha de inscripción',
    intro: 'La liga personal a la ficha de inscripción, para la familia que decidió inscribirse después de la visita. Cada envío genera una liga nueva y la anterior deja de servir.',
    hasLink: true,
    lastSent: (c) => c.ficha_link.sent_at,
  },
  'send-documents-link': {
    title: 'Enviar liga para subir documentos',
    intro: 'Una liga personal de un solo uso a la página de documentos de la familia, con la lista de lo que falta. Cada envío genera una liga nueva y la anterior deja de servir.',
    hasLink: true,
    lastSent: () => null,
  },
  'send-exam-date': {
    title: 'Enviar fecha del examen',
    intro: 'El día y la hora del examen de admisión, con la fecha de entrega de resultados si ya la tiene.',
    hasLink: false,
    lastSent: (c) => c.examen.date_sent_at,
  },
  'send-exam-result': {
    title: 'Enviar resultado del examen',
    intro: 'El resultado que registró en el expediente. Si es «Aceptado», recuerda el pago de inscripción en 15 días y lleva el botón «Subir documentación» con la liga personal de la familia.',
    hasLink: false,
    lastSent: (c) => c.examen.result_sent_at,
  },
};

/** «Aceptado» while the family has not sent its ficha yet: the result carries its link. */
const RESULT_WITH_FICHA: ActionCopy = {
  title: 'Enviar resultado y ficha',
  intro: 'El resultado «Aceptado» y la liga personal a la ficha de inscripción, que la familia todavía no envía, en un solo mensaje. La liga vence a los 14 días; cada envío genera una nueva.',
  // Copied, the whole message travels (it already carries the link).
  hasLink: false,
  lastSent: (c) => c.examen.result_sent_at,
};

/** The words of `action` for this case (an «Aceptado» result carries a ficha not sent yet). */
export function actionCopy(action: CaseAction, detail: CaseDetail): ActionCopy {
  const fichaPending = !detail.ficha || detail.ficha.status === 'draft';
  if (action === 'send-exam-result' && detail.examen.result === 'aceptado' && detail.ficha_link.allowed && fichaPending) {
    return RESULT_WITH_FICHA;
  }
  return ACTION_COPY[action];
}

/** Refusals that mean «not yet» (the reason is shown and the send stays off). */
const NOT_YET = new Set(['not_ready', 'ficha_pending', 'no_ficha']);

/** How a link the app makes at send time reads in the preview. */
const LINK_WORDS: Record<string, string> = { '{liga}': '[liga personal]', '{vence}': '[fecha de vencimiento]' };

/** The message as the family will read it (the link known, or a marker for the one made at send time). */
export function previewText(text: string, link: string): string {
  return text.replace(/\{liga\}|\{vence\}/g, (m) => (m === '{liga}' && link ? link : LINK_WORDS[m]));
}

const OPTION = 'flex min-h-[56px] cursor-pointer items-start gap-3 rounded-md border px-3.5 py-3 text-sm transition focus-within:ring-2 focus-within:ring-purple/40';

/** Opens a tab inside the click (iPad Safari blocks a window opened after an await). */
function openBlankTab(): Window | null {
  try { return window.open('about:blank', '_blank'); } catch { return null; }
}

function sendTo(win: Window | null, url: string) {
  if (win && !win.closed) {
    try { win.opener = null; } catch { /* cross-origin once navigated */ }
    win.location.href = url;
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/**
 * «Enviar…» for every Expediente action: by email (the school's branded
 * message, the costs PDF attached), by WhatsApp (the text ready in a new tab)
 * or copying the link or the text to paste anywhere. Shows when it was last
 * sent.
 *
 * Owner points 2026-12-01: the message for this family is shown and may be
 * edited before it goes out (B6: for this family only, the template stays);
 * the cuotas and visit links can be copied right away (B11); the «Aceptado»
 * result may send an internal copy to the school (B8). The ficha de
 * inscripción is private: until the family decided to enrol it is refused
 * with the reason; there is no override.
 */
export function SendDialog({ open, onClose, action, detail }: {
  open: boolean;
  onClose: () => void;
  action: CaseAction | null;
  detail: CaseDetail;
}) {
  const title = action ? actionCopy(action, detail).title : '';
  return (
    <Modal open={open && !!action} onClose={onClose} title={title} maxWidth={600}>
      {action && <SendBody key={action} action={action} detail={detail} onClose={onClose} />}
    </Modal>
  );
}

function SendBody({ action, detail, onClose }: { action: CaseAction; detail: CaseDetail; onClose: () => void }) {
  const copy = actionCopy(action, detail);
  const hasEmail = !!detail.parent_email;
  const [channel, setChannel] = useState<Channel>(hasEmail ? 'email' : 'whatsapp');
  const [error, setError] = useState<{ message: string; code?: string; field?: 'text' | 'copy_to' } | null>(null);
  const [result, setResult] = useState<(SendResult & { requested: Channel; copied?: boolean }) | null>(null);
  const [edits, setEdits] = useState<string | null>(null);
  const doneRef = useRef<HTMLHeadingElement>(null);
  // Each send is an email or a new link (the previous one stops working): one at a time.
  const once = useSingleFlight();

  // The ficha before the family decided to enrol: refused, with the reason.
  const fichaGate = action === 'send-ficha-link' ? detail.ficha_link : null;
  const gateClosed = !!fichaGate && !fichaGate.allowed;
  const draft = useCaseDraft(detail.id, action, !gateClosed);
  const draftCode = draft.isError ? apiErrorCode(draft.error) : undefined;
  // The server has the last word: a 409 «not yet» (the page was stale) shows the same notice.
  const tooEarly = (!!error?.code && NOT_YET.has(error.code)) || (!!draftCode && NOT_YET.has(draftCode));
  const blocked = gateClosed || tooEarly;
  const notYetReason = gateClosed
    ? fichaGate?.reason
    : error?.code && NOT_YET.has(error.code) ? error.message : draft.isError ? apiErrorMessage(draft.error, '') : '';

  // B8: the internal copy, for an «Aceptado» result only.
  const options: CopyOption[] = action === 'send-exam-result' && detail.examen.result === 'aceptado'
    ? detail.internal_copy_options ?? [] : [];
  const [copyTo, setCopyTo] = useState<string[]>(() => options.filter((o) => o.preselected).map((o) => o.email));

  const send = useCaseSideWrite(detail.id, (vars: SendInput) =>
    casesApi.action(detail.id, action, vars).then((r) => r.data));

  useEffect(() => {
    if (result) doneRef.current?.focus();
  }, [result]);

  const base = draft.data?.text ?? '';
  const text = edits ?? base;
  const edited = edits !== null && edits.trim() !== base.trim();

  const body = (ch: 'email' | 'whatsapp'): SendInput => ({
    channel: ch,
    ...(edited ? { text } : {}),
    ...(options.length && copyTo.length ? { copy_to: copyTo } : {}),
  });

  const fail = (e: unknown) => {
    const code = apiErrorCode(e);
    const fields = apiFieldErrors(e);
    const field = fields.text ? 'text' : fields.copy_to ? 'copy_to' : undefined;
    setError({
      message: fields.channel || fields.text || fields.copy_to || apiErrorMessage(e, 'No se pudo enviar.'),
      code, field,
    });
  };

  const submit = async () => {
    setError(null);
    const win = channel === 'whatsapp' ? openBlankTab() : null;
    try {
      const res = await send.mutateAsync(body(channel === 'email' ? 'email' : 'whatsapp'));
      let copied: boolean | undefined;
      if (channel === 'email') {
        if (res.sent) toast.success(`Enviado por correo a ${res.sent_to}.`);
        else toast.error('El correo no salió. Use WhatsApp.');
      } else if (channel === 'whatsapp') {
        if (res.whatsapp_url) sendTo(win, res.whatsapp_url);
        else {
          win?.close();
          toast.error('Sin celular de 10 dígitos. Copie el mensaje.');
        }
      } else {
        copied = await copyText(copy.hasLink && res.link ? res.link : res.whatsapp_text);
        if (copied) toast.success(copy.hasLink && res.link ? 'Liga copiada.' : 'Mensaje copiado.');
      }
      if (res.copy_sent_to?.length) toast.success(`Copia interna enviada a ${res.copy_sent_to.join(', ')}.`);
      setResult({ ...res, requested: channel, copied });
    } catch (e) {
      win?.close();
      fail(e);
    }
  };

  /** B11: copy the link shown before choosing a channel (inside the tap), then register the send. */
  const copyLinkNow = async (link: string) => {
    setError(null);
    const copied = await copyText(link);
    try {
      const res = await send.mutateAsync(body('whatsapp'));
      if (copied) toast.success('Liga copiada.');
      setResult({ ...res, requested: 'copy', copied });
    } catch (e) {
      fail(e);
    }
  };

  if (result) return <SendDone headingRef={doneRef} result={result} hasLink={copy.hasLink} onClose={onClose} />;

  const last = copy.lastSent(detail);
  const knownLink = copy.hasLink ? draft.data?.link ?? '' : '';
  return (
    <form
      className="space-y-4"
      noValidate
      onSubmit={(e) => { e.preventDefault(); once(submit); }}
    >
      <p className="text-sm text-muted">{copy.intro}</p>
      {last && <p className="text-xs text-subtle">Último envío: {fmtDayTime(last)}</p>}

      {(fichaGate || blocked) && (
        <div className={clsx('rounded-md px-3 py-2.5 text-sm', blocked ? 'bg-amber/10 text-ink' : 'bg-cream text-muted')}>
          {blocked ? (
            <p className="flex items-start gap-2" role="status" aria-live="polite">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
              <span>{notYetReason}</span>
            </p>
          ) : (
            <p>Cada liga nueva vence a los 14 días{detail.ficha?.invite_expires_at ? `; la que tiene la familia vence el ${fmtDay(detail.ficha.invite_expires_at)}` : ''}.</p>
          )}
        </div>
      )}

      {!blocked && (
        <MessageEditor
          draft={draft.data}
          loading={draft.isLoading}
          failed={draft.isError}
          text={text}
          edited={edited}
          link={knownLink}
          error={error?.field === 'text' ? error.message : ''}
          onChange={(v) => { setEdits(v); if (error?.field === 'text') setError(null); }}
          onReset={() => { setEdits(null); if (error?.field === 'text') setError(null); }}
        />
      )}

      {!blocked && knownLink && (
        <div className="space-y-1">
          <p className="label">Liga para la familia</p>
          <div className="flex items-center gap-2 rounded-md bg-cream-2 px-3 py-2">
            <span className="min-w-0 flex-1 break-all text-xs text-ink" data-testid="send-link">{knownLink}</span>
            <Button type="button" size="sm" variant="secondary" disabled={send.isPending}
              aria-label="Copiar la liga y registrar el envío" onClick={() => once(() => copyLinkNow(knownLink))}>
              <ClipboardCopy size={15} aria-hidden="true" /> Copiar
            </Button>
          </div>
          <p className="text-xs text-subtle">Copiarla la registra como enviada, igual que «Copiar liga».</p>
        </div>
      )}

      <fieldset>
        <legend className="label">¿Cómo la envía?</legend>
        <div className="grid gap-2">
          <ChannelOption value="email" current={channel} onPick={setChannel} disabled={!hasEmail} icon={Mail} title="Por correo"
            hint={hasEmail ? detail.parent_email : 'El expediente no tiene correo. Agréguelo en Informes.'} />
          <ChannelOption value="whatsapp" current={channel} onPick={setChannel} icon={MessageCircle} title="Por WhatsApp"
            hint={`Se abre WhatsApp con el mensaje listo${detail.parent_phone ? ` para ${detail.parent_phone}` : ''}.`} />
          <ChannelOption value="copy" current={channel} onPick={setChannel} icon={ClipboardCopy} title={copy.hasLink ? 'Copiar liga' : 'Copiar mensaje'}
            hint={copy.hasLink ? 'Para pegarla en otro medio. Se registra como enviada.' : 'Para pegarlo en otro medio. Se registra como enviado.'} />
        </div>
      </fieldset>

      {action === 'send-exam-result' && detail.examen.result === 'aceptado' && (
        <InternalCopy options={options} chosen={copyTo} onChange={(next) => { setCopyTo(next); if (error?.field === 'copy_to') setError(null); }}
          error={error?.field === 'copy_to' ? error.message : ''} />
      )}

      {error && !tooEarly && !error.field && (
        <div role="alert" className="flex items-start gap-2 rounded-md bg-coral-50 px-3 py-2.5 text-sm text-coral-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error.message}</span>
        </div>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
        <Button type="submit" loading={send.isPending} disabled={blocked}>
          {channel === 'email' ? 'Enviar por correo' : channel === 'whatsapp' ? 'Abrir WhatsApp' : copy.hasLink ? 'Copiar liga' : 'Copiar mensaje'}
        </Button>
      </div>
    </form>
  );
}

/**
 * B6: the message for this family, editable for this send only, with a
 * character counter, «Restablecer» and how the family will read it. The links
 * stay the app's: `{liga}` is filled in when the message goes out.
 */
function MessageEditor({ draft, loading, failed, text, edited, link, error, onChange, onReset }: {
  draft: CaseDraft | undefined; loading: boolean; failed: boolean; text: string; edited: boolean; link: string;
  error: string; onChange: (v: string) => void; onReset: () => void;
}) {
  const id = useId();
  if (loading) return <div className="skeleton h-28 rounded-md" role="status" aria-label="Cargando el mensaje" />;
  if (failed || !draft) {
    return <p className="rounded-md bg-cream px-3 py-2.5 text-xs text-muted">No se pudo cargar el mensaje para editarlo. Si lo envía, sale el texto de la plantilla.</p>;
  }
  const max = draft.max_length;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <label htmlFor={`${id}-text`} className="label mb-0">Mensaje para esta familia</label>
        {edited && (
          <Button type="button" size="sm" variant="ghost" onClick={onReset}>
            <RotateCcw size={14} aria-hidden="true" /> Restablecer
          </Button>
        )}
      </div>
      <textarea
        id={`${id}-text`}
        className="input-field min-h-[150px] text-sm"
        value={text}
        maxLength={max}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint ${id}-count${error ? ` ${id}-error` : ''}`}
      />
      <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
        <p id={`${id}-hint`} className="min-w-0 flex-1 text-subtle">
          Los cambios valen solo para este envío; la plantilla de Ajustes no cambia.
          {draft.link_kind ? ' {liga} es la liga personal que la plataforma genera al enviar: si la quita, se agrega al final.' : ''}
        </p>
        <p id={`${id}-count`} className={clsx('tabular-nums', text.length > max * 0.9 ? 'text-amber' : 'text-subtle')}>
          {text.length.toLocaleString('es-MX')} / {max.toLocaleString('es-MX')} caracteres
        </p>
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-coral-600">{error}</p>}
      <details className="rounded-md border border-line">
        <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-purple">Vista previa{edited ? ' (con sus cambios)' : ''}</summary>
        <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words border-t border-line bg-cream-2 p-3 font-sans text-sm text-ink" data-testid="send-preview">
          {previewText(text, link)}
        </pre>
      </details>
    </div>
  );
}

/** B8: «Enviar copia a», the school addresses of Ajustes (an internal notice, never a family link). */
function InternalCopy({ options, chosen, onChange, error }: {
  options: CopyOption[]; chosen: string[]; onChange: (next: string[]) => void; error: string;
}) {
  if (!options.length) {
    return (
      <p className="flex items-start gap-2 text-xs text-subtle">
        <Users className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Para avisar a las secciones del colegio, agregue sus correos en Ajustes › «Avisos de nuevos inscritos».
      </p>
    );
  }
  const toggle = (email: string, on: boolean) => onChange(on ? [...chosen, email] : chosen.filter((e) => e !== email));
  return (
    <fieldset className="space-y-1.5 rounded-md border border-line p-3">
      <legend className="px-1 text-sm font-semibold text-ink">Enviar copia a (aviso interno)</legend>
      <p className="text-xs text-subtle">Un aviso interno con el alumno, el grado y el ciclo. Nunca lleva ligas ni datos de contacto de la familia.</p>
      <ul className="grid gap-1 sm:grid-cols-2">
        {options.map((o) => (
          <li key={o.email}>
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm text-ink">
              <input type="checkbox" className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40"
                checked={chosen.includes(o.email)} onChange={(e) => toggle(o.email, e.target.checked)} />
              <span className="min-w-0 break-all">
                {o.email}
                <span className="block text-xs text-subtle">{o.group_label}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="text-xs text-coral-600">{error}</p>}
    </fieldset>
  );
}

/** One way of sending, as a large tap target (radio inside its label). */
function ChannelOption({ value, current, onPick, disabled, icon: Icon, title, hint }: {
  value: Channel; current: Channel; onPick: (c: Channel) => void; disabled?: boolean;
  icon: typeof Mail; title: string; hint: string;
}) {
  const checked = current === value;
  return (
    <label className={clsx(OPTION, checked ? 'border-purple bg-purple/5' : 'border-line', disabled && 'cursor-not-allowed opacity-60')}>
      <input type="radio" name="channel" value={value} className="mt-1" checked={checked} disabled={disabled} onChange={() => onPick(value)} />
      <span className="min-w-0 font-semibold text-ink">
        <Icon size={16} className="mr-1.5 inline align-[-3px]" aria-hidden="true" />{title}
        <span className="block break-words text-xs font-normal text-muted">{hint}</span>
      </span>
    </label>
  );
}

function SendDone({ headingRef, result, hasLink, onClose }: {
  headingRef: React.Ref<HTMLHeadingElement>;
  result: SendResult & { requested: Channel; copied?: boolean };
  hasLink: boolean;
  onClose: () => void;
}) {
  const emailed = result.requested === 'email' && result.sent;
  const emailFailed = result.requested === 'email' && !result.sent;
  const copyValue = hasLink && result.link ? result.link : result.whatsapp_text;
  return (
    <div className="space-y-4" role="status" aria-live="polite">
      <h4 ref={headingRef} tabIndex={-1} className={clsx('flex items-center gap-2 font-semibold focus:outline-none', emailFailed ? 'text-coral-700' : 'text-green-700')}>
        {emailFailed ? <AlertTriangle size={18} aria-hidden="true" /> : <CheckCircle2 size={18} aria-hidden="true" />}
        {emailed
          ? `Enviado por correo a ${result.sent_to}`
          : emailFailed
            ? 'El correo no salió'
            : result.requested === 'whatsapp'
              ? 'Mensaje listo en WhatsApp'
              : result.copied ? (hasLink ? 'Liga copiada' : 'Mensaje copiado') : 'Copie el texto'}
      </h4>
      {result.sent_at && <p className="text-xs text-subtle">Registrado como enviado el {fmtDayTime(result.sent_at)}{result.edited ? ', con el texto que usted editó' : ''}.</p>}
      {emailFailed && <p className="text-sm text-muted">Revise el correo del expediente o envíe este mensaje por WhatsApp.</p>}
      {result.expires_at && <p className="text-sm text-muted">La liga vence el {fmtDay(result.expires_at)}.</p>}
      {!!result.copy_sent_to?.length && <p className="text-sm text-muted">Copia interna enviada a {result.copy_sent_to.join(', ')}.</p>}

      {!emailed && (
        <div className="space-y-2">
          <div className="relative">
            <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-cream-2 p-3 pr-10 font-sans text-sm text-ink">{result.whatsapp_text}</pre>
            <CopyButton value={result.whatsapp_text} label="el mensaje" className="absolute right-2 top-2" />
          </div>
          {hasLink && result.link && (
            <p className="flex items-center gap-1 break-all text-xs text-muted">
              <span className="min-w-0">{result.link}</span>
              <CopyButton value={result.link} label="la liga" />
            </p>
          )}
        </div>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {!emailed && result.whatsapp_url && (
          <a href={result.whatsapp_url} target="_blank" rel="noopener noreferrer" className="btn-outline inline-flex min-h-[44px] items-center justify-center gap-2 text-sm">
            <MessageCircle size={16} aria-hidden="true" /> Abrir WhatsApp
          </a>
        )}
        {result.requested === 'copy' && !result.copied && (
          <Button type="button" variant="secondary" onClick={() => void copyText(copyValue).then((ok) => ok && toast.success('Copiado'))}>
            <ClipboardCopy size={16} aria-hidden="true" /> {hasLink ? 'Copiar liga' : 'Copiar mensaje'}
          </Button>
        )}
        <Button type="button" onClick={onClose}>Listo</Button>
      </div>
    </div>
  );
}

export default SendDialog;
