import { useState } from 'react';
import { ChevronDown, Download, FileDown, FileSpreadsheet, FileText } from 'lucide-react';
import toast from 'react-hot-toast';
import { Dropdown } from '@/components/ui/Dropdown';
import { downloadBlob } from '@/services/api';
import { EXPORT_FORMAT_LABEL, exportFilename, type ExportFormat } from '@/services/dataOps';
import { apiErrorMessage, isOverCap } from '@/lib/apiErrors';

type PortalFormat = Extract<ExportFormat, 'csv' | 'xlsx'>;

interface Props {
  /** Download the list the family is looking at (filters + ordering) in `fmt`. */
  fetch: (fmt: PortalFormat) => Promise<Blob>;
  /** `{prefix}_{YYYY-MM-DD}.{ext}`. */
  filenamePrefix: string;
  /** What is being downloaded, for the group's accessible name ("movimientos"). */
  what: string;
  /** Family documents offered before the files (the monthly statement). */
  extra?: DownloadExtra[];
  className?: string;
}

/** A document the menu also offers (the monthly statement), before the files. */
export interface DownloadExtra {
  label: string;
  hint?: string;
  run: () => Promise<void> | void;
}

const ICON: Record<PortalFormat, typeof FileDown> = { csv: FileDown, xlsx: FileSpreadsheet };

/**
 * With `responseType: 'blob'` an error body (the 413 "Acote los filtros…"
 * sentence) also arrives as a Blob; read it back into JSON so the shared
 * mapper can show the server's words.
 */
function blobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  // Older engines (and jsdom) without Blob#text.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function withJsonBody(err: unknown): Promise<unknown> {
  const res = (err as { response?: { data?: unknown } } | undefined)?.response;
  if (res && typeof Blob !== 'undefined' && res.data instanceof Blob) {
    try {
      return { ...(err as object), response: { ...res, data: JSON.parse(await blobText(res.data)) } };
    } catch {
      return err;
    }
  }
  return err;
}

/**
 * The family portal's «Descargar» menu (Data Ops Phase 9; one small menu since
 * the live check of 2026-12-02, D4, instead of CSV and Excel buttons up
 * front): Excel and CSV of the current, filtered and sorted history, after any
 * family document the page adds (`extra`, e.g. the monthly statement).
 * Deliberately not the admin `ExportMenu` (no selection, no PDF of the list:
 * the statement and the receipts are the family's printable documents), and
 * small enough to live in the portal page chunks without pulling admin
 * modules into them.
 */
export function PortalExportButtons({ fetch, filenamePrefix, what, extra = [], className = '' }: Props) {
  const [busy, setBusy] = useState<PortalFormat | 'extra' | null>(null);

  const run = async (fmt: PortalFormat) => {
    setBusy(fmt);
    const id = toast.loading(`Generando ${EXPORT_FORMAT_LABEL[fmt]}…`);
    try {
      downloadBlob(await fetch(fmt), exportFilename(filenamePrefix, fmt));
      toast.success('Archivo listo.', { id });
    } catch (raw) {
      const err = await withJsonBody(raw);
      toast.error(apiErrorMessage(err, `No se pudieron descargar los ${what}. Intente nuevamente.`), {
        id,
        duration: isOverCap(err) ? 8000 : undefined,
      });
    } finally {
      setBusy(null);
    }
  };

  const runExtra = async (x: DownloadExtra) => {
    setBusy('extra');
    try { await x.run(); } finally { setBusy(null); }
  };

  const item = 'flex min-h-[48px] w-full items-center gap-3 px-4 py-2 text-left text-sm text-ink transition-colors hover:bg-cream focus-visible:bg-cream focus-visible:outline-none disabled:opacity-60';
  return (
    <div className={`print:hidden ${className}`}>
      <Dropdown
        align="right"
        width={280}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            aria-haspopup="true"
            aria-busy={busy !== null}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-3 text-sm font-semibold text-purple transition-colors hover:bg-purple/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
          >
            <Download size={16} aria-hidden="true" /> Descargar
            <ChevronDown size={16} aria-hidden="true" className={`transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        )}
      >
        {({ close }) => (
          <div role="group" aria-label={`Descargar ${what}`} className="py-1.5">
            {extra.map((x) => (
              <button key={x.label} type="button" className={item} disabled={busy !== null}
                onClick={() => { close(); void runExtra(x); }}>
                <FileText size={16} aria-hidden="true" className="shrink-0 text-subtle" />
                <span className="min-w-0">
                  <span className="block font-medium">{x.label}</span>
                  {x.hint && <span className="block text-xs text-subtle">{x.hint}</span>}
                </span>
              </button>
            ))}
            {(['xlsx', 'csv'] as const).map((fmt) => {
              const Icon = ICON[fmt];
              return (
                <button
                  key={fmt}
                  type="button"
                  className={item}
                  onClick={() => { close(); void run(fmt); }}
                  disabled={busy !== null}
                  aria-label={`Descargar ${what} en ${EXPORT_FORMAT_LABEL[fmt]}`}
                >
                  <Icon size={16} aria-hidden="true" className="shrink-0 text-subtle" />
                  <span className="min-w-0">
                    <span className="block font-medium">{fmt === 'xlsx' ? 'Hoja de cálculo (Excel)' : 'Archivo CSV'}</span>
                    <span className="block text-xs text-subtle">{fmt === 'xlsx' ? 'La lista que está viendo' : 'La misma lista, para otros programas'}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </Dropdown>
    </div>
  );
}

export default PortalExportButtons;
