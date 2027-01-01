import { useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import './Field.css';

export type TextFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> & {
  id?: string;
  label: string;
  hint?: string;
  error?: string;
};

export function TextField({ label, hint, error, id, className, ...input }: TextFieldProps) {
  const auto = useId();
  const fieldId = id ?? auto;
  const described = [hint && fieldId + '-hint', error && fieldId + '-error'].filter(Boolean).join(' ');
  return (
    <div className={'ui-field' + (className ? ' ' + className : '')}>
      <label className="ui-field__label" htmlFor={fieldId}>{label}</label>
      <input
        {...input}
        id={fieldId}
        className="ui-field__input"
        aria-invalid={error ? true : undefined}
        aria-describedby={described || undefined}
      />
      {hint && <div className="ui-field__hint" id={fieldId + '-hint'}>{hint}</div>}
      {error && <div className="ui-field__error" id={fieldId + '-error'} role="alert">{error}</div>}
    </div>
  );
}

export type SearchFieldProps = {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  id?: string;
  autoFocus?: boolean;
  className?: string;
};

export function SearchField({ value, onChange, label, placeholder, id, autoFocus, className }: SearchFieldProps) {
  return (
    <label className={'ui-search' + (className ? ' ' + className : '')}>
      <Search size={16} aria-hidden="true" />
      <input
        id={id}
        type="search"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        autoFocus={autoFocus}
      />
      {value && (
        <button type="button" className="ui-search__clear" aria-label="Очистить" title="Очистить" onClick={() => onChange('')}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </label>
  );
}

export type SelectFieldProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id'> & {
  id?: string;
  label: string;
  children: ReactNode;
};

export function SelectField({ label, children, id, className, ...select }: SelectFieldProps) {
  const auto = useId();
  const fieldId = id ?? auto;
  return (
    <div className={'ui-field ui-field_select' + (className ? ' ' + className : '')}>
      <label className="ui-field__label" htmlFor={fieldId}>{label}</label>
      <div className="ui-field__control">
        <select {...select} id={fieldId} className="ui-field__input">{children}</select>
        <ChevronDown size={16} aria-hidden="true" />
      </div>
    </div>
  );
}
