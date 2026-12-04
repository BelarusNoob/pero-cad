import { Modal } from '@mantine/core';
import { createContext, useCallback, useContext, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';

const ParentDialog = createContext<((change: number) => void) | null>(null);

export function Dialog({ title, children, onClose, wide = false }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const parent = useContext(ParentDialog);
  const [nestedCount, setNestedCount] = useState(0);
  const registerNested = useCallback((change: number) => setNestedCount(count => count + change), []);
  useLayoutEffect(() => {
    if (!parent) return;
    parent(1);
    return () => parent(-1);
  }, [parent]);
  const [trigger] = useState(() => {
    if (typeof document === 'undefined') return null;
    const active = document.activeElement;
    return active instanceof HTMLElement ? active : null;
  });
  // При условном монтировании закрытие удаляет Modal целиком.
  useLayoutEffect(() => () => {
    if (!trigger) return;
    window.requestAnimationFrame(() => {
      if (trigger.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
    });
  }, [trigger]);
  return <Modal opened onClose={onClose} closeOnEscape={nestedCount === 0}
    title={title} size={wide ? 695 : 430} radius="lg" centered xOffset={12} yOffset={12}
    overlayProps={{ backgroundOpacity: .48 }} closeButtonProps={{ 'aria-label': 'Закрыть' }}
    classNames={{ content: wide ? 'pero-dialog pero-dialog-wide' : 'pero-dialog', header: 'pero-dialog-header', title: 'pero-dialog-title' }}>
    <ParentDialog.Provider value={registerNested}>{children}</ParentDialog.Provider>
  </Modal>;
}
