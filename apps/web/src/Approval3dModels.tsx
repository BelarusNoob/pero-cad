import { RefreshCw } from 'lucide-react';
import { approvalProfiles, deepSeekId, isReasoningEffort } from '../../../scripts/approval3d/model-profiles.js';
import { ApiError } from './api';
import { listApprovalModelLimits, type ApprovalModelLimit, type ApprovalProfile, type ApprovalProfileId,
  type PhotoRevision, type ReasoningEffort } from './approval3d-api';
import { useCadRead, type SessionExpired } from './use-cad-read';

const levels: Record<ReasoningEffort, string> = { low: 'Низкий', high: 'Высокий', max: 'Максимальный' };
export type ModelChoice = { selected?: ApprovalProfileId; reasoningEffort: ReasoningEffort };

function defaultEffort(profile?: ApprovalProfile): ReasoningEffort {
  return profile?.id === deepSeekId ? 'high' : profile?.effort ?? 'high';
}

export function initialModel(profiles: ApprovalProfile[], revision?: PhotoRevision): ModelChoice {
  const selected = revision?.inference?.profileId ?? profiles.find(item => item.id === deepSeekId)?.id
    ?? profiles.find(item => item.provider === 'go')?.id;
  return {
    selected,
    reasoningEffort: revision?.reasoningEffort ?? defaultEffort(profiles.find(item => item.id === selected)),
  };
}

export function Inference({ inference, reasoningEffort }: Pick<PhotoRevision, 'inference' | 'reasoningEffort'>) {
  let text = 'Нет данных о модели ИИ';
  if (inference?.execution === 'local') text = 'Правка без ИИ';
  if (inference?.execution === 'import') text = 'Импорт из файла';
  if (inference?.execution === 'provider' && inference.actual === inference.profileId) {
    const actual = approvalProfiles.find(item => item.id === inference.actual);
    if (actual) text = 'Ответила модель ' + actual.label;
    if (actual && isReasoningEffort(reasoningEffort)) {
      text += '. Запрошен ' + levels[reasoningEffort].toLowerCase() + ' уровень рассуждения.';
    }
  }
  return <small className="photo-inference">{text}</small>;
}

type Props = {
  profiles: ApprovalProfile[];
  selected?: ApprovalProfileId;
  reasoningEffort?: ReasoningEffort;
  previous?: ApprovalProfileId;
  disabled: boolean;
  onChange: (choice: ModelChoice) => void;
};

const noPoll = () => false;

async function loadLimits(signal: AbortSignal) {
  try {
    return await listApprovalModelLimits(signal);
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) throw failure;
    // Недоступный каталог не блокирует настройку модели и локальные правки.
    return [];
  }
}

export function ModelSettings({ onExpired, ...props }: Props & { onExpired: SessionExpired }) {
  const limits = useCadRead<ApprovalModelLimit[] | null>(loadLimits, noPoll, onExpired, !!props.profiles.length);
  return <ModelPicker {...props} limits={limits.data ?? undefined} retryLimits={() => limits.refresh(null)} />;
}

export function ModelPicker({ profiles, selected, reasoningEffort, previous, disabled, onChange, limits, retryLimits }: Props & {
  limits?: ApprovalModelLimit[]; retryLimits?: () => void;
}) {
  if (!profiles.length && !selected) return null;
  const active = profiles.find(item => item.id === selected);
  const unavailable = selected && !active;
  const limit = limits?.find(item => item.id === active?.id);
  const effort = reasoningEffort ?? defaultEffort(active);
  return <div className="photo-ai">
    <label>Модель ИИ
      <select aria-label="Модель ИИ" value={active?.id ?? (unavailable ? 'unavailable' : '')}
        disabled={disabled || (!profiles.length && !!previous)}
        onChange={event => {
          const value = event.currentTarget.value;
          const match = profiles.find(item => item.id === value);
          if (match || (!value && !previous)) onChange({ selected: match?.id, reasoningEffort: defaultEffort(match) });
        }}>
        {unavailable && <option disabled value="unavailable">Модель недоступна</option>}
        {!previous && <option value="">По умолчанию</option>}
        {(['go', 'openai'] as const).map(provider => {
          const items = profiles.filter(item => item.provider === provider);
          return items.length > 0 && <optgroup key={provider} label={provider === 'go' ? 'OpenCode Go' : 'OpenAI'}>
            {items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </optgroup>;
        })}
      </select>
    </label>
    {active && <label>Уровень рассуждения
      <select aria-label="Уровень рассуждения" disabled={disabled} value={effort}
        onChange={event => {
          const value = event.currentTarget.value;
          if (isReasoningEffort(value) && (!limit || limit.efforts.includes(value))) onChange({ selected, reasoningEffort: value });
        }}>
        {(Object.keys(levels) as ReasoningEffort[]).map(id =>
          <option key={id} value={id} disabled={!!limit && !limit.efforts.includes(id)}>{levels[id]}</option>)}
      </select>
    </label>}
    {active && <small className="photo-model-limit" role="status">
      {limit ? `Максимум ответа ${limit.maxOutputTokens.toLocaleString('ru-RU')} токенов`
        : !limits ? 'Запросим максимум модели.'
        : <>Максимум ответа пока неизвестен. <button type="button" onClick={retryLimits}>Повторить</button></>}
      {limit && retryLimits && <button type="button" className="photo-model-refresh" aria-label="Обновить сведения о модели"
        title="Обновить сведения о модели" onClick={retryLimits}><RefreshCw size={15} aria-hidden="true" /></button>}
    </small>}
    {limit && !limit.efforts.includes(effort) && <small role="alert">
      Выбранный уровень недоступен. Для ответа ИИ выберите другой.
    </small>}
    {!selected && <small>Чтобы настроить уровень рассуждения и увидеть максимум ответа, выберите модель.</small>}
    {active?.provider === 'openai' && <small role="status">OpenAI. Оплата по API</small>}
    {unavailable && <small role="status">{previous
      ? 'Доступны правки без ИИ.' + (profiles.length ? ' Для нового ответа выберите другую модель.' : '')
      : 'Выберите другую модель перед отправкой.'}</small>}
  </div>;
}
