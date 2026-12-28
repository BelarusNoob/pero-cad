import { FileError, destination, exporterPath, occupied, publish, readRevision } from './revision-files.mjs'

async function main(args) {
  if (args.length < 2 || args.length > 3)
    throw new FileError('Укажите папку v001, полный путь к новому ЭСКИЗ-модель.b3d и при необходимости requirements.json.')
  const [revision, output, measurements] = args
  const target = await destination(output)
  const inputs = new Map()
  const input = await readRevision(revision, measurements, inputs)
  const executable = await exporterPath()
  const {exportApprovalSketch} = await import('../../apps/api/src/web/approval3d-sketch.ts')
  const {b3dExport} = await import('../../apps/api/src/web/export.ts')
  const {WebError} = await import('../../apps/api/src/web/types.ts')
  const {bytes, report} = await exportApprovalSketch(input, b3dExport(executable))
    .catch(error => {
      if (error instanceof WebError) throw new FileError(error.message)
      throw new FileError('Не удалось проверить эскиз. Проверьте редакцию и экспортёр B3D.')
    })
  await publish(target, bytes, inputs)
  return report
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))))
} catch (error) {
  const message = error instanceof FileError ? error.message :
    error.code === 'EEXIST' ? occupied : 'Не удалось выгрузить эскиз. Проверьте файлы редакции и доступ к папке.'
  console.error(JSON.stringify({error: message}))
  process.exitCode = 1
}
