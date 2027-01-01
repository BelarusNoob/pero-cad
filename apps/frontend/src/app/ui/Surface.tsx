import { useId, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './Button.js';
import './Surface.css';

export function Panel({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div {...rest} className={'ui-panel' + (className ? ' ' + className : '')}>{children}</div>;
}

/** Всплывающая панель у кнопки: закрывается по Escape и щелчку вне, возвращает фокус вызвавшей кнопке. */
export function Popover({
  label, onClose, className, children, id,
}: { label: string; onClose: () => void; className?: string; children: ReactNode; id?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // Фокус захватывается и возвращается один раз; обработчик закрытия всегда свежий.
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus();
    return () => opener?.focus();
  }, []);
  useLayoutEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close.current();
    }
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) close.current();
    }
    document.addEventListener('keydown', keyboard);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', keyboard);
      document.removeEventListener('pointerdown', outside);
    };
  }, []);
  return (
    <div
      ref={ref}
      id={id}
      tabIndex={-1}
      role="dialog"
      aria-label={label}
      className={'ui-popover' + (className ? ' ' + className : '')}
    >
      {children}
    </div>
  );
}

/** Модальное окно до 388 px или 94 % ширины; фокус внутри, при закрытии возвращается к вызвавшей кнопке. */
export function Modal({
  title, onClose, children, width, className,
}: { title: ReactNode; onClose: () => void; children: ReactNode; width?: number; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    (dialog.querySelector<HTMLElement>('.ui-modal__body input, .ui-modal__body select, .ui-modal__body textarea, .ui-modal__body button') ?? dialog.querySelector<HTMLElement>('button'))?.focus();
    return () => {
      dialog.close();
      opener?.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={'ui-modal' + (className ? ' ' + className : '')}
      aria-labelledby={titleId}
      style={width ? { maxWidth: width } : undefined}
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === ref.current) onClose(); }}
    >
      <header className="ui-modal__header">
        <h2 id={titleId} className="ui-modal__title">{title}</h2>
        <IconButton icon={<X size={18} />} label="Закрыть" onClick={onClose} />
      </header>
      <div className="ui-modal__body">{children}</div>
    </dialog>
  );
}
