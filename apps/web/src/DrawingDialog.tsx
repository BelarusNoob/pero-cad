import { Alert, Button, Drawer, Group, Loader, Modal, Stack, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Download, ZoomIn, ZoomOut } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { DrawingFileFormat } from '../../../packages/web-model/src/assembly-document-types.js';
import { revisionNumber } from './format';
import type { PartDrawingTarget } from './part-drawing-api';
import type { DrawingRequestScope } from './use-drawing-document';
import './production-sheet.css';
import './part-drawing.css';

const compactDrawingQuery = '(max-width: 47.99375em)';

export type DrawingDialogProps = DrawingRequestScope & {
  target: PartDrawingTarget;
  number: number;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
};

export function DrawingDialog({ title, closeLabel, number, onClose, focusAfterClose, closeButton, children }: {
  title: string;
  closeLabel: string;
  number: number;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
  closeButton: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const compact = useMediaQuery(compactDrawingQuery, undefined, { getInitialValueInEffect: false });

  useLayoutEffect(() => () => {
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusAfterClose()?.focus({ preventScroll: true });
    });
  }, [focusAfterClose]);

  const content = <Stack gap="sm" className="production-sheet">
    <Title order={2} size="h5">Редакция {revisionNumber(number)}</Title>
    {children}
  </Stack>;
  const closeButtonProps = { 'aria-label': closeLabel, ref: closeButton, 'data-autofocus': true };
  const overlayProps = { backgroundOpacity: .48 };

  return compact
    ? <Drawer opened onClose={onClose} title={title} position="bottom" size="auto" radius="lg" returnFocus={false}
      classNames={{ content: 'production-sheet-drawer', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Drawer>
    : <Modal opened onClose={onClose} title={title} size={780} radius="lg" centered xOffset={12} yOffset={12} returnFocus={false}
      classNames={{ content: 'production-sheet-modal', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Modal>;
}

export function DrawingImage({ url, alt, image }: {
  url: string; alt: string; image: RefObject<HTMLImageElement | null>;
}) {
  const [enlarged, setEnlarged] = useState(false);
  const viewportId = useId();
  const viewport = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const region = viewport.current;
    if (!region) return;
    const center = enlarged && window.matchMedia(compactDrawingQuery).matches;
    const scroll = () => region.scrollTo(center ? (region.scrollWidth - region.clientWidth) / 2 : 0, 0);
    const source = image.current;
    if (center && source && !source.complete) {
      source.addEventListener('load', scroll, { once: true });
      return () => source.removeEventListener('load', scroll);
    }
    scroll();
  }, [enlarged, image, url]);

  return <>
    <Group>
      <Button type="button" variant="default" aria-controls={viewportId} onClick={() => setEnlarged(value => !value)}
        leftSection={enlarged ? <ZoomOut size={16} aria-hidden="true" /> : <ZoomIn size={16} aria-hidden="true" />}>
        {enlarged ? 'Вписать чертёж' : 'Увеличить чертёж'}
      </Button>
    </Group>
    <div ref={viewport} id={viewportId} className="part-drawing-viewport" data-enlarged={enlarged || undefined}
      role="region" aria-label="Область чертежа" tabIndex={enlarged ? 0 : undefined}>
      <img ref={image} className="part-drawing-preview" src={url} alt={alt} draggable={false} />
    </div>
  </>;
}

export function DrawingLoading({ children }: { children: string }) {
  return <Group gap="xs" role="status"><Loader size="sm" /><Text size="sm">{children}</Text></Group>;
}

export function DrawingError({ title, message, closeButton, onRetry }: {
  title: string; message: string; closeButton: RefObject<HTMLButtonElement | null>; onRetry: () => void;
}) {
  return <Alert color="red" role="alert" title={title}>
    <Text size="sm">{message}</Text>
    <Button type="button" variant="subtle" size="sm" mt="xs" onClick={() => {
      closeButton.current?.focus();
      onRetry();
    }}>Повторить</Button>
  </Alert>;
}

export function DrawingDownloadButton({ label, action, busy, disabled, onClick }: {
  label: string; action: string; busy?: string; disabled?: boolean; onClick: () => void;
}) {
  return <Button type="button" variant={action === 'svg' ? 'filled' : 'default'} disabled={disabled} aria-disabled={!!busy || undefined}
    onClick={() => { if (!disabled && !busy) onClick(); }}
    leftSection={busy === action ? <Loader size="xs" /> : <Download size={16} aria-hidden="true" />}>{label}</Button>;
}

const defaultFormats: DrawingFileFormat[] = ['svg', 'png', 'pdf'];

export function DrawingFormatButtons({ busy, disabled, onDownload, formats = defaultFormats }: {
  busy?: string; disabled?: boolean; onDownload: (format: DrawingFileFormat) => void; formats?: readonly DrawingFileFormat[];
}) {
  return <Group gap="xs" role="group" aria-label="Формат чертежа">
    {formats.map(format => <DrawingDownloadButton key={format} label={`Скачать ${format.toUpperCase()}`} action={format}
      busy={busy} disabled={disabled} onClick={() => onDownload(format)} />)}
  </Group>;
}
