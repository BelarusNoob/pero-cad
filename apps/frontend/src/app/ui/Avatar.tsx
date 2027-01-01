import './Avatar.css';

/** Аватар по имени: первая буква; декоративный, имя читает соседний текст. */
export function Avatar({ name, className }: { name: string; className?: string }) {
  const letter = ([...name.trim()][0] ?? '?').toUpperCase();
  return <span className={'ui-avatar' + (className ? ' ' + className : '')} aria-hidden="true">{letter}</span>;
}
