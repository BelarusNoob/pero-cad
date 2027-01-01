import type { ReactNode } from 'react';
import './Kbd.css';

/** Подсказка клавиши или цифры у действия. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={'ui-kbd' + (className ? ' ' + className : '')}>{children}</kbd>;
}
