import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { renderBazisOpenModelScript } from '../../apps/api/src/web/bazis-export-open-script.js';

const folder = 'C:/Экспорт/Новая папка';
const modelPath = `${folder}/model.b3d`;
const capturePath = `${folder}/pero-open-model.json`;

function nativeFixture(objects: unknown[]) {
  const files = new Map<string, string>();
  const context = {
    JSON: undefined,
    Model: { Count: objects.length, Objects: objects },
    Action: { SaveModel: vi.fn((path: string) => { files.set(path, 'native-b3d'); return true; }) },
    system: {
      askFolder: vi.fn(() => folder + '/'),
      fileExists: vi.fn((path: string) => files.has(path)),
      writeTextFile: vi.fn((path: string, value: string) => { files.set(path, value); return true; }),
    },
  };
  const bytes = renderBazisOpenModelScript();
  return { files, context, bytes, run: () => runInNewContext(bytes.toString('ascii'), context, { timeout: 1_000 }) };
}

it('сохраняет B3D и объявленные пути фактур из вложенной модели через подтверждённые операции', () => {
  const wood = { List: false, MaterialName: 'Дуб «Перо» 🌿', Material: { Path: 'D:\\Текстуры\\дуб.jpg' } };
  const paint = { List: false, MaterialName: 'Эмаль', Material: { Path: '' } };
  const unavailable = { List: false, MaterialName: 'Венге', Material: {
    get Path() { throw new Error('В текущем API значение недоступно'); },
  } };
  const group = { List: true, AsList() {
    if (this !== group) throw new Error('Потерян родитель списка');
    return { Count: 3, Objects: [wood, paint, unavailable] };
  } };
  const glass = { List: false, MaterialName: 'Стекло', Material: { Path: 'Коллекция\\стекло.png' } };
  const anotherGroup = { List: true, AsList: { Count: 1, Objects: [glass] } };
  const { bytes, context, files, run } = nativeFixture([group, wood, anotherGroup]);

  expect([...bytes].every(byte => byte < 128)).toBe(true);
  run();
  expect(context.system.askFolder).toHaveBeenCalledOnce();
  expect(context.Action.SaveModel).toHaveBeenCalledExactlyOnceWith(modelPath);
  expect(files.get(modelPath)).toBe('native-b3d');
  const capture = files.get(capturePath)!;
  expect([...capture].every(letter => letter.charCodeAt(0) < 128)).toBe(true);
  expect(JSON.parse(capture)).toEqual({
    format: 'pero-bazis-open-model', version: 1, modelFile: 'model.b3d',
    materials: [
      { materialName: wood.MaterialName, texturePath: wood.Material.Path },
      { materialName: glass.MaterialName, texturePath: glass.Material.Path },
    ],
    unavailable: [{ objectPath: '0/2', materialName: 'Венге', reason: 'texture-path-unavailable' }],
  });
  expect(context.system.fileExists.mock.calls.flat()).toEqual(expect.arrayContaining([modelPath, capturePath]));
  expect(context.system.fileExists.mock.calls.flat().every(path => path === modelPath || path === capturePath)).toBe(true);
});

it('останавливается при отмене, чужих файлах, цикле модели или неподтверждённом сохранении', () => {
  const cancelled = nativeFixture([]);
  cancelled.context.system.askFolder.mockReturnValue('');
  cancelled.run();
  expect(cancelled.context.Action.SaveModel).not.toHaveBeenCalled();
  for (const existing of [modelPath, capturePath]) {
    const shared = nativeFixture([]);
    shared.files.set(existing, 'существующий файл');
    expect(shared.run).toThrow(/новую папку/u);
    expect(shared.context.Action.SaveModel).not.toHaveBeenCalled();
    expect(shared.files.get(existing)).toBe('существующий файл');
  }
  const cycle = { List: true, AsList: { Count: 1, Objects: [] as unknown[] } };
  cycle.AsList.Objects.push(cycle);
  const invalid = nativeFixture([cycle]);
  expect(invalid.run).toThrow(/дерево модели/u);
  expect(invalid.context.Action.SaveModel).not.toHaveBeenCalled();

  const saveError = nativeFixture([]);
  saveError.context.Action.SaveModel.mockImplementation(() => false);
  expect(saveError.run).toThrow(/сохранение модели/u);
  expect(saveError.files.has(capturePath)).toBe(false);
  const silent = nativeFixture([]);
  silent.context.Action.SaveModel.mockImplementation(() => true);
  expect(silent.run).toThrow(/сохранение модели/u);
  expect(silent.context.system.writeTextFile).not.toHaveBeenCalled();
});
