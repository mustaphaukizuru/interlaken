import { Link } from 'react-router-dom';
import { GraduationCap } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { fmtDay } from '@/lib/caseStages';
import type { CaseDetail } from '@/hooks/queries/cases';
import { EnrollDialog } from './EnrollDialog';
import { GateList } from './caseBits';
import { StageCard } from './StageCard';
import type { StepState } from './StageBar';

export function inscripcionSummary(d: CaseDetail): string {
  if (d.stage === 'inscrito') return `Inscrito${d.inscrito.enrolled_at ? ` el ${fmtDay(d.inscrito.enrolled_at)}` : ''}`;
  const pending = d.inscrito.gates.items.filter((g) => !g.ok).length;
  return pending ? `Faltan ${pending} de ${d.inscrito.gates.items.length} requisitos` : 'Listo para inscribir';
}

/**
 * 6 · Inscripción: the checks of «Marcar como inscrito» (exam accepted, ficha
 * sent, documents complete or dispensed, inscripción payment recorded in
 * step 4) and the button that creates the student and the family logins.
 * Once enrolled: the date, the matrícula and the student's file.
 */
export function InscripcionCard({ detail, state, open, onToggle, isAdmin, enrollOpen, setEnrollOpen }: {
  detail: CaseDetail;
  state: StepState;
  open: boolean;
  onToggle: () => void;
  isAdmin: boolean;
  enrollOpen: boolean;
  setEnrollOpen: (open: boolean) => void;
}) {
  const enrolled = detail.stage === 'inscrito';
  const closed = detail.stage === 'cerrado';
  const gates = detail.inscrito.gates;
  const docsGate = gates.items.find((g) => g.key === 'documents');
  const onlyDocsMissing = !gates.ready && gates.items.every((g) => g.ok || g.key === 'documents');
  const canEnroll = !enrolled && !closed && (gates.ready || (isAdmin && onlyDocsMissing && !!docsGate?.overridable));
  const student = detail.ficha?.student;

  return (
    <StageCard stage="inscripcion" state={state} open={open} onToggle={onToggle} summary={inscripcionSummary(detail)}>
      {enrolled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-green-50 px-3.5 py-3 text-sm text-green-700">
          <p className="flex items-center gap-2 font-semibold">
            <GraduationCap size={18} aria-hidden="true" /> Inscrito{detail.inscrito.enrolled_at ? ` el ${fmtDay(detail.inscrito.enrolled_at)}` : ''}
            {student ? ` · matrícula ${student.student_id}` : ''}
          </p>
          {student && <Link to={`/admin/alumnos/${student.id}`} className="font-semibold text-purple underline">Abrir la ficha del alumno</Link>}
        </div>
      )}

      {!enrolled && (
        <div className="space-y-3 rounded-md bg-cream-2 p-4">
          <h3 className="font-semibold text-ink">Para marcar como inscrito</h3>
          <GateList items={gates.items} />
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="green" onClick={() => setEnrollOpen(true)} disabled={!canEnroll}>
              <GraduationCap size={17} aria-hidden="true" /> Marcar como inscrito
            </Button>
            {!gates.ready && (
              <p className="text-xs text-muted">
                {canEnroll ? 'Solo faltan documentos: como administrador puede dispensarlos al inscribir.' : 'Complete los requisitos que faltan.'}
              </p>
            )}
          </div>
        </div>
      )}

      <EnrollDialog open={enrollOpen} onClose={() => setEnrollOpen(false)} detail={detail} isAdmin={isAdmin} />
    </StageCard>
  );
}

export default InscripcionCard;
