import { Suspense, useState } from 'react';
import { lazyWithRetry } from '@/lib/chunkRetry';
import { FileUp } from 'lucide-react';
import { Button } from '@/components/ui/Button';

// Its own chunk: downloaded on the first click, never by the console's other tabs.
const MulticobrosUploadDialog = lazyWithRetry(() => import('./MulticobrosUploadDialog'));

/** «Subir reporte de MultiCobros»: verify the day's card approvals from one export. */
export function MulticobrosUploadButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* One height with the buttons beside it, one line from tablet up (C10). */}
      <Button variant="secondary" className={className} onClick={() => setOpen(true)}>
        <FileUp size={16} aria-hidden="true" /> Subir reporte de MultiCobros
      </Button>
      {open && (
        <Suspense fallback={null}>
          <MulticobrosUploadDialog open onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
