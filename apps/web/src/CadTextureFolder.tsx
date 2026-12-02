import { Alert, Button, Checkbox, Drawer, NumberInput, Select, Stack, Text } from '@mantine/core';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { actionKey, ApiError, errorText, unconfirmedResponse } from './api';
import { eligibleTextureMaterials, maxTextureMappings, readTextureFolder, suggestTextures, updateTextureFolder } from './cad-texture-folder';
import type { TextureFolder, TextureMapping } from './cad-texture-folder';
import { Dialog } from './Dialog';
import type { Scene, SceneMaterial } from './types';
import type { SessionExpired } from './use-cad-read';
import './cad-texture-folder.css';

type Capture = (signal: AbortSignal) => () => boolean;
type Draft = { fileId: string; scaleMm: number | string; scaleMmY: number | string; rotationDeg: number | string };

export function CadFolderInputs({ bazis = false, disabled, onFiles }: {
  bazis?: boolean; disabled: boolean; onFiles: (files: File[]) => void;
}) {
  const folderPicker = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;
  const changed = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (files.length) onFiles(files);
  };
  return <div className="cad-folder-inputs">
    {folderPicker && <label>{bazis ? 'Папка экспорта БАЗИС' : 'Папка с текстурами'}
      <input type="file" multiple {...{ webkitdirectory: '' }} disabled={disabled} onChange={changed} />
    </label>}
    <label>{bazis ? 'Файлы экспорта БАЗИС' : 'Файлы текстур'}
      <input type="file" multiple accept={bazis ? '.b3d,.json,.png,.jpg,.jpeg' : '.json,.png,.jpg,.jpeg'}
        disabled={disabled} onChange={changed} />
    </label>
  </div>;
}

function draftRow(material: SceneMaterial, fileId = ''): Draft {
  const scale = material.texture?.scaleMm;
  const scaleY = material.texture?.scaleMmY;
  const angle = material.texture?.rotationDeg;
  return {
    fileId,
    scaleMm: scale !== undefined && scale >= 0.001 && scale <= 1_000_000 ? scale : 1000,
    scaleMmY: scaleY !== undefined && scaleY >= 0.001 && scaleY <= 1_000_000 ? scaleY : '',
    rotationDeg: angle !== undefined && Number.isFinite(angle) ? angle : '',
  };
}

function makeDraft(materials: readonly SceneMaterial[], folder?: TextureFolder) {
  const suggestions = folder ? suggestTextures(materials, folder) : new Map<string, string>();
  return new Map(materials.map(material => [material.id, draftRow(material, suggestions.get(material.id))]));
}

function finiteNumber(value: number | string) {
  if (typeof value === 'string' && !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function exactMapping(materialId: string, row: Draft): TextureMapping {
  const scaleMm = finiteNumber(row.scaleMm);
  const scaleMmY = finiteNumber(row.scaleMmY);
  const rotationDeg = finiteNumber(row.rotationDeg);
  if (scaleMm === undefined || scaleMm < 0.001 || scaleMm > 1_000_000 ||
    (row.scaleMmY !== '' && (scaleMmY === undefined || scaleMmY < 0.001 || scaleMmY > 1_000_000)) ||
    (row.rotationDeg !== '' && rotationDeg === undefined)) {
    throw new ApiError(400, 'Укажите шаг текстуры от 0,001 до 1 000 000 мм и корректный угол поворота.');
  }
  return { materialId, fileId: row.fileId, scaleMm, scaleMmY, rotationDeg };
}

function Preview({ file }: { file: File }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src ? <img className="cad-texture-preview" src={src} loading="lazy" decoding="async" alt={`Текстура «${file.name}»`} /> : null;
}

export function CadTextureFolder<T>({ projectId, baseRevisionId, scene, initialFolder, compact, trackRequest, onExpired, onClose, onSaved, onConflict }: {
  projectId: string; baseRevisionId: string; scene: Scene; initialFolder?: TextureFolder; compact: boolean;
  trackRequest: Capture; onExpired: SessionExpired; onClose: () => void; onSaved: (project: T) => void; onConflict: () => void;
}) {
  const materials = useMemo(() => eligibleTextureMaterials(scene), [scene]);
  const [folder, setFolder] = useState(initialFolder);
  const [rows, setRows] = useState(() => makeDraft(materials, initialFolder));
  const [confirmed, setConfirmed] = useState(false);
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const reader = useRef<AbortController | null>(null);
  const activeSend = useRef<AbortController | null>(null);
  const last = useRef<{ folder: TextureFolder; signature: string; key: string } | null>(null);
  const options = useMemo(() => folder?.images.map(image => ({ value: image.id, label: image.path })) ?? [], [folder]);
  const suggestions = useMemo(() => folder ? suggestTextures(materials, folder) : new Map<string, string>(), [folder, materials]);
  useLayoutEffect(() => () => { reader.current?.abort(); activeSend.current?.abort(); }, []);

  async function pick(files: File[]) {
    reader.current?.abort();
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    reader.current = abort;
    setReading(true);
    setConfirmed(false);
    setError('');
    try {
      const selected = await readTextureFolder(files, abort.signal);
      if (!current()) return;
      setFolder(selected);
      setRows(makeDraft(materials, selected));
      last.current = null;
    } catch (failure) {
      if (current()) setError(errorText(failure));
    } finally {
      if (reader.current === abort) reader.current = null;
      if (!abort.signal.aborted) setReading(false);
    }
  }

  function change(material: SceneMaterial, changes: Partial<Draft>) {
    setRows(previous => {
      const next = new Map(previous);
      next.set(material.id, { ...(previous.get(material.id) ?? draftRow(material)), ...changes });
      return next;
    });
    setConfirmed(false);
  }

  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!folder || !confirmed || reader.current || activeSend.current) return;
    let mappings: TextureMapping[];
    try {
      mappings = materials.flatMap(material => {
        const row = rows.get(material.id);
        return row?.fileId ? [exactMapping(material.id, row)] : [];
      });
    } catch (failure) {
      setError(errorText(failure));
      return;
    }
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    activeSend.current = abort;
    const signature = JSON.stringify(mappings);
    const key = last.current?.folder === folder && last.current.signature === signature ? last.current.key : actionKey();
    last.current = { folder, signature, key };
    setSending(true);
    setError('');
    try {
      const project = await updateTextureFolder<T>(projectId, baseRevisionId, folder, mappings, key, abort.signal);
      if (current()) onSaved(project);
    } catch (failure) {
      if (!current()) return;
      if (!unconfirmedResponse(failure)) last.current = null;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else {
        setError(errorText(failure));
        if (failure instanceof ApiError && failure.status === 409) onConflict();
      }
    } finally {
      if (activeSend.current === abort) activeSend.current = null;
      if (!abort.signal.aborted) setSending(false);
    }
  }

  const disabled = reading || sending;
  const mappedCount = [...rows.values()].filter(row => !!row.fileId).length;
  const mappingsMissing = mappedCount === 0;
  const mappingsOverLimit = mappedCount > maxTextureMappings;
  const close = () => { if (!activeSend.current) onClose(); };
  const content = <Stack gap={12}>
    {materials.length === 0 ? <Text size="sm">В этой редакции нет материалов для замены текстур.</Text> :
      <CadFolderInputs disabled={sending} onFiles={files => { void pick(files); }} />}
    {reading && <Text size="sm" role="status">Проверяем файлы текстур…</Text>}
    {folder?.warnings.map(warning => <Alert key={warning} color="yellow"><Text size="sm">{warning}</Text></Alert>)}
    {folder && !folder.images.length && <Text size="sm">В выбранных файлах нет подходящих текстур.</Text>}
    {!!folder?.images.length && materials.length > 0 && <form method="post" className="pero-access-form" onSubmit={event => { void apply(event); }}>
      <div className="cad-texture-mappings">
        {materials.map(material => {
          const row = rows.get(material.id) ?? draftRow(material);
          const file = folder.images.find(image => image.id === row.fileId)?.file;
          return <section className="cad-texture-mapping" key={material.id} aria-label={`Материал ${material.name}, ${material.id}`}>
            <Text fw={650}>{material.name}</Text>
            <Text className="muted" size="xs">ID материала · {material.id}</Text>
            <Select label="Файл текстуры" placeholder="Без замены" value={row.fileId || null} data={options} searchable clearable
              comboboxProps={{ withinPortal: false }} disabled={disabled} onChange={value => change(material, { fileId: value ?? '' })} />
            {row.fileId && suggestions.get(material.id) === row.fileId && <Text size="xs" className="muted">Предложенное сопоставление</Text>}
            {file && <Preview file={file} />}
            {row.fileId && <div className="cad-texture-transforms">
              <NumberInput label="Шаг X, мм" min={0.001} max={1_000_000} clampBehavior="none" decimalScale={3} hideControls
                value={row.scaleMm} onChange={value => change(material, { scaleMm: value })} disabled={disabled} />
              <NumberInput label="Шаг Y, мм" placeholder="Как X" min={0.001} max={1_000_000} clampBehavior="none" decimalScale={3}
                hideControls value={row.scaleMmY} onChange={value => change(material, { scaleMmY: value })} disabled={disabled} />
              <NumberInput label="Поворот, °" placeholder="0" clampBehavior="none" decimalScale={3} hideControls
                value={row.rotationDeg} onChange={value => change(material, { rotationDeg: value })} disabled={disabled} />
            </div>}
          </section>;
        })}
      </div>
      <Checkbox label="Подтверждаю сопоставление текстур" checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)}
        disabled={disabled || mappingsMissing || mappingsOverLimit} />
      {mappingsOverLimit && <Text role="alert" size="sm">За один раз можно сопоставить до {maxTextureMappings} материалов.</Text>}
      <Button type="submit" loading={sending} disabled={disabled || !confirmed || mappingsMissing || mappingsOverLimit}>Применить текстуры</Button>
    </form>}
    {error && <Text role="alert" size="sm" className="form-error">{error}</Text>}
  </Stack>;
  return compact ? <Drawer opened onClose={close} title="Текстуры из папки" position="bottom" size="auto" radius="lg"
    classNames={{ content: 'cad-texture-drawer' }} closeButtonProps={{ 'aria-label': 'Закрыть' }}>{content}</Drawer>
    : <Dialog title="Текстуры из папки" onClose={close} wide>{content}</Dialog>;
}
