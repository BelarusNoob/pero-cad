import { Check, ChevronDown, Cpu } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { api, ApiError } from './api';
import type { ChatModel, ModelCatalog } from './types';

const defaultModel: ChatModel = {
  id: 'opencode-go/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'opencode-go', free: false, vision: true, available: true,
};
const legacyCatalog: ModelCatalog = { defaultId: defaultModel.id, models: [defaultModel] };

type Source = { catalog: ModelCatalog; sendModelId: boolean; failed?: boolean };

function isVisible(model: ChatModel) {
  return model.vision && model.chat !== false && (model.chat === true || model.available || model.provider === 'opencode-go') &&
    (model.id === defaultModel.id || model.free);
}

export function useModelSelection(project: string | undefined, enabled: boolean) {
  const storageKey = `pero:chat-model:${project}`;
  const [choice, setChoice] = useState<string | undefined>(() => {
    try { return project ? localStorage.getItem(storageKey) ?? undefined : undefined; } catch { return undefined; }
  });
  const [source, setSource] = useState<Source>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setSource(undefined);
    api.models(abort.signal).then(catalog => {
      if (abort.signal.aborted) return;
      if (!catalog.defaultId || !Array.isArray(catalog.models)) throw new Error('Invalid model catalog');
      setSource({ catalog, sendModelId: true });
    }).catch(error => {
      if (abort.signal.aborted) return;
      const legacy = error instanceof ApiError && [401, 404, 405].includes(error.status);
      setSource({ catalog: legacyCatalog, sendModelId: false, failed: !legacy });
    });
    return () => abort.abort();
  }, [project, enabled, reload]);

  const catalog = source?.catalog ?? legacyCatalog;
  const visible = catalog.models.filter(isVisible);
  const glm = visible.find(model => model.id === defaultModel.id) ?? { ...defaultModel, available: !source?.sendModelId };
  const options = [glm, ...visible.filter(model => model.id !== glm.id)];
  const selected = options.find(model => model.id === choice) ?? glm;

  useEffect(() => {
    if (!source || source.failed || !choice || selected.id === choice) return;
    setChoice(undefined);
    try { localStorage.removeItem(storageKey); } catch { /* The default is already active in this chat. */ }
  }, [choice, selected.id, source, storageKey]);

  function choose(next: string) {
    if (!options.some(model => model.id === next && model.available)) return;
    setChoice(next);
    try { localStorage.setItem(storageKey, next); } catch { /* The selection still applies to this chat. */ }
  }

  return {
    catalog, selected, options, choose, waiting: enabled && !source, failed: !!source?.failed,
    modelId: source?.sendModelId ? selected.id : undefined,
    retry: () => setReload(value => value + 1),
  };
}

export function ChatModelPicker({ models, selected, disabled, onChange, descriptionId }: {
  models: ChatModel[];
  selected: ChatModel;
  disabled: boolean;
  onChange: (id: string) => void;
  descriptionId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string>();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const ordinary = models.filter(model => model.id === defaultModel.id);
  const free = models.filter(model => model.id !== defaultModel.id);
  const available = models.filter(model => model.available);
  const activeIndex = available.findIndex(model => model.id === active);
  const shown = open && !disabled;
  const optionId = (model: ChatModel) => `${listId}-${models.indexOf(model)}`;

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!shown) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [shown]);

  useEffect(() => {
    if (!shown) return;
    const id = trigger.current?.getAttribute('aria-activedescendant');
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  }, [active, shown]);

  function expand(fallback = available[0]) {
    setActive((available.find(model => model.id === selected.id) ?? fallback)?.id);
    setOpen(true);
  }

  function choose(model: ChatModel) {
    if (!model.available) return;
    setOpen(false);
    onChange(model.id);
    trigger.current?.focus({ preventScroll: true });
  }

  function keydown(event: KeyboardEvent<HTMLButtonElement>) {
    switch (event.key) {
      case 'Escape':
        if (!shown) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
        break;
      case 'Tab':
        setOpen(false);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!shown) expand();
        else if (activeIndex >= 0) choose(available[activeIndex]);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const down = event.key === 'ArrowDown';
        if (!shown) expand(down ? available[0] : available.at(-1));
        else setActive(available[Math.max(0, Math.min(available.length - 1, activeIndex + (down ? 1 : -1)))]?.id);
        break;
      }
      case 'Home':
      case 'End':
        if (!shown) return;
        event.preventDefault();
        setActive((event.key === 'Home' ? available[0] : available.at(-1))?.id);
        break;
    }
  }

  const group = (name: string, entries: ChatModel[], key: string) => entries.length > 0 &&
    <div className="chat-model-group" role="group" aria-labelledby={`${listId}-${key}`}>
      <div className="chat-model-group-heading" id={`${listId}-${key}`}>{name}</div>
      {entries.map(model => <div id={optionId(model)} key={model.id} role="option" aria-selected={model.id === selected.id}
        aria-disabled={!model.available || undefined} className="chat-model-option" data-active={model.id === active}
        onMouseDown={event => event.preventDefault()} onClick={() => choose(model)}>
        <span>{model.name}</span>{model.id === selected.id && <Check size={16} aria-hidden="true" />}
      </div>)}
    </div>;

  return <div className="chat-model-picker" ref={picker} onBlur={event => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button className="chat-model-trigger" type="button" role="combobox" ref={trigger} disabled={disabled}
      aria-labelledby={`${listId}-label ${listId}-value`} aria-describedby={descriptionId}
      aria-expanded={shown} aria-haspopup="listbox" aria-controls={shown ? listId : undefined}
      aria-activedescendant={shown && activeIndex >= 0 ? optionId(available[activeIndex]) : undefined}
      title={selected.name} onKeyDown={keydown} onClick={() => { if (shown) setOpen(false); else expand(); }}>
      <span className="sr-only" id={`${listId}-label`}>Модель помощника</span>
      <span className="chat-model-symbol"><Cpu size={14} aria-hidden="true" /></span>
      <span className="chat-model-value" id={`${listId}-value`}>{selected.name}</span>
      <ChevronDown className="chat-model-chevron" size={15} aria-hidden="true" />
    </button>
    {shown && <div className="chat-model-list scrollable" id={listId} role="listbox" aria-label="Модели помощника">
      {group('OpenCode Go', ordinary, 'go')}
      {group('Бесплатные', free, 'free')}
    </div>}
  </div>;
}
