import type { FastifyRequest } from 'fastify';
import { WebError } from './types.js';

const fileLimit = 32 * 1024 * 1024;
const commandLimit = 256 * 1024;
const headerLimit = 4096;
const bodyLimit = fileLimit + commandLimit + 3 * headerLimit;
const badForm = () => new WebError(400, 'Передайте одной формой задание сборки и один образец B3D.');
const tooLarge = () => new WebError(413, 'Допустим образец B3D до 32 МиБ и задание до 256 КиБ.');

async function receive(request: FastifyRequest) {
  const size = Number(request.headers['content-length'] ?? bodyLimit);
  if (!Number.isSafeInteger(size) || size > bodyLimit) throw tooLarge();
  if (size <= 0) throw badForm();
  const stream = request.raw;
  const timer = setTimeout(() => stream.destroy(), 120_000).unref();
  try {
    let used = 0;
    const body = Buffer.allocUnsafe(size);
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) throw badForm();
      if (chunk.length > size - used) throw tooLarge();
      used += chunk.copy(body, used);
    }
    if (request.headers['content-length'] !== undefined && used !== size) throw badForm();
    return body.subarray(0, used);
  } catch (error) {
    throw error instanceof WebError ? error : badForm();
  } finally {
    clearTimeout(timer);
  }
}

// Принимаем только две обычные части браузерной FormData. Один раз разбираем исходные
// байты, чтобы не потерять дубли ключей, ошибочные UTF-8 и хвост за последней границей.
function partName(header: string) {
  const lines = header.split('\r\n');
  const disposition = lines.find(line => /^content-disposition:/iu.test(line));
  const type = lines.find(line => /^content-type:/iu.test(line));
  if (!disposition || lines.length !== (type ? 2 : 1)) throw badForm();
  const attributes = disposition.replace(/^content-disposition:[ \t]*form-data;[ \t]*/iu, '');
  if (attributes === 'name="command"' && (!type ||
      /^content-type:[ \t]*(text\/plain|application\/json)(;[ \t]*charset=utf-8)?$/iu.test(type))) return 'command';
  if (/^name="reference";[ \t]*filename="[^"\\/\x00-\x1f]+[.][bB]3[dD]"$/u.test(attributes) &&
      (!type || /^content-type:[ \t]*application\/octet-stream$/iu.test(type))) return 'reference';
  throw badForm();
}

export async function receiveAssembly(request: FastifyRequest) {
  const contentType = request.headers['content-type'] ?? '';
  const token = /^multipart\/form-data[ \t]*;[ \t]*boundary=(?:"([a-z0-9._+-]{1,70})"|([a-z0-9._+-]{1,70}))$/iu.exec(contentType);
  if (!token || request.headers['content-encoding'] ||
      request.raw.rawHeaders.filter((key, i) => i % 2 === 0 && key.toLowerCase() === 'content-type').length !== 1)
    throw badForm();
  const data = await receive(request);
  const marker = Buffer.from('--' + (token[1] ?? token[2]));
  const separator = Buffer.concat([Buffer.from('\r\n'), marker]);
  if (!data.subarray(0, marker.length).equals(marker)) throw badForm();
  let at = marker.length;
  let command: string | undefined, reference: Buffer | undefined;
  for (let i = 0; i < 2; i++) {
    if (data.toString('latin1', at, at + 2) !== '\r\n') throw badForm();
    at += 2;
    const head = data.subarray(at, at + headerLimit);
    const length = head.indexOf('\r\n\r\n');
    if (length < 0) throw badForm();
    const name = partName(head.toString('latin1', 0, length));
    at += length + 4;
    const end = data.indexOf(separator, at);
    if (end <= at) throw badForm();
    if (end - at > (name === 'command' ? commandLimit : fileLimit)) throw tooLarge();
    if (name === 'reference') {
      if (reference) throw badForm();
      reference = data.subarray(at, end);
    } else {
      if (command !== undefined) throw badForm();
      try { command = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(at, end)); }
      catch { throw badForm(); }
    }
    at = end + separator.length;
  }
  if (!command || !reference || data.length - at > 4 || !['--', '--\r\n'].includes(data.toString('latin1', at)))
    throw badForm();
  return { command, reference };
}
