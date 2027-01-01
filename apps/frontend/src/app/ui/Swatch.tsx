import './Swatch.css';
/** Образец цвета 41 × 28 к варианту ответа; подпись для средств доступности. */
export function Swatch({ color, label }: { color: string; label?: string }) {
  return <span className="ui-swatch" role="img" aria-label={label ?? 'Образец цвета'} style={{ background: color }} />;
}

/** Иллюстрация 58 × 45 к варианту ответа или миниатюра. */
export function Thumb({ src, alt, className }: { src: string; alt: string; className?: string }) {
  return <img className={'ui-thumb' + (className ? ' ' + className : '')} src={src} alt={alt} loading="lazy" decoding="async" />;
}
