import { approvalProfiles } from '../../../scripts/approval3d/model-profiles.js';
import type { ApprovalInference, ApprovalProfile, ApprovalProfileId } from './approval3d-api';

export function Inference({ inference }: { inference?: ApprovalInference }) {
  let text = 'Нет данных о модели ИИ';
  if (inference?.execution === 'local') text = 'Правка без ИИ';
  if (inference?.execution === 'import') text = 'Импорт из файла';
  if (inference?.execution === 'provider' && inference.actual === inference.profileId) {
    const actual = approvalProfiles.find(item => item.id === inference.actual);
    if (actual) text = 'Ответила модель ' + actual.label;
  }
  return <small className="photo-inference">{text}</small>;
}

type Props = {
  profiles: ApprovalProfile[];
  selected?: ApprovalProfileId;
  previous?: ApprovalProfileId;
  disabled: boolean;
  onChange: (id?: ApprovalProfileId) => void;
};

export function ModelPicker({ profiles, selected, previous, disabled, onChange }: Props) {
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
          if (match || (!value && !previous)) onChange(match?.id);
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
    {active?.provider === 'openai' && <small role="status">OpenAI. Оплата по API</small>}
    {unavailable && <small role="status">{previous
      ? 'Доступны правки без ИИ.' + (profiles.length ? ' Для нового ответа выберите другую модель.' : '')
      : 'Выберите другую модель перед отправкой.'}</small>}
  </div>;
}
