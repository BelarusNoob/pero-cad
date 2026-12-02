import { describe, expect, it } from 'vitest';
import { cadUploadSourceName } from '../../apps/api/src/web/web-input.js';

describe('имя исходника CAD', () => {
  it('нормализует путь, регистр расширения и управляющие символы одинаково для обоих маршрутов', () => {
    expect(cadUploadSourceName(' D:\\старый архив\\Тумба\n.SKP  ')).toEqual({
      sourceName: 'Тумба.skp', sourceFormat: 'skp',
    });
    expect(cadUploadSourceName('/проект/Фасад.B3D')).toEqual({ sourceName: 'Фасад.b3d', sourceFormat: 'b3d' });
  });

  it('сохраняет безопасный Unicode и ограничивает длину без разрыва символа', () => {
    const capped = 'я'.repeat(155);
    expect(cadUploadSourceName(capped + '😀.skp').sourceName).toBe(capped + '.skp');
    expect(cadUploadSourceName('\uD800Тумба.skp').sourceName).toBe('�Тумба.skp');
  });

  it('отклоняет отсутствующее имя и другие форматы', () => {
    for (const input of [undefined, '', {}, '.skp.exe', 'детали.pro']) {
      expect(() => cadUploadSourceName(input)).toThrow('Выберите файл с расширением .b3d или .skp.');
    }
  });
});
