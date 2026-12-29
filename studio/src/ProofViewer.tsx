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
  const [opened, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [grid, setGrid] = useState(false);
  const [xray, setXray] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [menu, setMenu] = useState<'camera' | 'parts' | 'details' | null>(null);
  const [camera, setCamera] = useState<{ mode: CameraAction; seq: number }>({ mode: 'home', seq: 0 });
  const artifact = items[index];
  const part = artifact.parts.find((p) => p.id === selected);
  const toggle = (id: typeof menu) => setMenu((m) => (m === id ? null : id));
  useDismiss(() => setMenu(null));
  function move(mode: CameraAction) {
    setCamera((prev) => ({ mode, seq: prev.seq + 1 }));
    setMenu(null);
  }
  const openLabel =
    artifact.slides.length === 1
      ? opened
        ? 'Закрыть ящик'
        : 'Открыть ящик'
      : opened
        ? 'Закрыть все'
        : 'Открыть все';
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
                <p>3D построено из файла БАЗИСа. Изготовление и установка фурнитуры не подтверждены.</p>
                <p>
                  Деталей в файле — {artifact.parts.length}. Подвижных групп — {artifact.slides.length}.
                </p>
                {artifact.slides.map((s, i) => (
                  <p key={i}>
                    Ход {Math.round(Math.hypot(...s.offset))} мм. Подвижных деталей — {s.partIds.length}.
                  </p>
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
        {part && (
          <div className="selection">
            <span>
              <strong>{part.name}</strong>
              <small>{part.material}</small>
            </span>
            <span>{dimensions(part)}</span>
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
            {artifact.slides.length > 0 && (
              <button className="open" onClick={() => setOpen(!opened)}>
                {openLabel}
              </button>
            )}
          </div>
          <p>Потяните, чтобы повернуть. Нажмите на деталь, чтобы узнать размеры.</p>
        </div>
      </section>
    </main>
  );
}
