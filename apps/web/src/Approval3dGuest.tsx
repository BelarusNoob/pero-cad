import { Box, Link2Off, LoaderCircle, MessageSquare, Send } from 'lucide-react';
import { useCallback, useState } from 'react';
import { errorText } from './api';
import { addGuestComment, guestComments, guestModel } from './approval3d-share-api';
import type { PhotoComments } from './approval3d-share-api';
import { Approval3dComments, useDiscussion } from './Approval3dComments';
import { Approval3dViewer } from './Approval3dViewer';
import { Brand } from './ProjectList';
import { useCadMutation } from './use-cad-mutation';
import { useCadRead } from './use-cad-read';

const noPoll = () => false;

function GuestDiscussion({ token, initial, onDenied }: { token: string; initial: PhotoComments; onDenied: () => void }) {
  const [author, setAuthor] = useState('');
  const [text, setText] = useState('');
  const [failure, setFailure] = useState('');
  const { busy, save } = useCadMutation(onDenied);
  const read = useCallback((signal: AbortSignal) => guestComments(token, signal), [token]);
  const { data, error, refresh } = useDiscussion(read, onDenied, !busy);
  const valid = !busy && !!author.trim() && !!text.trim();

  async function send() {
    if (!valid) return;
    const comment = { author: author.trim(), text: text.trim() };
    setFailure('');
    try {
      const updated = await save(comment, (key, signal) => addGuestComment(token, comment, key, signal));
      if (!updated) return;
      setText('');
      refresh(updated);
    } catch (reason) {
      setFailure(errorText(reason));
    }
  }

  return <aside className="photo-chat" aria-label="Обсуждение с дизайнером">
    <Approval3dComments comments={(data ?? initial).comments} onRefresh={() => refresh()} disabled={busy} />
    <form className="photo-guest-form scrollable" onSubmit={event => { event.preventDefault(); void send(); }}>
      {(error || failure) && <p className="photo-share-error" role="alert">{failure || error}</p>}
      <label>Ваше имя
        <input required value={author} disabled={busy} maxLength={80} autoComplete="given-name"
          onChange={event => setAuthor(event.target.value)} />
      </label>
      <label>Комментарий
        <textarea required value={text} disabled={busy} maxLength={2000} rows={3}
          placeholder="Что вы хотите уточнить или изменить?" onChange={event => setText(event.target.value)} />
      </label>
      <button className="photo-primary" type="submit" disabled={!valid}>
        {busy ? <LoaderCircle className="spin" size={17} /> : <Send size={17} />}Отправить комментарий
      </button>
    </form>
  </aside>;
}

export default function Approval3dGuest({ token }: { token: string }) {
  const [denied, setDenied] = useState(() => !/^[\w-]{43}$/u.test(token));
  const [chat, setChat] = useState(false);
  const onDenied = useCallback(() => setDenied(true), []);
  const read = useCallback((signal: AbortSignal) => guestModel(token, signal), [token]);
  const { data, error, refresh } = useCadRead(read, noPoll, onDenied, !denied);

  return <main className="photo-workspace photo-guest" data-pane={chat ? 'chat' : 'model'}>
    <header className="photo-bar">
      <Brand />
      {!denied && data && <>
        <span>Редакция {data.number}</span>
        <button type="button" className="photo-switch" onClick={() => setChat(!chat)}>
          {chat ? <><Box size={17} />Модель</> : <><MessageSquare size={17} />Комментарии</>}
        </button>
      </>}
    </header>
    {denied ? <section className="photo-guest-status">
      <Link2Off size={32} strokeWidth={1.5} />
      <h1>Ссылка недоступна</h1>
      <p>Попросите сотрудника PERO прислать новую ссылку на модель.</p>
    </section> : data ? <div className="photo-body">
      <Approval3dViewer scene={data.scene} guest />
      <GuestDiscussion token={token} initial={data} onDenied={onDenied} />
    </div> : <section className="photo-guest-status">
      {error ? <>
        <p role="alert">{error}</p>
        <button type="button" className="button secondary" onClick={() => refresh()}>Повторить</button>
      </> : <p role="status">Открываем модель…</p>}
    </section>}
  </main>;
}
