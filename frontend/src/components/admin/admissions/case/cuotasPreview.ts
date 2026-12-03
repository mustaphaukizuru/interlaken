import { useState } from 'react';
import toast from 'react-hot-toast';
import { api, downloadBlob } from '@/services/api';
import { cuotasPreviewPath, type CaseDetail } from '@/hooks/queries/cases';
import { fichaErrorMessage } from '@/hooks/queries/fichaExports';

/**
 * The staff preview of the level's «Cuotas» PDF (what «Enviar cuotas»
 * sends), opened in a new tab. C16: it lives beside «Enviar cuotas» in
 * Informes as its quieter companion, no longer as a second «Cuotas (PDF)»
 * button in the case header.
 */
export function useCuotasPreview(detail: Pick<CaseDetail, 'level'>) {
  const [busy, setBusy] = useState(false);
  const open = async () => {
    // Opened inside the tap: iPad Safari blocks a tab opened after an await.
    let win: Window | null;
    try { win = window.open('about:blank', '_blank'); } catch { win = null; }
    setBusy(true);
    try {
      const level = detail.level || 'todos';
      const res = await api.get<Blob>(cuotasPreviewPath(level), { responseType: 'blob' });
      if (win && !win.closed) {
        const url = URL.createObjectURL(res.data);
        win.location.href = url;
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } else {
        downloadBlob(res.data, `cuotas-${level}.pdf`);
      }
    } catch (e) {
      win?.close();
      toast.error(await fichaErrorMessage(e, 'No se pudieron generar las cuotas.'));
    } finally {
      setBusy(false);
    }
  };
  return { open, busy };
}
