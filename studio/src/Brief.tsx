import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, ListPlus, Paperclip, Pencil, Square, X } from 'lucide-react';
import { finishNames } from './controls';
import { finishes, type Finish } from './types';
import './brief.css';

type Props = {
  onCreate: (brief: string, value: Finish, notes: string[]) => void;
  onCancel: () => void;
};

function submitOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
}

export function Brief({ onCreate, onCancel }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<{ file: File; url: string; ready: boolean } | null>(null);
  const [error, setError] = useState('');
  const [step, setStep] = useState<'write' | 'choose' | 'review'>('write');
  const [text, setText] = useState('');
  const [finish, setFinish] = useState<Finish>('oak');
  const [stopped, setStopped] = useState(false);
  const [wish, setWish] = useState('');
  const [now, setNow] = useState<string[]>([]);
  const [later, setLater] = useState<string[]>([]);

  const url = photo?.url;
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );

  function attach(file?: File) {
    if (!file) return;
    setPhoto(null);
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Выберите изображение в формате JPEG, PNG или WebP.');
    } else if (file.size > 10 * 1024 * 1024) {
      setError('Размер фото превышает 10 МБ. Выберите файл поменьше.');
    } else {
      setError('');
      setPhoto({ file, url: URL.createObjectURL(file), ready: false });
    }
  }

  function addWish(queued: boolean) {
    if (!wish.trim()) return;
    if (queued) setLater([...later, wish.trim()]);
    else setNow([...now, wish.trim()]);
    setWish('');
  }

  function open() {
    const notes = wish.trim() ? [...now, wish.trim()] : now;
    onCreate(text, finish, [...notes, ...later.map((item) => 'Затем — ' + item)]);
  }

  const canSend = photo ? photo.ready : !!text.trim();
  return (
    <main className="brief-view">
      <button className="brief-back" onClick={onCancel}>
        <ArrowLeft size={17} />К изделиям
      </button>
      <div className="brief-panel">
        {step === 'write' ? (
          <>
            <h1>Что спроектируем?</h1>
            <form
              className="brief-compose"
              onSubmit={(event) => {
                event.preventDefault();
                if (canSend) {
                  setStopped(false);
                  setStep('choose');
                }
              }}
            >
              {photo && (
                <div className="brief-preview">
                  <img
                    key={photo.url}
                    src={photo.url}
                    alt="Ваше фото"
                    onLoad={() => setPhoto({ ...photo, ready: true })}
                    onError={() => {
                      setPhoto(null);
                      setError('Не удалось открыть фото. Выберите другой файл.');
                    }}
                  />
                  <span>{photo.file.name}</span>
                  <button
                    type="button"
                    className="icon"
                    aria-label="Убрать изображение"
                    onClick={() => setPhoto(null)}
                  >
                    <X />
                  </button>
                </div>
              )}
              <textarea
                aria-label="Описание изделия"
                placeholder="Опишите изделие или вставьте фото"
                value={text}
                onChange={(event) => setText(event.target.value)}
                onPaste={(event) => {
                  const file = event.clipboardData.files[0];
                  if (file) {
                    event.preventDefault();
                    attach(file);
                  }
                }}
                onKeyDown={submitOnEnter}
              />
              <div className="brief-actions">
                <input
                  hidden
                  ref={input}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  aria-label="Выбрать файл"
                  onChange={(event) => {
                    attach(event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="icon"
                  aria-label="Прикрепить изображение"
                  title="Прикрепить изображение"
                  onClick={() => input.current?.click()}
                >
                  <Paperclip />
                </button>
                <span>
                  {photo ? 'Фото видно только здесь до открытия комода' : 'JPEG, PNG или WebP до 10 МБ'}
                </span>
                <button className="brief-send" aria-label="Отправить описание" disabled={!canSend}>
                  <ArrowUp size={19} />
                </button>
              </div>
              {error && <p role="alert">{error}</p>}
            </form>
          </>
        ) : (
          <>
            <div className="brief-request">
              {photo && <img src={photo.url} alt="Ваше фото" />}
              <span>{text}</span>
              <button className="icon" aria-label="Изменить описание" onClick={() => setStep('write')}>
                <Pencil />
              </button>
            </div>
            {step === 'choose' ? (
              <>
                {stopped && <p role="status">Показ остановлен. Можно выбрать другую отделку.</p>}
                <h1>Какая отделка вам ближе?</h1>
                <p>Один материал для фасадов и корпуса комода «Линия».</p>
                <div className="brief-choices">
                  {finishes.map((value) => (
                    <button
                      key={value}
                      onClick={() => {
                        setFinish(value);
                        setStep('review');
                        setStopped(false);
                      }}
                    >
                      <span className={'brief-sample swatch ' + value} />
                      {finishNames[value]}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="brief-review">
                  <div className={'brief-cabinet swatch ' + finish} aria-hidden="true">
                    {Array.from({ length: 6 }, (_, index) => (
                      <span key={index} />
                    ))}
                  </div>
                  <div>
                    <h1>Комод «Линия»</h1>
                    <p>
                      {finishNames[finish]}, <span className="brief-size">1 400 × 450 × 800 мм</span>
                    </p>
                  </div>
                  <button
                    className="brief-back"
                    onClick={() => {
                      setStopped(true);
                      setStep('choose');
                    }}
                  >
                    <Square size={13} fill="currentColor" />
                    Остановить
                  </button>
                </div>
                <div className="brief-notes" aria-live="polite">
                  {now.map((note, i) => (
                    <p key={i}>
                      <strong>Сейчас</strong>
                      {note}
                    </p>
                  ))}
                  {later.map((note, i) => (
                    <p key={i}>
                      <strong>Затем</strong>
                      {note}
                    </p>
                  ))}
                </div>
                <form
                  className="brief-compose"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addWish(false);
                  }}
                >
                  <textarea
                    aria-label="Пожелание"
                    placeholder="Что ещё учесть?"
                    onKeyDown={submitOnEnter}
                    value={wish}
                    onChange={(event) => setWish(event.target.value)}
                  />
                  <div className="brief-actions">
                    <button type="submit" disabled={!wish.trim()}>
                      <ArrowUp size={16} />
                      Дополнить сейчас
                    </button>
                    <button type="button" disabled={!wish.trim()} onClick={() => addWish(true)}>
                      <ListPlus size={16} />В очередь
                    </button>
                  </div>
                </form>
                <button className="brief-open" onClick={open}>
                  Открыть комод
                  <ArrowRight size={17} />
                </button>
              </>
            )}
          </>
        )}
        <p className="brief-help">
          Демонстрация без ИИ.{' '}
          {step === 'review'
            ? 'Пожелания останутся в истории. В примере меняется только отделка.'
            : 'По любому запросу откроется учебная копия комода «Линия».'}
        </p>
      </div>
    </main>
  );
}
