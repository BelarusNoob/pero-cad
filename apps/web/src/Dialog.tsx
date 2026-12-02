import { Modal } from '@mantine/core';
import { useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';

export function Dialog({ title, children, onClose, wide = false }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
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
  return <Modal opened onClose={onClose} title={title} size={wide ? 695 : 430} radius="lg" centered xOffset={12} yOffset={12}
    overlayProps={{ backgroundOpacity: .48 }} closeButtonProps={{ 'aria-label': 'Закрыть' }}
    classNames={{ content: wide ? 'pero-dialog pero-dialog-wide' : 'pero-dialog', header: 'pero-dialog-header', title: 'pero-dialog-title' }}>
    {children}
  </Modal>;
}
