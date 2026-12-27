import { useEffect, useRef, useState } from 'react';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import './approval3d.css';

export function Approval3dViewer({ scene, guest = false }: { scene: ApprovalScene; guest?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let active = true;
    const element = host.current!;
    setFailed(false);
    void import('../../../scripts/approval3d/viewer-browser.mjs').then(({ renderViewer }) => {
      if (active) dispose = renderViewer(scene, element, { guest });
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; dispose?.(); element.replaceChildren(); };
  }, [scene, guest]);
  return <div className="photo-model">
    {failed && <p role="alert">Не удалось открыть 3D-модель. Обновите страницу.</p>}
    <div className="photo-viewer" ref={host} />
  </div>;
}
