import { PageHeader } from '@/components/layout/PageHeader';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { IngresosReport } from '@/components/admin/IngresosReport';
import { useSearchParams } from 'react-router-dom';
import { ingresosApi } from '@/services/ingresos';
import { PERIOD_PRESETS, type PeriodPreset } from '@/lib/reportPeriod';

/**
 * /admin/ingresos: «Ingresos de cafetería» (owner 2026-11-27, Caja Part 2).
 * Money that came into the wallets, by day and channel: portal card
 * payments, the front desk (cash, card, payment link, transfer) and the
 * cafetería POS. Each top-up is counted once (backend
 * `apps/cafeteria/ingresos.py`). Owner 2026-12-01 (D2): presets «Hoy» to «Mes
 * anterior» and a printed version on Letter.
 */
export default function AdminIngresos() {
  // «?periodo=mes» from the Inicio and Analítica «Ingresos este mes» cards (A14).
  const asked = useSearchParams()[0].get('periodo');
  const initialPreset = PERIOD_PRESETS.find((p) => p.value === asked)?.value as PeriodPreset | undefined;
  return (
    <>
      <div data-print="hide">
        <PageHeader
          title="Ingresos de cafetería"
          subtitle="Dinero que entró a los saldos, por día y por canal: portal, recepción y caja de cafetería. Cada recarga se cuenta una sola vez."
        />
      </div>
      <IngresosReport
        title="Ingresos de cafetería"
        queryKey={['cafeteria', 'ingresos']}
        initialPreset={initialPreset}
        load={async (period) => (await ingresosApi.report(period)).data}
        actions={(period) => (
          <ExportMenu
            filenamePrefix="ingresos_cafeteria"
            fetch={async (fmt) => (await ingresosApi.export({ ...period, fmt })).data}
            formats={['xlsx', 'pdf', 'csv']}
          />
        )}
      />
    </>
  );
}
