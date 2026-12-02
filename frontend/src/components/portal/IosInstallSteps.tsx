import { Share } from 'lucide-react';

/**
 * Installing on an iPhone or iPad, as Safari shows it (D6, live check
 * 2026-12-02): Compartir, then «Agregar a pantalla de inicio», then «Agregar».
 * Newer Safari keeps Compartir behind «•••» in the compact bar, so the first
 * step says where else to look. Shared by the Inicio card and the Credencial.
 */
export function IosInstallSteps({ className = '' }: { className?: string }) {
  return (
    <ol className={`list-decimal space-y-1 pl-5 text-muted marker:font-semibold marker:text-ink ${className}`}>
      <li>
        Toque <Share className="-mt-0.5 inline h-4 w-4" aria-hidden="true" />{' '}
        <strong className="font-semibold text-ink">Compartir</strong> en la barra del navegador
        (si no lo ve, toque primero <strong className="font-semibold text-ink">•••</strong>).
      </li>
      <li>
        Elija <strong className="font-semibold text-ink">«Agregar a pantalla de inicio»</strong>; si no aparece,
        deslice la lista hacia arriba.
      </li>
      <li>
        Toque <strong className="font-semibold text-ink">«Agregar»</strong>.
      </li>
    </ol>
  );
}

export default IosInstallSteps;
