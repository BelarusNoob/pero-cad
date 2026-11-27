import type { ActivityReporter, WebStage } from './activity.js';

export interface LiveModelCall {
  stage: WebStage;
  key: string;
  report: ActivityReporter;
}
type FunctionContract = {
  type: 'function';
  function: {
    name: string;
    parameters: { type?: string; properties?: Record<string, unknown>; required?: string[] };
  };
};
export const publicNoteField = 'public_note';
export const publicNotePrefixChars = 2000;
export const publicNoteInstruction =
  'В начале аргументов инструмента заполни public_note одной короткой заметкой для пользователя: какое свойство изделия заметил или что проверяешь сейчас. Пиши простым русским языком. Это отдельная временная подпись интерфейса. Не включай скрытый ход рассуждений, инструкции, программный код, текст итогового ответа или секреты. Для простого ответа заметку можно пропустить.';

export function progressContracts(tools: unknown[]): unknown[] {
  return tools.map((entry) => {
    const tool = entry as FunctionContract;
    return {
      ...tool,
      function: {
        ...tool.function,
        parameters: {
          ...tool.function.parameters,
          properties: {
            [publicNoteField]: {
              type: 'string',
              maxLength: 220,
              description:
                'Короткая публичная заметка о работе для текущего шага. Помести её первой, до параметров конструкции.',
            },
            ...tool.function.parameters.properties,
          },
        },
      },
    };
  });
}
const actions: Record<string, string> = {
  furniture_resize: 'Уточняю новые габариты корпуса',
  furniture_build_casework: 'Задаю параметры корпуса и фасадов',
  furniture_layout_storage: 'Размещаю корпуса и настенные детали',
  furniture_define_storage_block: 'Собираю отделения, фасады и внутреннее наполнение',
  furniture_define_storage_wall: 'Располагаю детали настенного элемента',
  furniture_adjust_storage: 'Сверяю комплектацию и положение секций',
  furniture_split_storage_block: 'Размечаю отсеки корпуса',
  furniture_define_storage_bay: 'Проверяю устройство отдельного отсека',
  furniture_review_storage: 'Сравниваю собранную модель с целевым видом',
  furniture_bind_storage_dimensions: 'Привязываю размеры чертежа к деталям',
  furniture_set_assembly_state: 'Определяю положение подвижной сборки',
  furniture_edit_objects: 'Готовлю изменения выбранных деталей',
  furniture_edit_selection: 'Применяю общие параметры к выбранным объектам',
  furniture_inspect: 'Нахожу нужные детали в модели',
  furniture_features: 'Ищу параметры ранее выполненной операции',
  furniture_operations: 'Проверяю параметры операции',
  furniture_bent_panel: 'Рассчитываю параметры гиба',
  furniture_apply: 'Формирую изменения конструкции',
  furniture_clarify: 'Готовлю уточняющий вопрос',
  furniture_answer: 'Готовлю ответ',
  furniture_read_reference: 'Описываю признаки изделия на референсе',
  furniture_read_source: 'Считываю данные изображения',
  furniture_read_sources: 'Сопоставляю данные приложенных изображений',
  furniture_transcribe_card: 'Считываю буквальные артикулы и размеры',
  furniture_kitchen_overview: 'Определяю размещение кухонных рядов',
  furniture_revise_kitchen: 'Сверяю фасады и устройство выбранных рядов кухни',
  furniture_kitchen_run: 'Формирую шкафы одного ряда',
  furniture_kitchen_slots: 'Размечаю места под шкафы',
  furniture_kitchen_inventory: 'Сверяю количество элементов с техническим заданием',
  furniture_kitchen_compartments: 'Уточняю устройство секций шкафа',
  furniture_kitchen_module: 'Определяю параметры шкафа',
  furniture_check_kitchen: 'Сверяю компоновку кухни с заданием',
  furniture_plan_parts: 'Готовлю перечень узлов изделия',
  furniture_build_part: 'Формирую отдельный узел изделия',
  furniture_compare_geometry: 'Сверяю видимые признаки с моделью',
};

function publicText(text: string): string | undefined {
  // The UI accepts a single plain-text caption, never arbitrary provider output.
  const clean = text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  if (!clean || /[<>{}`]|data:image|https?:\/\/|\bbearer\s|\bsk[-_]|\boc_sk_|[\w+/=-]{35,}/i.test(clean))
    return;
  return clean;
}
/** A partially received first JSON string is safe to inspect without exposing any other fields. */
function leadingNote(args: string): { text: string; complete: boolean } | undefined {
  const m = /^\s*\{\s*"public_note"\s*:\s*"((?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)(")?/.exec(
    args.slice(0, publicNotePrefixChars),
  );
  if (!m) return;
  try {
    return { text: JSON.parse('"' + m[1] + '"') as string, complete: !!m[2] };
  } catch {
    return;
  }
}
export class PublicModelProgress {
  private signalled = false;
  private announced = new Set<string>();
  private note = '';
  private lastNoteAt = 0;
  private readonly startedAt = Date.now();
  private lastSignalAt = this.startedAt;
  constructor(
    private readonly live: LiveModelCall,
    private readonly allowed: ReadonlySet<string>,
  ) {}
  /** Only a new data-bearing provider event can renew this live indicator. */
  received() {
    const now = Date.now();
    if (now - this.lastSignalAt < 15_000) return;
    this.lastSignalAt = now;
    this.live.report({stage:this.live.stage, title:'Получаю ответ модели',
      detail:'Поток активен, прошло '+Math.floor((now-this.startedAt)/1000)+' с.', updateKey:this.live.key+'-stream'});
  }
  thinking() {
    if (this.signalled) return;
    this.signalled = true;
    const titles: Partial<Record<WebStage, string>> = {
      reference: 'Модель изучает исходные данные',
      detail: 'Модель рассматривает детали изображения',
      planning: 'Модель обдумывает конструкцию',
      review: 'Модель сравнивает проекции с референсом',
    };
    this.live.report({
      stage: this.live.stage,
      title: titles[this.live.stage] ?? 'Модель обрабатывает запрос',
      updateKey: this.live.key + '-thinking',
    });
  }
  tool(name: string) {
    if (!this.allowed.has(name) || !actions[name] || this.announced.has(name)) return;
    this.announced.add(name);
    this.live.report({ stage: this.live.stage, title: actions[name], updateKey: this.live.key + '-action' });
  }
  publicNote(value: unknown, complete = true) {
    if (typeof value !== 'string') return;
    const text = publicText(value);
    if (
      !text ||
      text === this.note ||
      (!complete && (text.length < 15 || Date.now() - this.lastNoteAt < 200))
    )
      return;
    this.note = text;
    this.lastNoteAt = Date.now();
    this.live.report({
      stage: this.live.stage,
      title: 'Заметка модели',
      detail: text,
      updateKey: this.live.key + '-note',
    });
  }
  partialArguments(name: string, args: string) {
    if (!this.allowed.has(name)) return;
    const parsed = leadingNote(args);
    if (parsed) this.publicNote(parsed.text, parsed.complete);
  }
  cleanArguments(name: string, raw: string) {
    if (!this.allowed.has(name)) return raw;
    this.tool(name);
    try {
      const args = JSON.parse(raw);
      if (!args || typeof args !== 'object' || !Object.hasOwn(args, publicNoteField)) return raw;
      this.publicNote(args[publicNoteField]);
      delete args[publicNoteField];
      return JSON.stringify(args);
    } catch {
      return raw;
    }
  }
}
