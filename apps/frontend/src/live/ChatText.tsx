import type { ReactNode } from 'react';

// Текст ответа не создаёт элементы HTML, внешние ссылки или загрузки.
export function displayText(value: string) {
  return value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?:(?:https?|s?ftp|file):\/\/|www\.|\/\/)[^\s<>"']+/giu, 'ссылка')
    .replace(/(?:^|\s)[·•](?:\s|$)/gu, ' ');
}

function reference(address: string) {
  try {
    const url = new URL(address);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    url.search = '';
    if (!/^#page=\d+$/i.test(url.hash)) url.hash = '';
    return url.href;
  } catch {
    return '';
  }
}

// Разметка не меняет копируемый текст, включая разделители тысяч и дробную часть.
export function withDimensions(value:string) {
  const size=/(?<![\p{L}\d])(\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?(?:\s*[×хx]\s*\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?){0,2}\s*мм)(?!\p{L})/giu;
  return value.split(size).map((text,index)=>index%2
    ? <span className="lc-dimension" key={index}>{text}</span> : text);
}

function inline(value: string) {
  // Источник остаётся копируемым текстом. Ссылок с параметрами доступа и удалённых картинок нет.
  const clean = value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, title: string, address: string) => {
      const url = reference(address);
      return url ? title + ' (' + url + ')' : title;
    })
    .replace(/https?:\/\/[^\s<>"')]+/giu, address => reference(address))
    .replace(/(?:^|\s)[·•](?:\s|$)/gu, ' ');
  return clean.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4)
      return <strong key={index}>{withDimensions(part.slice(2, -2))}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
      return <code key={index}>{part.slice(1, -1)}</code>;
    return withDimensions(part);
  });
}

function cells(text: string) {
  return text.replace(/^\||\|$/g, '').split('|').map(s => s.trim());
}

export function ChatText({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(s => s.trim());
  const blocks: ReactNode[] = [];
  let fenced = false;
  const list = /^(?:[-*+] |\d+[.)] )/;
  for (let i = 0; i < lines.length;) {
    const key = i;
    const value = lines[i++];
    if (value.startsWith('```') || value.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !value || /^(-{3,}|\*{3,})$/.test(value)) continue;
    if (/^#{1,6}\s/.test(value)) {
      blocks.push(<h4 key={key}>{inline(value.replace(/^#+\s+/, ''))}</h4>);
    } else if (value.includes('|') && lines[i]?.includes('|') && cells(lines[i]).every(s => /^:?-{2,}:?$/.test(s))) {
      const header = cells(value);
      const rows: string[][] = [];
      ++i;
      while (i < lines.length && lines[i].includes('|')) rows.push(cells(lines[i++]));
      blocks.push(
        <div className="lc-table" key={key} tabIndex={0}>
          <table>
            <thead><tr>{header.map((c, j) => <th key={j} scope="col">{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((row, j) => <tr key={j}>
              {row.map((c, k) => <td key={k}>{inline(c)}</td>)}
            </tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (list.test(value)) {
      const ordered = /^\d/.test(value);
      const LineList = ordered ? 'ol' : 'ul';
      const items = [value];
      while (i < lines.length && list.test(lines[i]) && /^\d/.test(lines[i]) === ordered) items.push(lines[i++]);
      blocks.push(<LineList key={key}>
        {items.map((s, j) => <li key={j}>{inline(s.replace(list, ''))}</li>)}
      </LineList>);
    } else {
      blocks.push(<p key={key}>{inline(value)}</p>);
    }
  }
  return <div className="lc-markdown">{blocks}</div>;
}
