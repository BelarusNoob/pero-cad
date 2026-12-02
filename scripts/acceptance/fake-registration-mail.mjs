import { createServer } from 'node:http';

const key = process.env.PERO_ACCEPTANCE_MAIL_KEY;
if (!key) throw new Error('Для почтовой проверки задайте ключ изолированного приёмника.');
const inbox = new Map();
const exampleAddress = /^[a-z0-9-]+@example\.test$/u;

createServer(async (request, response) => {
  const address = new URL(request.url, 'http://127.0.0.1:5539');
  if (request.method === 'GET' && address.pathname === '/status') return response.writeHead(200).end();
  if (request.method === 'GET' && address.pathname === '/inbox') {
    const message = inbox.get(address.searchParams.get('to'));
    return response.writeHead(message ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(message ?? {}));
  }
  if (request.method !== 'POST' || address.pathname !== '/emails' || request.headers.authorization !== `Bearer ${key}`) {
    return response.writeHead(401).end();
  }
  try {
    let data = '';
    for await (const chunk of request) {
      data += String(chunk);
      if (data.length > 10_000) throw Error();
    }
    const message = JSON.parse(data);
    if (!Array.isArray(message.to) || message.to.length !== 1 || typeof message.to[0] !== 'string' ||
      !exampleAddress.test(message.to[0]) || typeof message.text !== 'string' || inbox.size >= 32) throw Error();
    inbox.set(message.to[0], { text: message.text });
    return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"local-acceptance"}');
  } catch {
    return response.writeHead(400).end();
  }
}).listen(5539, '127.0.0.1');
