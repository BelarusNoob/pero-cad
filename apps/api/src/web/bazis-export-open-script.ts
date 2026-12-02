const messages = {
  choose: 'Создайте и выберите новую пустую папку для экспорта модели PERO.',
  api: 'В этой версии БАЗИС недоступны необходимые функции сохранения модели.',
  occupied: 'Выберите новую папку. В выбранной папке уже есть файлы экспорта.',
  model: 'Не удалось прочитать дерево модели или превышен предел обхода.',
  save: 'БАЗИС не подтвердил сохранение модели.',
  capture: 'БАЗИС не подтвердил сохранение списка материалов.',
};

export function renderBazisOpenModelScript(): Buffer {
  const ascii = JSON.stringify(messages).replace(/[\u007f-\uffff]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return Buffer.from('(function () {\nvar messages = ' + ascii + ';\n' + runtime + '\n})();\n', 'ascii');
}

// Экспорт использует те же свойства дерева, что и обход bazisEntries в нативном мосте.
const runtime = String.raw`
function requireState(condition, message) {
  if (!condition) throw new Error(message);
}
function read(object, key) {
  if (!object) return null;
  try { return object[key]; } catch (error) { return null; }
}
function hasText(value) {
  return typeof value === 'string' && /\S/.test(value) && value.indexOf('\u0000') === -1;
}
function asciiJson(value) {
  if (value === null || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    return '"' + value.replace(/[\\"\x00-\x1f\u007f-\uffff]/g, function (char) {
      return '\\u' + ('0000' + char.charCodeAt(0).toString(16)).slice(-4);
    }) + '"';
  }
  var items = [], i, key;
  if (value instanceof Array) {
    for (i = 0; i < value.length; i++) items.push(asciiJson(value[i]));
    return '[' + items.join(',') + ']';
  }
  for (key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) items.push(asciiJson(key) + ':' + asciiJson(value[key]));
  }
  return '{' + items.join(',') + '}';
}
function captureMaterials(model) {
  var materials = [], unavailable = [], seen = {}, ancestors = [], visited = 0;
  function record(object, objectPath) {
    var materialName = read(object, 'MaterialName');
    if (!hasText(materialName)) materialName = null;
    var material = read(object, 'Material');
    if (!material && !materialName) return;
    var texturePath = read(material, 'Path');
    if (texturePath === '') return;
    if (!materialName || !hasText(texturePath)) {
      unavailable.push({objectPath: objectPath, materialName: materialName,
        reason: !material ? 'material-unavailable' : !hasText(texturePath) ? 'texture-path-unavailable' : 'material-name-unavailable'});
      return;
    }
    var key = '@' + materialName + '\u0000' + texturePath;
    if (seen[key]) return;
    seen[key] = true;
    materials.push({materialName: materialName, texturePath: texturePath});
  }
  function walk(list, parent, depth) {
    requireState(list && depth <= 32, messages.model);
    for (var a = 0; a < ancestors.length; a++) requireState(ancestors[a] !== list, messages.model);
    ancestors.push(list);
    var count = list.Count, objects = list.Objects;
    requireState(typeof count === 'number' && isFinite(count) && count >= 0 && count % 1 === 0 && objects, messages.model);
    for (var i = 0; i < count; i++) {
      var object = objects[i], objectPath = parent ? parent + '/' + i : String(i);
      requireState(object && ++visited <= 5000, messages.model);
      record(object, objectPath);
      if (object.List === true) {
        var nested = object.AsList;
        walk(typeof nested === 'function' ? object.AsList() : nested, objectPath, depth + 1);
      }
    }
    ancestors.pop();
  }
  walk(model, '', 0);
  var result = {format: 'pero-bazis-open-model', version: 1, modelFile: 'model.b3d', materials: materials};
  if (unavailable.length) result.unavailable = unavailable;
  return asciiJson(result);
}

requireState(typeof system !== 'undefined' && system && typeof system.askFolder === 'function' &&
  typeof system.fileExists === 'function' && typeof system.writeTextFile === 'function' &&
  typeof Action !== 'undefined' && Action && typeof Action.SaveModel === 'function', messages.api);
var folder = system.askFolder(messages.choose, '');
if (!folder) return;
requireState(typeof folder === 'string' && typeof Model !== 'undefined', messages.api);
folder = folder.replace(/[\\/]+$/, '');
var modelFile = folder + '/model.b3d', captureFile = folder + '/pero-open-model.json';
requireState(!system.fileExists(modelFile) && !system.fileExists(captureFile), messages.occupied);
var capture = captureMaterials(Model);
requireState(!system.fileExists(modelFile) && !system.fileExists(captureFile), messages.occupied);
requireState(Action.SaveModel(modelFile) !== false && system.fileExists(modelFile), messages.save);
requireState(!system.fileExists(captureFile), messages.occupied);
requireState(system.writeTextFile(captureFile, capture) !== false && system.fileExists(captureFile), messages.capture);
`;
