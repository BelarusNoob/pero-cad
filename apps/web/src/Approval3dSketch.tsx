import { Download } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import { readSketch } from './approval3d-sketch';
import { AxisReport } from './Approval3dSections';
import { supportWarning } from './approval3d-support';
import type { SessionExpired } from './use-cad-read';

type Warnings = Awaited<ReturnType<typeof readSketch>>['warnings'];
type Result = { name: string; warnings: Warnings };

function Downloaded({ name, warnings }: Result) {
  return <div role="status">
    <strong>Файл {name} передан для скачивания.</strong>
    {warnings.incomplete && <p>Детали занимают часть заявленного габарита. Проверьте размеры и полноту модели.</p>}
    {warnings.radii > 0 && <p>Автоматическое сглаживание видно только в просмотрщике. Таких деталей — {warnings.radii}.</p>}
    {warnings.extruded > 0 && <p>Тела выдавливания заменяют панели с волокнами вдоль кратчайшей стороны.
      Таких деталей — {warnings.extruded}.</p>}
    {warnings.turned > 0 && <p>Профили эллипсоидов переданы хордами с отклонением до 0,001 мм.
      Таких профилей — {warnings.turned}.</p>}
  </div>;
}

export function saveFile(file: File) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  try {
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}

export function Approval3dSketch({ project, disabled, onExpired }: {
  project: PhotoModel; disabled: boolean; onExpired: SessionExpired;
}) {
  const section = useRef<HTMLDetailsElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result>();
  const warning = supportWarning(project.revision);

  function cancel() {
    pending.current?.abort();
    pending.current = null;
  }

  useLayoutEffect(() => cancel, []);

  async function download() {
    if (pending.current || disabled || !section.current?.open) return;
    const controller = new AbortController();
    pending.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 60_000);
    setLoading(true);
    setError('');
    setResult(undefined);
    try {
      const { file, warnings } = await readSketch(project, controller.signal);
      if (pending.current !== controller || !section.current?.open) return;
      saveFile(file);
      setResult({ name: file.name, warnings });
    } catch (reason) {
      if (pending.current !== controller || !section.current?.open) return;
      if (reason instanceof ApiError && reason.status === 401) onExpired(reason);
      else setError(controller.signal.aborted ? 'Время ожидания эскиза истекло. Повторите скачивание.' : errorText(reason));
    } finally {
      window.clearTimeout(timer);
      controller.abort();
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }

  return <details className="approval-sketch" ref={section} onToggle={event => {
    if (event.currentTarget.open) return;
    cancel();
    setLoading(false);
    setError('');
    setResult(undefined);
  }}>
    <summary>Эскиз B3D</summary>
    <div className="engineering-section">
      <p>Редакция {project.revision.number} для согласования вида и габаритов закрытого изделия с ручками.
        Скачивание не подтверждает эталон или параметры.</p>
      <p>Без крепежа, соединений, механизмов и присадки. Перед изготовлением согласуйте кромки и монтаж с технологом.</p>
      {warning && <p className="engineering-warning"><strong>{warning} Эскиз предназначен для согласования вида.</strong></p>}
      {!warning && project.revision.deskSupport && <p>Способ опирания выбран. Монтаж и прочность нужно проверить отдельно.</p>}
      <details>
        <summary>Что переносится в БАЗИС</summary>
        <p>Детали с номинальными размерами и группы. Ручки переданы геометрией, параметры открывания записаны
          в свойствах групп. Работу механизмов нужно проверить отдельно.</p>
        <p>Заданные радиусы сохраняются в плоскости контура панелей. По толщине углы прямые.
          Цвет и фактура зависят от базы материалов БАЗИСа.</p>
      </details>
      <button type="button" className="button secondary" disabled={disabled || loading} onClick={download}>
        <Download size={16} aria-hidden="true" />Скачать эскиз B3D
      </button>
      {loading && <p role="status">Готовим и проверяем эскиз…</p>}
      {error && <p role="alert">{error}</p>}
      {result && <Downloaded {...result} />}
      {result && !!project.revision.requirements?.sectionAxes?.length && <AxisReport revision={project.revision} verified />}
    </div>
  </details>;
}
