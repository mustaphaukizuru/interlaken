import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronDown, History, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { PageHeader } from '@/components/layout/PageHeader';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { SearchInput } from '@/components/admin/SearchInput';
import { Modal } from '@/components/ui/Modal';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useAuditExport, useAuditList, type AuditListParams } from '@/hooks/queries/audit';
import { auditObjectLink, splitChanges } from '@/lib/auditDiff';
import {
  ACTION_LABEL, ACTION_VARIANT, OBJECT_TYPE_OPTIONS, actionLabel, actorLabel, auditValueText, changesSummary,
  contextLabel, fieldLabel, objectRef, objectTypeLabel,
} from '@/components/admin/auditLabels';
import type { AuditLogEntry } from '@/types';

const ACTION_OPTIONS = Object.entries(ACTION_LABEL).map(([value, label]) => ({ value, label }));

/**
 * /admin/auditoria — read-only viewer over the append-only AuditLog
 * (money movements, wallet, datos de alumnos, roles). Reference page of the
 * Data Ops UI foundation: FilterBar + DataTable v2 (column controls, resizable)
 * + ExportMenu v2 through the hooks layer. Every filter lives in the URL.
 */
const COLUMNS: Column<AuditLogEntry>[] = [
  {
    id: 'date', header: 'Fecha', sortKey: 'date', hideable: false, minWidth: 150, className: 'whitespace-nowrap text-muted', card: 'meta',
    cell: (e) => format(new Date(e.created_at), 'd MMM yyyy, HH:mm', { locale: es }),
  },
  {
    // C6: automated rows («system», «system:<job>») read «Sistema».
    id: 'actor', header: 'Usuario', sortKey: 'actor', minWidth: 120, className: 'text-muted', card: 'meta', cardCell: (e) => actorLabel(e.actor_label),
    cell: (e) => <span className="block max-w-[180px] truncate" title={actorLabel(e.actor_label)}>{actorLabel(e.actor_label)}</span>,
  },
  {
    // On a phone what happened is the card's name, in plain words (the colour of
    // a status is for a status), then where.
    id: 'action', header: 'Acción', sortKey: 'action', minWidth: 140, card: 'title',
    cardCell: (e) => [actionLabel(e.action, e.action_display), contextLabel(e.context)].filter(Boolean).join(' · '),
    cell: (e) => {
      const where = contextLabel(e.context);
      return (
        // One line from xl, where there is room: now that «Detalle» takes the spare
        // width, a wrapping action made every row two lines tall.
        <div className="flex flex-wrap items-center gap-1 xl:flex-nowrap xl:whitespace-nowrap">
          <Badge variant={ACTION_VARIANT[e.action] ?? 'neutral'}>
            {actionLabel(e.action, e.action_display)}
          </Badge>
          {where && <span className="text-xs text-subtle">{where}</span>}
        </div>
      );
    },
  },
  {
    id: 'context', header: 'Contexto técnico', sortKey: 'context', minWidth: 140, defaultHidden: true, className: 'font-mono text-xs text-subtle',
    cell: (e) => e.context || '—',
  },
  {
    // «Movimiento de cafetería #123», not «cafeteria.cafeteriatransaction#123».
    id: 'object', priority: 'low', header: 'Registro', sortKey: 'object', minWidth: 160, className: 'text-ink', card: 'detail', cardCell: (e) => objectRef(e.object_type, e.object_id),
    cell: (e) => <span className="block max-w-[220px] truncate" title={objectRef(e.object_type, e.object_id)}>{objectRef(e.object_type, e.object_id)}</span>,
  },
  {
    // On a phone the detail wraps to three lines: it was cut at 119 px, and it is the entry's only content.
    // It takes the width the other columns leave and is cut there (`w-full max-w-0`):
    // a fixed 448 px made the table 277 px wider than a tablet in portrait.
    id: 'detail', header: 'Detalle', minWidth: 200, className: 'w-full max-w-0 text-muted', card: 'detail', cardLabel: '',
    cardCell: (e) => (changesSummary(e.changes) ? <span className="line-clamp-3 text-muted">{changesSummary(e.changes)}</span> : null),
    cell: (e) => <span className="block truncate" title={changesSummary(e.changes)}>{changesSummary(e.changes)}</span>,
  },
];

/** The technical filters (context, record type, id) stay one click away, not in the first row. */
function MoreFilters({ objectType }: { objectType: string }) {
  const { get, set } = useUrlFilters();
  const panelId = useId();
  const active = ['contexto', 'objeto', 'id'].filter((k) => get(k)).length;
  const [open, setOpen] = useState(active > 0);
  // A type not in the short list (e.g. from «Historial de este objeto») stays selectable.
  const typeOptions = objectType && !OBJECT_TYPE_OPTIONS.some((o) => o.value === objectType)
    ? [...OBJECT_TYPE_OPTIONS, { value: objectType, label: objectTypeLabel(objectType) }]
    : OBJECT_TYPE_OPTIONS;
  return (
    <>
      <button
        type="button"
        className="btn-outline min-h-[44px] text-sm"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={15} aria-hidden="true" />
        Más filtros{active ? ` (${active})` : ''}
        <ChevronDown size={15} aria-hidden="true" className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div id={panelId} className="grid w-full basis-full gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem]">
          <SearchInput paramKey="contexto" placeholder="Contexto técnico (p. ej. cafeteria.adjust)…" label="Filtrar por contexto" />
          <select
            className="input-field"
            aria-label="Filtrar por tipo de registro"
            value={objectType}
            onChange={(e) => set({ objeto: e.target.value || null, page: null })}
          >
            <option value="">Todos los tipos de registro</option>
            {typeOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <SearchInput paramKey="id" placeholder="Número" label="Filtrar por número de registro" />
        </div>
      )}
    </>
  );
}

export default function AdminAudit() {
  const { get, set } = useUrlFilters();
  const actor = get('actor');
  const action = get('accion');
  const from = get('desde');
  const to = get('hasta');
  const context = get('contexto');
  const objectType = get('objeto');
  const objectId = get('id');
  const [page, setPage] = useUrlPage();
  const [open, setOpen] = useState<AuditLogEntry | null>(null);
  const sort = parseSort(get('orden'));
  // Sorting is a filter like any other: it belongs in the URL so a sorted view
  // can be shared and survives a reload.
  const onSort = (next: SortState) => set({ orden: serializeSort(next), page: null });

  const filters: Omit<AuditListParams, 'page'> = {
    actor: actor || undefined,
    action: action || undefined,
    from: from || undefined,
    to: to || undefined,
    ordering: serializeSort(sort) || undefined,
  };
  // Only sent when set, so the plain view keeps its original request shape.
  if (context) filters.context = context;
  if (objectType) filters.object_type = objectType;
  if (objectId) filters.object_id = objectId;
  const { data, isLoading, isError, refetch } = useAuditList({ page, ...filters });
  const exportAudit = useAuditExport();

  const rows = data?.results;
  const count = data?.count ?? 0;
  const anyFilter = !!(actor || action || from || to || context || objectType || objectId);
  const extraChips = [
    context && { key: 'contexto', label: `Contexto: “${context}”`, onClear: () => set({ contexto: null, page: null }) },
    objectType && { key: 'objeto', label: `Registro: ${objectTypeLabel(objectType)}`, onClear: () => set({ objeto: null, page: null }) },
    objectId && { key: 'id', label: `Número: ${objectId}`, onClear: () => set({ id: null, page: null }) },
  ].filter(Boolean) as { key: string; label: string; onClear: () => void }[];
  const showHistory = (e: AuditLogEntry) => {
    setOpen(null);
    set({ objeto: e.object_type, id: e.object_id, page: null });
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Auditoría"
        subtitle="Registro inmutable de acciones sensibles: dinero, saldos, datos de alumnos y roles."
        secondary={(
          <ExportMenu
            filenamePrefix="auditoria"
            fetch={(fmt) => exportAudit.mutateAsync({ ...filters, fmt })}
          />
        )}
      />

      {/* C6: how many rows match, like every other console list. */}
      <Card className="card--flush-phone">
        <DataTable<AuditLogEntry>
          tableId="audit"
          columns={COLUMNS}
          rows={rows}
          rowKey={(e) => e.id}
          rowLabel={(e) => `registro ${e.id}`}
          caption="Registro de auditoría"
          sort={sort}
          onSort={onSort}
          page={page}
          count={count}
          onPage={setPage}
          itemLabel="registros"
          isLoading={isLoading}
          isError={isError}
          onRetry={() => refetch()}
          columnControls
          resizable
          onRowClick={setOpen}
          toolbar={(
            <FilterBar
              search={{ paramKey: 'actor', placeholder: 'Buscar por usuario (correo)…', label: 'Buscar por usuario', chipLabel: 'Usuario' }}
              tabs={{ paramKey: 'accion', options: ACTION_OPTIONS, allLabel: 'Todas', label: 'Filtrar por acción' }}
              dateRange={{ idPrefix: 'auditoria' }}
              extraChips={extraChips}
            >
              <MoreFilters objectType={objectType} />
            </FilterBar>
          )}
          empty={{
            icon: ShieldCheck,
            title: anyFilter ? 'Sin resultados' : 'Sin registros de auditoría',
            description: anyFilter
              ? 'Ningún registro coincide con los filtros.'
              : 'Las acciones sensibles aparecerán aquí conforme ocurran.',
          }}
        />
      </Card>
      <AuditEntryDrawer entry={open} onClose={() => setOpen(null)} onHistory={showHistory} />
    </div>
  );
}

/** Row detail (BACKLOG P4-8): who/when/what, the before/after diff of `changes`, and links. */
function AuditEntryDrawer({ entry, onClose, onHistory }: { entry: AuditLogEntry | null; onClose: () => void; onHistory: (e: AuditLogEntry) => void }) {
  const { diff, details } = splitChanges(entry?.changes, auditValueText);
  const link = entry ? auditObjectLink(entry.object_type, entry.object_id) : null;
  return (
    <Modal open={!!entry} onClose={onClose} title={entry ? `Registro #${entry.id}` : ''} maxWidth={640}>
      {entry && (
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5">
            <dt className="text-subtle">Fecha</dt>
            <dd className="text-ink">{format(new Date(entry.created_at), "d 'de' MMMM yyyy, HH:mm:ss", { locale: es })}</dd>
            <dt className="text-subtle">Usuario</dt>
            <dd className="break-all text-ink">{actorLabel(entry.actor_label)}</dd>
            <dt className="text-subtle">Acción</dt>
            <dd><Badge variant={ACTION_VARIANT[entry.action] ?? 'neutral'}>{actionLabel(entry.action, entry.action_display)}</Badge></dd>
            <dt className="text-subtle">Contexto</dt>
            <dd className="break-words text-ink">{contextLabel(entry.context) || '—'}</dd>
            <dt className="text-subtle">Registro</dt>
            <dd className="break-words text-ink">{objectRef(entry.object_type, entry.object_id)}</dd>
            {/* The codes, for support: what the export and the API filters use. */}
            <dt className="text-subtle">Código técnico</dt>
            <dd className="break-all font-mono text-xs text-muted">{entry.object_type}#{entry.object_id}{entry.context ? ` · ${entry.context}` : ''}</dd>
          </dl>

          {diff.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <caption className="sr-only">Cambios: valor anterior y nuevo</caption>
                <thead>
                  <tr className="border-b border-line text-subtle">
                    <th scope="col" className="py-1.5 pr-3 font-semibold">Campo</th>
                    <th scope="col" className="py-1.5 pr-3 font-semibold">Antes</th>
                    <th scope="col" className="py-1.5 font-semibold">Después</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.map((d) => (
                    <tr key={d.field} className="border-b border-cream align-top">
                      <th scope="row" className="py-1.5 pr-3 font-medium text-ink">{fieldLabel(d.field)}</th>
                      <td className="py-1.5 pr-3 break-all text-coral-700"><span className="sr-only">Antes: </span>{d.before}</td>
                      <td className={`py-1.5 break-all ${d.changed ? 'font-semibold text-green-700' : 'text-muted'}`}><span className="sr-only">Después: </span>{d.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {details.length > 0 && (
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 rounded-sm bg-cream-2 p-3 text-xs" aria-label="Detalles">
              {details.map((d) => (
                <div key={d.field} className="contents">
                  <dt className="text-subtle">{fieldLabel(d.field)}</dt>
                  <dd className="break-all text-ink">{d.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {diff.length === 0 && details.length === 0 && <p className="text-muted">Sin cambios registrados.</p>}

          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="btn-outline min-h-[44px] text-sm" onClick={() => onHistory(entry)}>
              <History size={15} aria-hidden="true" /> Historial de este objeto
            </button>
            {link && (
              <Link to={link.to} className="btn-primary min-h-[44px] text-sm">
                {link.label} <ArrowRight size={15} aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
