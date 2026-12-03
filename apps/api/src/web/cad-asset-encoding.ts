import { pipeline, Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import type { FastifyReply, onSendHookHandler } from 'fastify';

type Coding = 'gzip' | 'zstd';
type Header = string | string[] | number | undefined;

const minimumBytes = 64 * 1024;
const blockBytes = 64 * 1024;
const encodingEntry = /^(gzip|zstd|identity)(?:[ \t]*;[ \t]*q[ \t]*=[ \t]*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/iu;

const headerText = (value: Header): string => Array.isArray(value) ? value.join(', ') : String(value ?? '');
const headerEntries = (value: Header): string[] => headerText(value).split(',').map(part => part.trim());

function chooseEncoding(header: Header): Coding | undefined {
  const weights = new Map<string, number>();
  for (const entry of headerEntries(header)) {
    const match = encodingEntry.exec(entry);
    if (!match) continue;
    const coding = match[1].toLowerCase(), quality = Number(match[2] ?? '1');
    weights.set(coding, Math.min(quality, weights.get(coding) ?? 1));
  }
  const gzip = weights.get('gzip') ?? 0;
  const zstd = typeof zlib.createZstdCompress === 'function' ? weights.get('zstd') ?? 0 : 0;
  const preferred = Math.max(gzip, zstd);
  if (!preferred || (weights.get('identity') ?? 0) > preferred) return undefined;
  return zstd >= gzip ? 'zstd' : 'gzip';
}

function varyByEncoding(reply: FastifyReply) {
  const vary = headerEntries(reply.getHeader('vary')).filter(Boolean);
  if (vary.some(name => name === '*' || name.toLowerCase() === 'accept-encoding')) return;
  reply.header('Vary', [...vary, 'Accept-Encoding'].join(', '));
}

function* bufferBlocks(bytes: Buffer) {
  for (let offset = 0; offset < bytes.length; offset += blockBytes) yield bytes.subarray(offset, offset + blockBytes);
}

function encode(payload: Buffer | Readable, coding: Coding, reply: FastifyReply) {
  const compressed = coding === 'zstd' ? zlib.createZstdCompress()
    : zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED });
  const source = Buffer.isBuffer(payload) ? Readable.from(bufferBlocks(payload), { objectMode: false }) : payload;
  reply.header('Content-Encoding', coding);
  reply.removeHeader('Content-Length');
  compressed.on('error', () => {
    // Если источник отказал до первого байта, Fastify отправит обычную JSON-ошибку.
    if (!reply.raw.headersSent) reply.removeHeader('Content-Encoding');
  });
  // Fastify закрывает поток ответа при разрыве соединения. pipeline закрывает и источник.
  pipeline(source, compressed, () => {});
  return compressed;
}

function compressionHook(mime: string): onSendHookHandler {
  return (request, reply, payload, done) => {
    const contentType = headerText(reply.getHeader('content-type')).split(';', 1)[0].trim().toLowerCase();
    if (contentType !== mime || request.method !== 'GET' || reply.statusCode !== 200 || request.headers.range !== undefined ||
        reply.hasHeader('content-range') || reply.hasHeader('content-encoding') || reply.hasHeader('etag') ||
        headerEntries(reply.getHeader('cache-control')).some(entry => entry.toLowerCase() === 'no-transform') ||
        (!Buffer.isBuffer(payload) && !(payload instanceof Readable))) return done(null, payload);
    const size = Buffer.isBuffer(payload) ? payload.length : Number(reply.getHeader('content-length'));
    if (Number.isFinite(size) && size < minimumBytes) return done(null, payload);
    varyByEncoding(reply);
    const coding = chooseEncoding(request.headers['accept-encoding']);
    return done(null, coding ? encode(payload, coding, reply) : payload);
  };
}

export const compressGlbOnSend = compressionHook('model/gltf-binary');
export const compressOfflineZipOnSend = compressionHook('application/zip');
