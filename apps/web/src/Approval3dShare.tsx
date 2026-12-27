import { Copy, Link2, Link2Off, RefreshCw } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import { issueLink, readPublication, revokeLink } from './approval3d-share-api';
import type { IssuedLink } from './approval3d-share-api';
import { Approval3dComments, useDiscussion } from './Approval3dComments';
import { Dialog } from './Dialog';
import { useCadMutation } from './use-cad-mutation';
import type { SessionExpired } from './use-cad-read';

type Props = { project: PhotoModel; onExpired: SessionExpired };
type Confirmation = { action: 'replace' | 'revoke'; shareId: string };

export function Approval3dShare({ project, disabled, onExpired }: Props & { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  // Секреты доступны только в памяти текущего проекта, без записи в хранилища браузера.
  const links = useRef(new Map<string, IssuedLink>());
  return <>
    <button type="button" disabled={disabled} onClick={() => setOpen(true)} title="Клиентская ссылка" aria-label="Клиентская ссылка">
      <Link2 size={18} /><span>Клиентская ссылка</span>
    </button>
    {open && <ShareDialog key={project.revision.id} project={project} links={links.current}
      onExpired={onExpired} onClose={() => setOpen(false)} />}
  </>;
}

function ShareDialog({ project, links, onExpired, onClose }: Props & {
  links: Map<string, IssuedLink>; onClose: () => void;
}) {
  const { revision, id } = project;
  const [confirm, setConfirm] = useState<Confirmation>();
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const { busy, save } = useCadMutation(onExpired);
  const read = useCallback((signal: AbortSignal) => readPublication(id, revision.id, signal), [id, revision.id]);
  const { data, error, refresh } = useDiscussion(read, onExpired, !busy);
  const issued = links.get(revision.id);
  const link = data?.active && issued && issued.shareId === data.shareId
    ? window.location.origin + '/#' + new URLSearchParams({ approval3d: issued.token }) : '';
  const pending = confirm && confirm.shareId === data?.shareId ? confirm : undefined;

  async function change() {
    if (!data || busy || (data.active && !pending)) return;
    setNotice('');
    setFailure('');
    setConfirm(undefined);
    try {
      if (pending?.action === 'revoke') {
        const revoked = await save(pending, (_, signal) => revokeLink(id, revision.id, pending.shareId, signal));
        if (!revoked) return;
        links.delete(revision.id);
        refresh(revoked);
        setNotice('Ссылка отозвана.');
      } else {
        const next = await save({ revisionId: revision.id, shareId: data.shareId },
          (_, signal) => issueLink(id, revision.id, data.shareId, signal));
        if (!next) return;
        links.set(revision.id, next);
        refresh({ ...data, active: true, shareId: next.shareId });
      }
    } catch (reason) {
      setFailure(errorText(reason));
      refresh();
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setNotice('Ссылка скопирована.');
    } catch {
      field.current?.select();
      setNotice('Скопируйте выделенную ссылку.');
    }
  }

  return <Dialog title="Клиентская ссылка" onClose={() => pending ? setConfirm(undefined) : onClose()}>
    <section className="photo-share">
      <h3>{revision.scene.name}</h3>
      <p className="muted">Редакция {revision.number}</p>
      {error || failure ? <p className="photo-share-error" role="alert">{error || failure}</p> : null}
      {!data && !error && <p role="status">Проверяем доступ…</p>}
      {error && <button className="button secondary" onClick={() => refresh()}>Повторить</button>}
      {data && !error && <div className="photo-share-controls">
        {busy ? <p role="status">Обновляем доступ…</p> : pending ? <>
          <p>{pending.action === 'revoke' ? 'Клиент больше не сможет открыть эту редакцию по ссылке.'
            : 'Прежняя ссылка перестанет работать. Отправьте клиенту новую ссылку.'}</p>
          <div className="photo-share-actions">
            <button type="button" className="button primary" onClick={() => void change()}>
              {pending.action === 'revoke' ? 'Подтвердить отзыв' : 'Подтвердить замену'}
            </button>
            <button type="button" className="button secondary" onClick={() => setConfirm(undefined)}>Отмена</button>
          </div>
        </> : data.active && data.shareId ? <>
          {link ? <>
            <input ref={field} readOnly aria-label="Ссылка для клиента" value={link} onFocus={event => event.target.select()} />
            <button type="button" className="button primary" onClick={() => void copy()}><Copy size={17} />Скопировать ссылку</button>
          </> : <p>Ссылка действует. Повторно скопировать её можно только в окне, где она создана.</p>}
          <div className="photo-share-actions">
            <button type="button" className="button secondary" onClick={() => setConfirm({ action: 'replace', shareId: data.shareId! })}>
              <RefreshCw size={15} />Заменить ссылку
            </button>
            <button type="button" className="button secondary" onClick={() => setConfirm({ action: 'revoke', shareId: data.shareId! })}>
              <Link2Off size={16} />Отозвать ссылку
            </button>
          </div>
        </> : <>
          <p>Все, у кого есть ссылка, смогут посмотреть эту редакцию и оставить комментарий без входа.</p>
          <button type="button" className="button primary" onClick={() => void change()}><Link2 size={17} />Создать ссылку</button>
        </>}
        {notice && !pending && <p className="muted" role="status">{notice}</p>}
      </div>}
      {data && <Approval3dComments comments={data.comments} disabled={busy} onRefresh={() => refresh()} />}
    </section>
  </Dialog>;
}
