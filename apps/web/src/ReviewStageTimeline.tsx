import { Button, Drawer, Image, Text, Timeline } from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import { Flag, ImageIcon } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { errorText } from './api';
import { fullDate, money, revisionNumber } from './format';
import { readReviewStagePhoto, readReviewStages, reviewDenied } from './review-api';
import type { ReviewPublication, ReviewStage, ReviewStages } from './review-api';
import { useCadRead } from './use-cad-read';
import './review-stage-timeline.css';

const title = 'Этапы согласования';

function StagePhoto({ publication, stage }: { publication: ReviewPublication; stage: ReviewStage }) {
  const [image, setImage] = useState<{ url: string } | { error: string }>();

  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    void readReviewStagePhoto(publication, stage.id, abort.signal).then(blob => {
      if (abort.signal.aborted || publication.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ url });
    }).catch(error => {
      if (!abort.signal.aborted && !publication.signal.aborted) setImage({ error: errorText(error) });
    });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [publication, stage.id]);

  if (!image) return <Text size="sm" role="status">Загружаем фото…</Text>;
  if ('error' in image) return <Text size="sm" role="alert">{image.error}</Text>;
  return <Image className="cad-review-stage-photo" src={image.url} alt={`Фото этапа «${stage.label}»`} fit="contain" />;
}

export function ReviewStageTimeline({ publication, version }: { publication: ReviewPublication; version: number }) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const [opened, { open, close }] = useDisclosure(false);
  const [photo, setPhoto] = useState<string>();
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      return await readReviewStages(publication, signal);
    } catch (failure) {
      if (reviewDenied(failure)) publication.onAccessFailure(failure);
      throw failure;
    }
  }, [publication]);
  const stale = useCallback((value: ReviewStages) => value.version < version, [version]);
  const { data, error, refresh } = useCadRead(load, stale, publication.onAccessFailure);
  const current = data?.stages[0];
  if (data && !current) return null;

  return <>
    <div className="cad-review-stage-bar" aria-label="Текущий этап согласования">
      <Button className="cad-review-stage-open" variant="default" size="compact-sm"
        leftSection={<Flag size={14} aria-hidden="true" />} title={current?.label} onClick={open}
        aria-haspopup="dialog" aria-expanded={opened}>
        <span className="cad-review-stage-caption">{current?.label ?? title}</span>
      </Button>
      {current?.priceByn && <Text className="cad-review-stage-price" size="sm" fw={650}>{money(current.priceByn)}</Text>}
    </div>
    <Drawer opened={opened} onClose={() => { close(); setPhoto(undefined); }} title={title}
      position={compact ? 'bottom' : 'right'} size={compact ? 'auto' : 'md'}
      classNames={compact ? { content: 'cad-import-tools' } : undefined}
      closeButtonProps={{ 'aria-label': 'Закрыть' }}>
      {error && <div>
        <Text size="sm" role="alert">{error}</Text>
        <Button size="compact-sm" variant="default" onClick={() => refresh()}>Обновить</Button>
      </div>}
      {!data && !error && <Text size="sm" role="status">Загружаем этапы…</Text>}
      {data && <Timeline className="cad-review-stage-timeline" active={0} bulletSize={16}>
        {data.stages.map(stage => <Timeline.Item key={stage.id} title={stage.label}>
          <Text size="xs" c="dimmed">{fullDate(stage.createdAt)} · Редакция {revisionNumber(stage.revisionNumber)}</Text>
          {stage.comment && <Text size="sm" className="cad-review-stage-comment">{stage.comment}</Text>}
          {stage.priceByn && <Text size="sm" fw={650}>{money(stage.priceByn)}</Text>}
          {stage.photo && <>
            <Button className="cad-review-stage-photo-button" size="compact-sm" variant="default"
              leftSection={<ImageIcon size={15} aria-hidden="true" />} aria-expanded={photo === stage.id}
              onClick={() => setPhoto(photo === stage.id ? undefined : stage.id)}>
              {photo === stage.id ? 'Скрыть фото' : 'Фото этапа'}
            </Button>
            {photo === stage.id && <StagePhoto key={stage.id} publication={publication} stage={stage} />}
          </>}
        </Timeline.Item>)}
      </Timeline>}
    </Drawer>
  </>;
}
