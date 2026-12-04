export const viewerShortcuts = [
  { action: 'xray', key: 'x', russian: 'ч', shift: false, label: 'Рентген' },
  { action: 'ruler', key: 'm', russian: 'ь', shift: false, label: 'Линейка' },
  { action: 'hide', key: 'h', russian: 'р', shift: false, label: 'Выбрать / скрыть' },
  { action: 'fronts', key: 'd', russian: 'в', shift: false, label: 'Скрыть фасады' },
  { action: 'backs', key: 'b', russian: 'и', shift: false, label: 'Скрыть задники' },
  { action: 'restore', key: 'h', russian: 'р', shift: true, label: 'Показать скрытое' },
  { action: 'fasteners', key: 'l', russian: 'д', shift: false, label: 'Подсветить крепёж' },
  { action: 'motions', key: 'a', russian: 'ф', shift: false, label: 'Открыть или закрыть блоки' },
] as const;

export function viewerShortcut(event: Pick<KeyboardEvent, 'code' | 'key' | 'shiftKey'>) {
  const key = (event.code.startsWith('Key') ? event.code.slice(3) : event.key).toLocaleLowerCase('ru');
  return viewerShortcuts.find(item => (item.key === key || item.russian === key) && item.shift === event.shiftKey)?.action;
}
