import { Download, Image as ImageIcon, LoaderCircle, Maximize2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from './Dialog';
import { revisionNumber } from './format';
import type { CameraAngle } from './three-assets';
import type { Revision } from './types';

export default function RenderView({ revision, projectName, readAngle, onExport }: {
  revision?: Revision;
  projectName: string;
  readAngle: () => CameraAngle | undefined;
  onExport: () => void;
}) {
  const [generating, setGenerating] = useState(false);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const [image, setImage] = useState<{ url: string; width: number; height: number }>();
  const request = useRef<AbortController | undefined>(undefined);
  const imageUrl = useRef<string | undefined>(undefined);

  useEffect(() => () => {
    request.current?.abort();
    if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
  }, []);

  const source = revision?.glb?.url;
  if (!source || !revision) return <div className="empty-state"><ImageIcon size={32} /><h2>Рендер появится после сборки модели</h2><p>Откройте редакцию с готовой 3D-моделью.</p></div>;

  const number = revisionNumber(revision.number);
  const name = `${projectName} · редакция ${number}.png`;
  async function generate(url: string) {
    if (request.current) return;
    const pending = new AbortController();
    request.current = pending;
    setGenerating(true);
    setError('');
    try {
      const { renderStudio } = await import('./studio-renderer');
      pending.signal.throwIfAborted();
      const { blob, width, height } = await renderStudio(url, revision?.scene, readAngle(), pending.signal);
      if (pending.signal.aborted) return;
      if (imageUrl.current) URL.revokeObjectURL(imageUrl.current);
      const address = URL.createObjectURL(blob);
      imageUrl.current = address;
      setImage({ url: address, width, height });
    } catch (failure) {
      if (!pending.signal.aborted) setError(failure instanceof Error ? failure.message : 'Не удалось создать PNG.');
    } finally {
      if (!pending.signal.aborted) setGenerating(false);
      if (request.current === pending) request.current = undefined;
    }
  }

  return <div className="studio-view scrollable" aria-busy={generating}>
    <div className="studio-toolbar">
      <div><h2>Рендер</h2><p className="muted">Редакция {number}{image ? ` · ${image.width} × ${image.height} px` : ''}</p></div>
      <div className="studio-actions">
        <button type="button" className={`button ${image ? 'secondary' : 'primary'}`} disabled={generating} onClick={() => { void generate(source); }}>
          {generating ? <LoaderCircle size={16} className="spin" /> : <ImageIcon size={16} />}{generating ? 'Готовим PNG…' : 'Создать PNG'}
        </button>
        {image && <a className="button primary" href={image.url} download={name}><Download size={17} /> Скачать PNG</a>}
      </div>
    </div>
    {image ? <button type="button" className="studio-preview" aria-label="Увеличить рендер" onClick={() => setPreview(true)}>
      <img src={image.url} alt={`Рендер редакции ${number}`} /><span><Maximize2 size={17} /> Увеличить</span>
    </button> : <div className="studio-placeholder">
      {generating ? <LoaderCircle size={27} className="spin" /> : <ImageIcon size={29} />}
      <p>{generating ? 'Строим кадр из модели редакции…' : 'Предпросмотр PNG'}</p>
    </div>}
    {error && <div className="studio-error" role="alert"><p>{error}</p>
      {revision.bazis?.status === 'ready' && <button type="button" className="button small secondary" onClick={onExport}>В Базис</button>}
    </div>}
    {image && preview && <Dialog title={`Рендер · редакция ${number}`} onClose={() => setPreview(false)} wide>
      <img className="studio-enlarged" src={image.url} alt={`Рендер редакции ${number}`} />
      <a className="button secondary studio-dialog-download" href={image.url} download={name}><Download size={16} /> Скачать PNG</a>
    </Dialog>}
  </div>;
}
