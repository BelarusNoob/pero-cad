import { useCallback, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import './cad-labels.css';

export function useCadLabelPrint() {
  const [sheet, setSheet] = useState<ReactNode>();
  const clear = useCallback(() => setSheet(undefined), []);

  useLayoutEffect(() => {
    window.addEventListener('afterprint', clear);
    return () => window.removeEventListener('afterprint', clear);
  }, [clear]);

  function print(content: ReactNode) {
    // Подготавливаем лист до открытия системного диалога печати.
    flushSync(() => setSheet(content));
    try { window.print(); } catch {
      clear();
      return false;
    }
    return true;
  }

  return { print, clear,
    sheet: sheet ? createPortal(<div className="cad-label-print-root" aria-hidden="true">{sheet}</div>, document.body) : null };
}
