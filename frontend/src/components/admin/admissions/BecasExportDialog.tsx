import { useState } from 'react';
import { FileSpreadsheet } from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { downloadBlob } from '@/services/api';
import { exportFilename } from '@/services/dataOps';
import { apiErrorMessage } from '@/lib/apiErrors';
import { casesApi, type BecasExportParams, type DiscountKind } from '@/hooks/queries/cases';
import { ChoiceGroup, SelectField } from './case/formKit';
import { KIND_OPTIONS } from './case/DiscountEditor';

type Fmt = BecasExportParams['fmt'];

/** The cycle families apply for and its neighbours («2027-2028»). */
function cycleOptions(now = new Date()) {
  const y = now.getFullYear();
  return [y + 1, y, y - 1, y - 2].map((s) => ({ value: `${s}-${s + 1}`, label: `${s}-${s + 1}` }));
}

const FORMATS: { value: Fmt; label: string; hint: string }[] = [
  { value: 'xlsx', label: 'Excel', hint: '.xlsx' },
  { value: 'pdf', label: 'PDF', hint: '.pdf' },
  { value: 'csv', label: 'CSV', hint: '.csv' },
];

/**
 * «Exportar becas y descuentos» (owner points B4, 2026-12-01): every beca and
 * descuento given, to whom, its value and duration and who authorised it.
 * Voided ones are included and marked. Each download is audited by the server.
 */
export function BecasExportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [ciclo, setCiclo] = useState('');
  const [tipo, setTipo] = useState<DiscountKind | ''>('');
  const [estado, setEstado] = useState<'' | 'vigente' | 'anulada'>('');
  const [desde, setDesde] = useState('');
  const [hasta, setHasta] = useState('');
  const [fmt, setFmt] = useState<Fmt>('xlsx');
  const [busy, setBusy] = useState(false);
  const badRange = !!desde && !!hasta && hasta < desde;

  const download = async () => {
    if (badRange) return;
    setBusy(true);
    const id = toast.loading('Generando el reporte…');
    try {
      const params: BecasExportParams = {
        fmt,
        ...(ciclo ? { ciclo } : {}),
        ...(tipo ? { tipo } : {}),
        ...(estado ? { estado } : {}),
        ...(desde ? { desde } : {}),
        ...(hasta ? { hasta } : {}),
      };
      const { data } = await casesApi.becasExport(params);
      downloadBlob(data, exportFilename('becas_y_descuentos', fmt));
      toast.success('Reporte listo.', { id });
      onClose();
    } catch (err) {
      toast.error(apiErrorMessage(err, 'No se pudo generar el reporte.'), { id });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Exportar becas y descuentos" maxWidth={520}>
      <div className="space-y-4">
        <p className="text-sm text-muted">
          Todas las becas y descuentos registrados: alumno, tipo, valor, duración y quién autorizó. Las anuladas aparecen marcadas.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField id="becas-ciclo" label="Ciclo" value={ciclo} onChange={(e) => setCiclo(e.target.value)}
            options={[{ value: '', label: 'Todos los ciclos' }, ...cycleOptions()]} />
          <SelectField id="becas-tipo" label="Tipo" value={tipo} onChange={(e) => setTipo(e.target.value as DiscountKind | '')}
            options={[{ value: '', label: 'Todos los tipos' }, ...KIND_OPTIONS]} />
          <SelectField id="becas-estado" label="Estado" value={estado} onChange={(e) => setEstado(e.target.value as '' | 'vigente' | 'anulada')}
            options={[{ value: '', label: 'Vigentes y anuladas' }, { value: 'vigente', label: 'Solo vigentes' }, { value: 'anulada', label: 'Solo anuladas' }]} />
          <div className="hidden sm:block" aria-hidden="true" />
          <Input id="becas-desde" type="date" label="Registradas desde" value={desde} onChange={(e) => setDesde(e.target.value)} optional />
          <Input id="becas-hasta" type="date" label="Hasta" value={hasta} onChange={(e) => setHasta(e.target.value)} optional
            error={badRange ? 'La fecha final debe ser igual o posterior a la inicial.' : undefined} />
        </div>
        <ChoiceGroup legend="Formato" name="becas-fmt" value={fmt} onChange={setFmt}
          options={FORMATS.map((f) => ({ value: f.value, label: f.label, hint: f.hint }))} />
      </div>
      <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
        <Button type="button" onClick={download} loading={busy} disabled={busy || badRange}>
          <FileSpreadsheet size={16} aria-hidden="true" /> Descargar
        </Button>
      </div>
    </Modal>
  );
}

export default BecasExportDialog;
