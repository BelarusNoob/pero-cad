import { useState } from 'react';
import {
  Box,
  Check,
  ChevronDown,
  Download,
  Eye,
  Grid2X2,
  Info,
  Layers,
  Minus,
  Plus,
  Ruler,
  Scan,
  X,
} from 'lucide-react';
import type { Artifact, Point3 } from './artifacts';
import type { CameraAction } from './types';
import { Tool, useDismiss } from './controls';
import { ArtifactView } from './scene/ArtifactView';
import './proof.css';

function dimensions({ min, max }: { min: Point3; max: Point3 }) {
  const size = [0, 2, 1].map((i) => Number((max[i] - min[i]).toFixed(2)).toLocaleString('ru-RU'));
  return size.join(' × ') + ' мм';
}

function download(item: Artifact, number: number) {
  const bytes = Uint8Array.from(atob(item.b3d), (c) => c.charCodeAt(0));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.download = 'PERO-' + number + '-' + item.sha256.slice(0, 8) + '.b3d';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function ProofViewer({ items, dark }: { items: Artifact[]; dark: boolean }) {
  const [index, setIndex] = useState(0);
  const [opened, setOpen] = useState(() => new Set<string>());
  const [selected, setSelected] = useState<string | null>(null);
  const [grid, setGrid] = useState(false);
  const [xray, setXray] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [menu, setMenu] = useState<'camera' | 'parts' | 'details' | 'motions' | null>(null);
  const [camera, setCamera] = useState<{ mode: CameraAction; seq: number }>({ mode: 'home', seq: 0 });
  const artifact = items[index];
  const part = artifact.parts.find((p) => p.id === selected);
  const toggle = (id: typeof menu) => setMenu((m) => (m === id ? null : id));
  useDismiss(() => setMenu(null));
  function move(mode: CameraAction) {
    setCamera((prev) => ({ mode, seq: prev.seq + 1 }));
    setMenu(null);
  }
  const motions = artifact.motions;
  const selectedMotion = part && motions.find(m => m.tracks.some(t => t.partIds.includes(part.id)));
  const labelTotals = new Map<string, number>();
  for (const { label } of motions) labelTotals.set(label, (labelTotals.get(label) ?? 0) + 1);
  const labelCounts = new Map<string, number>();
  const motionNames = motions.map(({ label }) => {
    if (labelTotals.get(label) === 1) return label;
    const number = (labelCounts.get(label) ?? 0) + 1;
    labelCounts.set(label, number);
    return label + ' №' + number;
  });
  const allOpen = motions.every(m => opened.has(m.id));
  const openLabel = motions.length === 1
    ? (allOpen ? 'Закрыть ' : 'Открыть ') + (motions[0].kind === 'door' ? 'дверь' : 'ящик')
    : allOpen ? 'Закрыть все' : 'Открыть все';
  function toggleMotion(id: string) {
    setOpen(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return (
    <main className="desk proof">
      <section className="canvas" aria-label="Просмотр файла">
        <ArtifactView
          artifact={artifact}
          dark={dark}
          opened={opened}
          selected={selected}
          onSelect={setSelected}
          xray={xray}
          grid={grid}
          dimensions={measure}
          camera={camera}
        />
        <div className="scene-title">
          <div className="model-name">
            <h1>{artifact.title}</h1>
            <p aria-label="Габариты изделия">{dimensions(artifact.bounds)}</p>
            <button
              data-menu=""
              className="check-info"
              aria-expanded={menu === 'details'}
              onClick={() => toggle('details')}
            >
              <Info size={14} />
              Проверочный образец
            </button>
            {menu === 'details' && (
              <div data-menu="" className="popover details">
                <h2>Проверка модели</h2>
                <p>Геометрия сверена с B3D. Установка фурнитуры и готовность к изготовлению не подтверждены.</p>
                <p>
                  Деталей в файле — {artifact.parts.length}. Подвижных групп — {motions.length}.
                </p>
                {motions.map((m, n) => (
                  <div key={m.id}>
                    <strong>{motionNames[n]}</strong>
                    {m.tracks.map((t, i) => (
                      <p key={i}>
                        {t.type === 'hinge'
                          ? 'Угол открывания ' + Math.abs(t.angleDegrees).toLocaleString('ru-RU') + '°'
                          : 'Ход ' + Math.hypot(...t.offset).toLocaleString('ru-RU') + ' мм'}.
                        {' '}Подвижных деталей — {t.partIds.length}.
                      </p>
                    ))}
                  </div>
                ))}
                {artifact.issues.length > 0 && (
                  <ul>
                    {artifact.issues.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                )}
                <small>SHA-256 файла B3D</small>
                <code>{artifact.sha256}</code>
              </div>
            )}
          </div>
        </div>
        <div className="version">
          <div className="edition-box" aria-label="Варианты изделия" role="group">
            {items.map((_, i) => (
              <button
                key={i}
                aria-label={'Редакция ' + (i + 1)}
                aria-pressed={i === index}
                onClick={() => {
                  if (i !== index) setOpen(new Set());
                  setIndex(i);
                  setSelected(null);
                  setMenu(null);
                }}
              >
                <span>Редакция </span>
                {i + 1}
              </button>
            ))}
          </div>
          <button
            className="save-b3d"
            title="Скачать проверочный образец"
            aria-label="Скачать B3D"
            onClick={() => download(artifact, index + 1)}
          >
            <Download size={16} /> <span>Скачать B3D</span>
          </button>
        </div>
        <div className="scene-tools">
          <div className="controls stack" data-menu="">
            <Tool icon={Layers} label="Детали" onClick={() => toggle('parts')} active={menu === 'parts'} />
            {menu === 'parts' && (
              <div className="popover list part-list">
                <div className="pop-title">
                  Детали изделия<button onClick={() => setSelected(null)}>Снять выбор</button>
                </div>
                {artifact.parts.map((p) => (
                  <button key={p.id} aria-pressed={selected === p.id} onClick={() => setSelected(p.id)}>
                    <span>{p.name}</span>
                    {selected === p.id && <Check size={16} />}
                  </button>
                ))}
              </div>
            )}
            <Tool icon={Grid2X2} label="Сетка" active={grid} onClick={() => setGrid(!grid)} />
            <Tool icon={Eye} label="Рентген" active={xray} onClick={() => setXray(!xray)} />
          </div>
          <div className="controls stack">
            <Tool icon={Plus} label="Приблизить" onClick={() => move('zoom-in')} />
            <Tool icon={Minus} label="Отдалить" onClick={() => move('zoom-out')} />
            <Tool icon={Scan} label="Вписать модель" onClick={() => move('home')} />
          </div>
        </div>
        {part && menu !== 'motions' && menu !== 'camera' && (
          <div className="selection">
            <span>
              <strong title={part.name}>{part.name}</strong>
              <small title={part.material}>{part.material}</small>
            </span>
            <span>{dimensions(part)}</span>
            {selectedMotion && (
              <button onClick={() => toggleMotion(selectedMotion.id)}>
                {opened.has(selectedMotion.id) ? 'Закрыть' : 'Открыть'}
              </button>
            )}
            <Tool icon={X} label="Снять выбор" onClick={() => setSelected(null)} />
          </div>
        )}
        <div className="lower">
          <div className="controls dock" data-menu="">
            <button className="tool-text" onClick={() => toggle('camera')}>
              <Box size={17} />
              Ракурс
              <ChevronDown size={14} />
            </button>
            {menu === 'camera' && (
              <div className="popover list views">
                <button onClick={() => move('home')}>Перспектива</button>
                <button onClick={() => move('front')}>Фасад</button>
                <button onClick={() => move('top')}>Сверху</button>
              </div>
            )}
            <Tool label="Размеры" text icon={Ruler} active={measure} onClick={() => setMeasure(!measure)} />
            {motions.length > 0 && (
              <button
                className={motions.length === 1 ? 'open' : 'open open-main'}
                onClick={() => {
                  setOpen(new Set(allOpen ? [] : motions.map(m => m.id)));
                  setMenu(null);
                }}
              >
                {openLabel}
              </button>
            )}
            {motions.length > 1 && (
              <button
                className="open open-choose"
                aria-label="Выбрать, что открыть"
                title="Выбрать, что открыть"
                aria-expanded={menu === 'motions'}
                onClick={() => toggle('motions')}
              >
                <ChevronDown size={16} />
              </button>
            )}
            {menu === 'motions' && (
              <div className="popover list motion-list" role="group" aria-label="Открывание">
                {motions.map((m, n) => (
                  <button key={m.id} aria-label={motionNames[n]} aria-pressed={opened.has(m.id)} onClick={() => toggleMotion(m.id)}>
                    <span>{motionNames[n]}</span>
                    <span>{opened.has(m.id) ? 'Закрыть' : 'Открыть'}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <p>Потяните, чтобы повернуть. Нажмите на деталь, чтобы узнать размеры.</p>
        </div>
      </section>
    </main>
  );
}
