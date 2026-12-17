import { Button, Modal } from '@mantine/core';
import { ArrowRight, ArrowUp, ChevronLeft, MessageCircleQuestion } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { readQuestionDraft, saveQuestionDraft } from './question-draft';
import type { ClarificationQuestion } from '../../../packages/web-model/src/clarification';
import './clarification-dialog.css';

export type QuestionAnswer = { question: string; answer: string };

export function continueInstruction(instruction: string, answers: QuestionAnswer[]) {
  return [instruction, ...answers.map(item => item.question + ' — ' + item.answer.trim())].join('\n');
}

type Choice = { index: number; custom: string };
type Props = {
  questions: ClarificationQuestion[];
  draftId: string;
  startOpen?: boolean;
  disabled?: boolean;
  onAnswer: (answers: QuestionAnswer[]) => void;
};

export function separateMeasurements(questions: ClarificationQuestion[]) {
  const axes: [RegExp,string][] = [[/ширин/iu,'Ширина'],[/высот/iu,'Высота'],[/глубин/iu,'Глубина']];
  return questions.flatMap(item => {
    if (item.unit !== 'mm' || item.options) return [item];
    const fields = axes.filter(([pattern]) => pattern.test(item.question));
    return fields.length < 2 ? [item] : fields.map(([,question]) => ({ question, unit:'mm' as const }));
  });
}

export function ClarificationDialog({ questions: supplied, draftId, disabled, onAnswer, startOpen = true }: Props) {
  const questions: ClarificationQuestion[] = separateMeasurements(supplied);
  const name = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const submitted = useRef(false);
  const key = 'answers:' + draftId;
  const fingerprint = JSON.stringify(questions);
  const [draft] = useState(() => {
    const data = readQuestionDraft<{fingerprint: string; step: number; choices: Choice[]; opened: boolean}>(key);
    return data?.fingerprint === fingerprint && Number.isInteger(data.step) && data.step >= 0 &&
      data.step < questions.length && Array.isArray(data.choices) && data.choices.length === questions.length &&
      data.choices.every(c => typeof c?.custom === 'string' && Number.isInteger(c.index)) ? data : undefined;
  });
  const [opened, setOpened] = useState(draft?.opened ?? startOpen);
  const [step, setStep] = useState(draft?.step ?? 0);
  const [choices, setChoices] = useState<Choice[]>(() => draft?.choices ?? questions.map(q => ({
    index: q.options?.length ? -2 : -1, custom: '',
  })));
  useEffect(() => {
    saveQuestionDraft(key, { fingerprint, choices, opened, step });
  }, [key, fingerprint, choices, opened, step]);
  const current = questions[step];
  const options = current.options ?? [];
  const choice = choices[step];
  const last = step === questions.length - 1;
  const answers = questions.map(({ question, unit, options }, i) => {
    const { custom, index } = choices[i];
    let answer = index === -1 ? custom.trim() : options?.[index]?.label ?? '';
    if (unit === 'mm' && index === -1) answer = /^\d{1,6}(?:[.,]\d)?$/u.test(answer) ? answer + ' мм' : '';
    return { question, answer };
  });
  const ready = !!answers[step].answer && (!last || answers.every(item => !!item.answer));

  function select(index: number, custom = choice.custom) {
    setChoices(previous => previous.map((entry, i) => i === step ? { index, custom } : entry));
  }

  function go(next: number) {
    setStep(next);
    window.requestAnimationFrame(() => document.getElementById(name + '-question')?.focus());
  }

  function close() {
    setOpened(false);
    opener.current?.focus({ preventScroll: true });
  }

  return <>
    <button className="question-open" type="button" ref={opener} disabled={disabled}
      aria-haspopup="dialog" onClick={() => { submitted.current = false; setOpened(true); }}>
      <MessageCircleQuestion size={16} aria-hidden="true" />
      {!startOpen ? 'Ввести размер' : questions.length === 1 ? 'Ответить на вопрос' : 'Ответить на вопросы'}
    </button>
    <Modal opened={opened} onClose={close} centered size={520} radius="lg" xOffset={10} yOffset={12}
      classNames={{ content: 'pero-dialog question-dialog', header: 'pero-dialog-header', title: 'question-title' }}
      closeButtonProps={{ 'aria-label': 'Отложить ответ' }}
      title={<span><MessageCircleQuestion size={18} aria-hidden="true" /> Уточнение
        {questions.length > 1 && <span className="question-count">{step + 1} из {questions.length}</span>}</span>}>
      <form className="question-form" onSubmit={event => {
        event.preventDefault();
        if (disabled || !ready || submitted.current) return;
        if (!last) return go(step + 1);
        submitted.current = true;
        setOpened(false);
        onAnswer(answers);
      }}>
        <div key={step} role="group" aria-labelledby={name + '-question'} className="question-fields">
          <h3 id={name + '-question'} tabIndex={-1} data-autofocus aria-live="polite">{current.question}</h3>
          {options.map((option, i) => <label className="question-choice" key={i}>
            <input type="radio" name={name} disabled={disabled} checked={choice.index === i} onChange={() => select(i)} />
            <span className="question-copy">
              <strong>{option.label}{option.recommended && <span className="question-recommended">Рекомендуется</span>}</strong>
              <span>{option.description}</span>
            </span>
          </label>)}
          {current.unit === 'mm' ? <label className="question-mm">
            <strong>Размер, мм</strong>
            <input type="text" inputMode="decimal" value={choice.custom} disabled={disabled}
              placeholder="В миллиметрах" maxLength={8} onChange={event => select(-1, event.currentTarget.value)} />
            {choice.custom && !answers[step].answer && <span role="alert">Введите число с точностью до 0,1 мм.</span>}
          </label> : <div className="question-custom" data-selected={choice.index === -1}>
            <label>
              {options.length > 0 && <input type="radio" name={name} disabled={disabled} checked={choice.index === -1}
                onChange={() => select(-1)} onClick={() => input.current?.focus()} />}
              <strong>Свой ответ</strong>
            </label>
            <textarea ref={input} rows={2} placeholder="Напишите свой вариант…" aria-label="Свой ответ"
              value={choice.custom} disabled={disabled} maxLength={1500}
              onClick={() => select(-1)} onChange={event => select(-1, event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }} />
          </div>}
        </div>
        <footer>
          {step > 0 ? <Button type="button" variant="subtle" color="gray" onClick={() => go(step - 1)}
            leftSection={<ChevronLeft size={16} aria-hidden="true" />}>Назад</Button> :
            <Button type="button" variant="subtle" color="gray" onClick={close}>Позже</Button>}
          <Button type="submit" disabled={!ready || disabled} rightSection={last ?
            <ArrowUp size={16} aria-hidden="true" /> : <ArrowRight size={16} aria-hidden="true" />}>
            {last ? 'Ответить' : 'Далее'}
          </Button>
        </footer>
      </form>
    </Modal>
  </>;
}
