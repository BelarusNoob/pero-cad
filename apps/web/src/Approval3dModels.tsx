import { approvalProfiles, deepSeekId, isReasoningEffort } from '../../../scripts/approval3d/model-profiles.js';
import type { ApprovalProfile, ApprovalProfileId, PhotoRevision, ReasoningEffort } from './approval3d-api';

const levels = { low: 'Низкий', high: 'Высокий', max: 'Максимальный' };
export type ModelChoice = { selected?: ApprovalProfileId; reasoningEffort: ReasoningEffort };

export function initialModel(profiles: ApprovalProfile[], revision?: PhotoRevision): ModelChoice {
  return {
    selected: revision?.inference?.profileId ?? profiles.find(item => item.id === deepSeekId)?.id,
    reasoningEffort: revision?.reasoningEffort ?? 'high',
  };
}

export function Inference({ inference, reasoningEffort }: Pick<PhotoRevision, 'inference' | 'reasoningEffort'>) {
  let text = 'Нет данных о модели ИИ';
  if (inference?.execution === 'local') text = 'Правка без ИИ';
  if (inference?.execution === 'import') text = 'Импорт из файла';
  if (inference?.execution === 'provider' && inference.actual === inference.profileId) {
    const actual = approvalProfiles.find(item => item.id === inference.actual);
    if (actual) text = 'Ответила модель ' + actual.label;
    if (actual?.id === deepSeekId && isReasoningEffort(reasoningEffort)) {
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

export function ModelPicker({ profiles, selected, reasoningEffort = 'high', previous, disabled, onChange }: Props) {
  if (!profiles.length && !selected) return null;
  const active = profiles.find(item => item.id === selected);
  const unavailable = selected && !active;
  return <div className="photo-ai">
    <label>Модель ИИ
      <select aria-label="Модель ИИ" value={active?.id ?? (unavailable ? 'unavailable' : '')}
        disabled={disabled || (!profiles.length && !!previous)}
        onChange={event => {
          const value = event.currentTarget.value;
          const match = profiles.find(item => item.id === value);
          if (match || (!value && !previous)) onChange({ selected: match?.id, reasoningEffort });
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
    {active?.id === deepSeekId && <label>Уровень рассуждения
      <select aria-label="Уровень рассуждения" disabled={disabled} value={reasoningEffort}
        onChange={event => {
          const value = event.currentTarget.value;
          if (isReasoningEffort(value)) onChange({ selected, reasoningEffort: value });
        }}>
        {Object.entries(levels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>}
    {active?.provider === 'openai' && <small role="status">OpenAI. Оплата по API</small>}
    {unavailable && <small role="status">{previous
      ? 'Доступны правки без ИИ.' + (profiles.length ? ' Для нового ответа выберите другую модель.' : '')
      : 'Выберите другую модель перед отправкой.'}</small>}
  </div>;
}
