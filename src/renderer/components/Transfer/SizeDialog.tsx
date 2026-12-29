import { useEffect, useState } from 'react';
import type { SizeReport } from '@shared/transfer.js';
import { describeSize } from './fileActions.js';
import styles from './FileMenu.module.css';

export interface SizeDialogState {
  name: string;
  path: string;
  directory: boolean;
  measure: () => Promise<SizeReport>;
}

/** The size of one file or folder. Closing it stops a count that is still running. */
export function SizeDialog({
  dialog,
  onClose,
}: {
  dialog: SizeDialogState;
  onClose: () => void;
}): JSX.Element {
  const [report, setReport] = useState<SizeReport | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    dialog
      .measure()
      .then((result) => {
        if (current) setReport(result);
      })
      .catch((cause: Error) => {
        if (current) setFailure(cause.message);
      });
    return () => {
      current = false;
      void window.ns3h.transfer.cancelMeasure();
    };
  }, [dialog]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const text = report && describeSize(report, dialog.directory);

  return (
    <div className={styles.backdrop} role="dialog" aria-modal="true" onClick={onClose}>
      <div className={styles.dialog} onClick={(event) => event.stopPropagation()}>
        <h2 className={styles.dialogTitle}>Size of {dialog.name}</h2>
        <p className={styles.dialogBody}>{dialog.path}</p>
        <div aria-live="polite">
          {!text && !failure && (
            <p className={styles.dialogBody}>
              {dialog.directory
                ? 'Adding up everything inside. A large folder can take a while…'
                : 'Checking…'}
            </p>
          )}
          {text && (
            <>
              <p className={styles.sizeTotal}>{text.total}</p>
              <p className={styles.dialogBody}>{text.detail}</p>
              {text.warning && <p className={styles.dialogProblem}>{text.warning}</p>}
            </>
          )}
          {failure && <p className={styles.dialogFailure}>{failure}</p>}
        </div>
        <div className={styles.dialogActions}>
          <button type="button" className={styles.confirm} onClick={onClose} autoFocus>
            {text || failure ? 'Close' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
}
