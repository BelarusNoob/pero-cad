import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { runContainer, runPreparedVm } from '../../studio/kernel/runtime/container.js';

const cli = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => cli);
const image = 'sha256:' + 'b'.repeat(64);
const id = '1'.repeat(64);
const config = { image, runtime: 'runsc' as const };
const input = Buffer.from('{"program":"--privileged"}');
const operations = () => cli.execFile.mock.calls.map(call => call[1] as string[]);
const removed = () => expect(operations().at(-1)).toEqual(expect.arrayContaining(['rm', '--force', id]));

class Session extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();
}
let session: Session;
let run: () => void;

beforeEach(() => {
  session = new Session();
  run = () => {
    session.stdout.write('{"ok":true}\n');
    session.emit('close', 0);
  };
  cli.spawn.mockReset().mockImplementation(() => {
    queueMicrotask(run);
    return session;
  });
  cli.execFile.mockReset().mockImplementation((_file, args, _options, done) => {
    if (args.includes('inspect')) return done(null, '["/bin/sh","/vm/start.sh"]\n');
    done(null, args.includes('create') ? id + '\n' : '');
  });
});

it('задаёт неизменяемые границы расчёта и передаёт программу только через stdin', async () => {
  const result = await runContainer(config, input);
  expect(result.toString()).toBe('{"ok":true}');
  expect(session.stdin.read().toString()).toBe(input.toString() + '\n');
  expect(session.stdin.writableEnded).toBe(true);
  const [file, args, options] = cli.execFile.mock.calls[0];
  expect(args).toEqual(expect.arrayContaining(['create', '--rm', '--runtime=runsc', '--pull=never',
    '--network=none', '--user=65532:65532', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--log-driver=none', '--pids-limit=64',
    '--memory=1g', '--memory-swap=1g', '--cpus=1', expect.stringMatching(/^--tmpfs=\/tmp:.*noexec/)]));
  expect(args.at(-1)).toBe(image);
  expect(args.join(' ')).not.toMatch(/--mount|--volume|--privileged|--env|--device/);
  for (const [command, words, opts] of [...cli.execFile.mock.calls, ...cli.spawn.mock.calls]) {
    expect(command).toBe(file);
    expect(words).toContain('--config');
    expect(words).toContain('--host');
    expect(opts.env).toEqual(options.env);
    expect(Object.keys(opts.env).every(key => ['HOME', 'USERPROFILE', 'SystemRoot'].includes(key))).toBe(true);
    expect(opts.shell).toBeFalsy();
  }
  expect(cli.spawn.mock.calls[0][1]).toContain(id);
  removed();
});

it('отклоняет теги, чужой runtime и некорректные лимиты до обращения к Docker', async () => {
  for (const patch of [{ image: 'pero:local' }, { runtime: 'runc' }, { timeoutMs: Infinity }, { maxOutputBytes: -1 }]) {
    await expect(runContainer({ ...config, ...patch } as typeof config, input)).rejects.toThrow();
  }
  expect(cli.execFile).not.toHaveBeenCalled();
});

it('не отправляет программу до готовности VM и собирает один ответ по фрагментам', async () => {
  let early, request, closed;
  run = () => {
    session.stdout.write('Linux\r\nPERO_RE');
    early = session.stdin.read();
    session.stdout.write('ADY\r\n');
    request = session.stdin.read()?.toString();
    closed = session.stdin.writableEnded;
    session.stdout.write('PERO_RES');
    session.stdout.write('ULT {"name":"дуб"}\r\n[shutdown]\nPERO_OK\r\npoweroff\n');
  };
  const out = await runContainer({ image, runtime: 'vm' }, input);
  expect(operations()[0].slice(-5)).toEqual(['image', 'inspect', '--format', '{{json .Config.Entrypoint}}', image]);
  expect(early).toBeNull();
  expect(request).toBe(input.toString() + '\n');
  expect(closed).toBe(false);
  expect(out.toString()).toBe('{"name":"дуб"}');
  removed();
});

it.each(['null', '["python"]', '["/bin/sh","/vm/start.sh","other"]'])(
  'не создаёт контейнер и не отправляет исходник при неверном Entrypoint образа VM %s', async entrypoint => {
    cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(null, entrypoint));
    await expect(runContainer({ image, runtime: 'vm' }, input)).rejects.toThrow(/VM/);
    expect(operations()).toHaveLength(1);
    expect(operations()[0]).toContain('inspect');
    expect(cli.spawn).not.toHaveBeenCalled();
  });

it.each([
  'PERO_OK\n', 'PERO_READY\nPERO_RESULT {}\n',
  'PERO_READY\nPERO_RESULT {}\nPERO_RESULT {}\nPERO_OK\n',
  'PERO_READY\nPERO_READY\nPERO_RESULT {}\nPERO_OK\n',
])('отклоняет повреждённый протокол гостя %j', async output => {
  run = () => {
    session.stdout.write(output);
    session.emit('close', 0);
  };
  await expect(runContainer({ image, runtime: 'vm' }, input)).rejects.toThrow();
  removed();
});

it.each(['timeout', 'cancel', 'stderr', 'stdout', 'duplicate', 'failed', 'pipe'])(
  'удаляет свой контейнер после сбоя %s', async mode => {
    const controller = new AbortController();
    run = () => {
      if (mode === 'cancel') controller.abort();
      if (mode === 'stdout' || mode === 'stderr') session[mode].write(Buffer.alloc(1024 * 1024));
      if (mode === 'pipe') session.stdin.emit('error', new Error('закрыт канал'));
      if (mode === 'duplicate' || mode === 'failed') {
        session.stdout.write(mode === 'duplicate' ? '{}\n{}\n' : '{}\n');
        session.emit('close', mode === 'failed' ? 1 : 0);
      }
    };
    const job = runContainer({ image, runtime: 'fixture', timeoutMs: mode === 'timeout' ? 20 : 1000,
      maxOutputBytes: 32 }, input, controller.signal);
    if (mode === 'timeout' || mode === 'cancel')
      await expect(job).rejects.toMatchObject({ name: mode === 'timeout' ? 'TimeoutError' : 'AbortError' });
    else await expect(job).rejects.toThrow();
    removed();
  });

it('не создаёт контейнер при отмене до запуска', async () => {
  await expect(runContainer(config, input, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(cli.execFile).not.toHaveBeenCalled();
});

it('при отмене во время create дожидается ID и не запускает программу', async () => {
  const task = new AbortController();
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => {
    task.abort('пользователь отменил');
    done(null, id);
  });
  await expect(runContainer(config, input, task.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(cli.spawn).not.toHaveBeenCalled();
  removed();
});

it('после потери ответа rm повторяет удаление лишь для того же контейнера', async () => {
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(null, id))
    .mockImplementationOnce((_file, _args, _options, done) => done(new Error('нет ответа')))
    .mockImplementationOnce((_file, _args, _options, done) => done(null, id));
  await runContainer(config, input);
  expect(operations().filter(args => args.includes('rm'))).toHaveLength(2);
  removed();
});

it('при обрыве create ищет только метку задания и не переходит на другой runtime', async () => {
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('runsc')))
    .mockImplementationOnce((_file, _args, _options, done) => done(null, id + '\n'));
  await expect(runContainer(config, input)).rejects.toThrow(/runsc/);
  const [create, lookup] = operations();
  const label = create.find(word => word.startsWith('--label='))!.slice('--label='.length);
  expect(lookup).toContain('--filter=label=' + label);
  expect(cli.spawn).not.toHaveBeenCalled();
  removed();
});

it('дожидается позднего появления контейнера после потери ответа create', async () => {
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('потерян ответ')))
    .mockImplementationOnce((_file, _args, _options, done) => done(null, ''))
    .mockImplementationOnce((_file, _args, _options, done) => done(null, id + '\n'));
  await expect(runContainer(config, input)).rejects.toThrow(/runsc/);
  const [create, first, second] = operations();
  expect(second).toEqual(first);
  expect(first).toContain('--filter=label=' + create.find(s => s.startsWith('--label='))!.slice(8));
  removed();
});

it('после автоматического удаления не считает отсутствие контейнера ошибкой', async () => {
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(null, id))
    .mockImplementationOnce((_file, _args, _options, done) => done(new Error('удаление уже идёт')))
    .mockImplementationOnce((_file, _args, _options, done) => done(null, id))
    .mockImplementationOnce((_file, _args, _options, done) => done(new Error('контейнер уже удалён')));
  const result = await runContainer(config, input);
  expect(result.toString()).toBe('{"ok":true}');
  expect(operations().at(-1)).toContain('ls');
});

it('при ошибке удаления сохраняет отмену, идентификатор работы и причину сбоя', async () => {
  const task = new AbortController();
  run = () => task.abort();
  cli.execFile.mockImplementation((_file, args, _options, done) =>
    args.includes('rm') ? done(new Error('текст с хоста')) : done(null, id));
  const error = await runContainer(config, input, task.signal).catch(e => e);
  const job = operations()[0].find(s => s.startsWith('--label='))!.slice(8);
  expect(error).toMatchObject({ name: 'AbortError', cause: { name: 'AbortError' } });
  expect(error.message).toContain(job);
  expect(error.message).toContain('rm');
  expect(error.message).not.toContain('текст с хоста');
});

it('не удаляет неизвестный контейнер при неоднозначной сверке метки', async () => {
  const unrelated = '2'.repeat(64);
  cli.execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error('потерян ответ')))
    .mockImplementation((_file, _args, _options, done) => done(null, id + '\n' + unrelated));
  await expect(runContainer(config, input)).rejects.toThrow(/by\.peromebel\.kernel\.job=/);
  expect(operations().some(args => args.includes('rm'))).toBe(false);
});

it('передаёт буфер готовой ВМ ровно при назначении, а не при загрузке', async () => {
  let submit: ((data:Buffer)=>void) | undefined;
  run=()=>session.stdout.write('Linux\r\nPERO_READY\r\n');
  const stop = new AbortController();
  const result = runPreparedVm({image,maxOutputBytes:1024}, send=>{submit=send;}, stop.signal);
  await vi.waitFor(()=>expect(submit).toBeTypeOf('function'));
  expect(session.stdin.read()).toBeNull();
  submit!(input);
  expect(session.stdin.read().toString()).toBe(input.toString()+'\n');
  expect(()=>submit!(Buffer.from('повтор'))).toThrow();
  expect(session.stdin.read()).toBeNull();
  session.stdout.write('PERO_RESULT {}\r\nPERO_OK\r\n');
  await expect(result).resolves.toEqual(Buffer.from('{}'));
  expect(()=>submit!(input)).toThrow();
  expect(operations().filter(a=>a.includes('create'))).toHaveLength(1);
  removed();
});

it.each(['PERO_RESULT {}\nPERO_OK\n','PERO_READY\n','PERO_OK\n'])(
  'отклоняет ответ пустой ожидающей ВМ до поступления пакета %j',async line=>{
    let submit: ((data:Buffer)=>void) | undefined;
    run=()=>session.stdout.write('PERO_READY\n'+line);
    await expect(runPreparedVm({image},send=>{submit=send;},AbortSignal.timeout(2_000))).rejects.toThrow(/протокол/);
    expect(()=>submit!(input)).toThrow();
    expect(session.stdin.read()).toBeNull();
    removed();
  });

it('после отмены прогрева не передаёт опоздавшие данные, очищает именно данную машину',async()=>{
  const controller=new AbortController();
  let submit: ((data:Buffer)=>void) | undefined;
  run=()=>{session.stdout.write('PERO_READY\n');controller.abort();};
  await expect(runPreparedVm({image},send=>{submit=send;},controller.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(submit).toBeTypeOf('function');
  expect(()=>submit!(input)).toThrow();
  expect(session.stdin.read()).toBeNull();
  removed();
});

it('дожидается подтверждения автоудаления при временной занятости rm и сохраняет успешный ответ',async()=>{
  let lookups=0;
  cli.execFile.mockImplementation((_file,args,_opts,done)=>{
    if(args.includes('create'))return done(null,id);
    if(args.includes('rm'))return done(new Error('удаление в процессе'));
    if(args.includes('ls'))return done(null,++lookups<=2?id:'');
    throw Error('неожиданная команда');
  });
  const result=await runContainer(config,input);
  expect(result.toString()).toBe('{"ok":true}');
  expect(operations().filter(a=>a.includes('rm'))).toHaveLength(2);
  expect(lookups).toBe(3);
  const label=operations()[0].find(s=>s.startsWith('--label='))!.slice(8);
  expect(operations().filter(a=>a.includes('ls')).every(a=>a.includes('--filter=label='+label))).toBe(true);
});

it('не принимает смену ID во время автоматического удаления за подтверждение очистки',async()=>{
  const other='9'.repeat(64);
  let lookups=0;
  cli.execFile.mockImplementation((_file,args,_opts,done)=>{
    if(args.includes('create'))return done(null,id);
    if(args.includes('rm'))return done(new Error('удаление в процессе'));
    if(args.includes('ls'))return done(null,++lookups<3?id:other);
  });
  await expect(runContainer(config,input)).rejects.toThrow(/очистить/);
  expect(operations().some(a=>a.includes(other))).toBe(false);
  expect(lookups).toBe(3);
});
