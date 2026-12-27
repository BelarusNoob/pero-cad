import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

function check(value) {
  if (!value) throw new Error('Неполный протокол БАЗИС.')
}

function samePath(actual, expected) {
  const clean = path => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path
  return clean(actual) === clean(expected)
}

function validate(batch, actions, ids) {
  const id = batch.request_id
  check(typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id))
  check(!ids.has(id))
  ids.add(id)
  // Исполнитель помечает diagnostic_script как changed независимо от тела скрипта.
  check(batch.protocol_version === 1 && batch.ok === true && batch.state === 'succeeded' && batch.partial === false &&
    batch.mutation_state === 'changed' && !batch.error && batch.completed_count === actions.length &&
    Array.isArray(batch.results) && batch.results.length === actions.length)
  return batch.results.map((entry, i) => {
    check(entry.index === i && entry.action === actions[i] && entry.status === 'succeeded' &&
      !entry.error && entry.result.ok === true && !entry.result.error)
    return entry.result
  })
}

// Сопоставляем второй, более подробный снимок с деревом, прочитанным сразу после открытия.
function corroborate(inspection, snapshot) {
  check(inspection.units === 'mm' && inspection.truncated === false && equal(inspection.unavailable_fields, []))
  check(inspection.count === inspection.object_count && inspection.count === snapshot.object_count &&
    inspection.root_count === snapshot.root_count && inspection.panel_count === snapshot.panel_count &&
    Array.isArray(inspection.objects) && Array.isArray(snapshot.objects) && inspection.objects.length === inspection.count &&
    snapshot.objects.length === inspection.count && inspection.count > 0 && inspection.count <= 10000)
  for (const [i, row] of snapshot.objects.entries()) {
    const seen = inspection.objects[i]
    const type = row.is_list ? 'list' : row.type === 'panel' ? 'panel' : 'object'
    // У непанельных объектов и списков БАЗИС может не предоставлять приведение или внешний вид.
    check(Array.isArray(seen.unavailable_fields) && seen.unavailable_fields.every(field =>
      type !== 'panel' && (field === 'AsPanel' || field === 'Material')))
    check(seen.path === row.path && seen.parent_path === (row.parent_path ?? '') &&
      seen.uid === row.uid && seen.name === row.name && seen.type === type &&
      equal(seen.position, row.position) && equal(seen.bounds, row.bounds))
    if (type === 'panel') {
      check(seen.thickness === row.thickness && seen.bent === row.bent && seen.material === row.material &&
        seen.contour.count === row.contour.elements.length && seen.contour.width === row.contour.width &&
        seen.contour.height === row.contour.height)
    }
  }
}

export function checkJournal({directory, stage, ids, since, expected, open, journal, snapshot}) {
  check(open.server.name === 'bazis-batch-bridge' && open.tool === 'bazis_execute_batch' && open.response.isError === false)
  const {structuredContent, content} = open.response
  check(Array.isArray(content) && content.length === 1 && content[0].type === 'text' &&
    equal(JSON.parse(content[0].text), structuredContent))
  const [load, inspect] = validate(structuredContent, ['load_model', 'inspect_model'], ids)
  check(load.verification === 'API call completed' && samePath(load.filepath, expected.model) &&
    samePath(inspect.model_filename, expected.model))
  validate(journal.execution, ['diagnostic_script'], ids)
  check(journal.ok === true && journal.request_id === journal.execution.request_id &&
    journal.request_id === snapshot.request_id && journal.result_encoding === 'utf-8-sig' &&
    Number.isFinite(journal.started_at) && journal.started_at * 1000 >= since && journal.started_at * 1000 <= Date.now() + 1 &&
    samePath(journal.script, join(directory, stage + '.js')) && samePath(journal.result_path, expected.result) &&
    equal(journal.result, snapshot))
  check(snapshot.schema === 2 && snapshot.ok === true && snapshot.units === 'mm' && snapshot.tree_complete === true &&
    snapshot.uid_complete === true && equal(snapshot.issues, []) && snapshot.truncated !== true &&
    equal(snapshot.capture, expected.capture) && samePath(snapshot.model_filename, expected.model))
  corroborate(inspect, snapshot)
}
