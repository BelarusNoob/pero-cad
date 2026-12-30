import type {Message} from '@earendil-works/pi-ai';

export const invalidMount='Не удалось подтвердить предыдущую сборку. Проверьте выбранную редакцию и установите узлы заново.';

// Назначения берём исключительно из ответов инструментов выбранной ветви. Текст
// пользователя и свободное описание модели не могут стать планом установки.
export function mountResponse(history:readonly Message[],id:string,tool:string):unknown{
  const entries=history.filter(m=>m.role==='toolResult'&&m.toolCallId===id);
  const entry=entries[0];
  if(entries.length!==1||entry?.role!=='toolResult'||entry.toolName!==tool||entry.isError!==false||
     entry.content.length!==1||entry.content[0]?.type!=='text')throw Error(invalidMount);
  return JSON.parse(entry.content[0].text);
}
