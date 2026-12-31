import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

type Config = {
  image: string;
  runtime: 'runsc' | 'vm' | 'fixture';
  timeoutMs?: number;
  maxOutputBytes?: number;
};

const windows = process.platform === 'win32';
const docker = windows ? String.raw`C:\Program Files\Docker\Docker\resources\bin\docker.exe` : '/usr/bin/docker';
const endpoint = windows ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const containerId = /^[a-f0-9]{64}$/;
const MiB = 1024 * 1024;

function createArgs(runtime: Config['runtime'], image: string, label: string) {
  const guest = runtime === 'vm';
  const memory = guest ? '2g' : '1g';
  return [
    'create', '-i', '--rm', '--label=' + label, '--pull=never', '--network=none', '--user=65532:65532',
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--log-driver=none',
    '--ulimit=core=0:0', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--memory=' + memory, '--memory-swap=' + memory, guest ? '--cpus=2' : '--cpus=1',
    guest ? '--pids-limit=128' : '--pids-limit=64',
    ...(runtime === 'runsc' ? ['--runtime=runsc'] : ['--runtime=runc']), image,
  ];
}

// Клиент Docker тоже запускается без профиля и переменных пользователя, включая настройки proxy.
function client(dir: string) {
  const prefix = ['--host', endpoint, '--config', dir];
  const env = windows ? { HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot } : { HOME: dir };
  const options = { cwd: dir, env, windowsHide: true };
  return {
    command: (args: string[], timeout = 15_000) => new Promise<string>((resolve, reject) => {
      execFile(docker, [...prefix, ...args], { ...options, timeout, killSignal: 'SIGKILL', maxBuffer: 4096 },
        (error, stdout) => {
          if (!error) return resolve(stdout.trim());
          // stderr клиента может содержать локальные пути. Сообщаем только операцию и код отказа.
          const reason = error.killed ? 'время ожидания истекло' : 'код ' + (error.code ?? 'неизвестен');
          reject(new Error('Ошибка Docker при выполнении ' + args[0] + ' (' + reason + ')'));
        });
    }),
    start: (id: string) => spawn(docker, [...prefix, 'start', '-ai', id], options),
  };
}

type Client = ReturnType<typeof client>;

async function findJob(cli: Client, label: string, timeout?: number): Promise<string> {
  const found = await cli.command(['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter=label=' + label], timeout);
  if (found && !containerId.test(found)) throw new Error('Неоднозначный ответ Docker при поиске задания');
  return found;
}

// Демон может закончить create уже после обрыва связи. До первого start штатный --rm ещё не действует.
async function recoverCreation(cli: Client, label: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  let failure: unknown;
  for (const delay of [0, 200, 600, 1600]) {
    if (delay) await pause(Math.min(delay, Math.max(0, deadline - Date.now())));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const id = await findJob(cli, label, remaining);
      if (id) return id;
      failure = undefined;
    } catch (error) {
      failure = error;
    }
  }
  if (failure) throw failure;
  return '';
}

async function removeJob(cli: Client, label: string, id: string) {
  const target = id || await recoverCreation(cli, label);
  if (!target) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await cli.command(['rm', '--force', '--volumes', target]);
      return;
    } catch (error) {
      // Docker мог завершить автоматическое удаление одновременно с адресным rm.
      const remaining = await findJob(cli, label);
      if (!remaining) return;
      if (remaining !== target) throw error;
      if (attempt === 1) {
        // Между die и destroy Docker может ещё показывать завершающийся --rm.
        // Больше не удаляем. Проверяем исчезновение только нашей пары метки и ID.
        for (const delay of [200, 400, 800, 1200]) {
          await pause(delay);
          const pending = await findJob(cli, label, 2000);
          if (!pending) return;
          if (pending !== target) break;
        }
        throw error;
      }
      await pause(200);
    }
  }
}

function cancellation(stop: AbortSignal): DOMException {
  return stop.reason?.name === 'TimeoutError' ? stop.reason : new DOMException('Расчёт отменён', 'AbortError');
}

type Ready = (submit: (request: Buffer) => void) => void;

export function exchange(child: ChildProcessWithoutNullStreams, input: Buffer | Ready, vm: boolean, limit: number, stop: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let ready = false;
    let sent = false;
    let done = false;
    let result: Buffer | undefined;
    let outputBytes = 0;
    let errorBytes = 0;
    // Учитываем служебные строки и не копим ссылки на отдельные фрагменты последовательного порта.
    const output = Buffer.alloc(limit + (vm ? 256 * 1024 : 2));
    let start = 0;
    const fail = (message: string) => finish(new Error(message));
    const aborted = () => finish(cancellation(stop));
    function finish(error?: Error) {
      if (done) return;
      done = true;
      stop.removeEventListener('abort', aborted);
      if (error || vm) child.kill('SIGKILL');
      if (error) reject(error);
      else if (!result?.length) reject(new Error('Расчёт не вернул результат'));
      else resolve(Buffer.from(result));
    }
    function send(packet: Buffer) {
      if (!ready || sent || done || stop.aborted) throw new Error('Вычислитель уже использован или остановлен');
      sent = true;
      child.stdin.write(packet);
      if (packet.at(-1) !== 10) child.stdin.write('\n');
      if (!vm) child.stdin.end();
    }
    function available() {
      ready = true;
      try {
        if (typeof input === 'function') input(send);
        else send(input);
      } catch {
        fail('Не удалось передать задание вычислителю');
      }
    }
    function line(bytes: Buffer) {
      if (bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
      const invalid = () => fail('Нарушен протокол результата расчёта');
      if (vm) {
        const marker = bytes.toString('latin1', 0, 12);
        if (marker === 'PERO_READY') return ready ? invalid() : available();
        if (marker === 'PERO_OK') return result ? finish() : invalid();
        // Консоль Linux до загрузки и при выключении также пишет в этот канал.
        if (marker !== 'PERO_RESULT ') return;
        bytes = bytes.subarray(12);
      }
      if (!sent || result || !bytes.length) return invalid();
      if (bytes.length > limit) return fail('Превышен размер результата');
      result = bytes;
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return;
      if (outputBytes + chunk.length > output.length) return fail('Превышен размер вывода');
      const offset = outputBytes;
      outputBytes += chunk.copy(output, offset);
      for (let i = chunk.indexOf(10); !done && i !== -1; i = chunk.indexOf(10, i + 1)) {
        line(output.subarray(start, offset + i));
        start = offset + i + 1;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.length;
      if (errorBytes > 64 * 1024) fail('Превышен размер диагностики расчёта');
    });
    for (const stream of [child, child.stdin, child.stdout, child.stderr])
      stream.on('error', () => fail('Прерван обмен с контейнером'));
    child.once('close', code => {
      if (done) return;
      if (code !== 0 || vm) return fail('Расчёт завершился без подтверждения');
      if (start < outputBytes) line(output.subarray(start, outputBytes));
      finish();
    });
    stop.addEventListener('abort', aborted, { once: true });
    if (stop.aborted) aborted();
    else if (!vm) available();
  });
}

export async function runContainer(config: Config, input: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (!Buffer.isBuffer(input)) throw new Error('Нужен пакет задания');
  return executeContainer(config,input,signal);
}

/** Таймеры загрузки и запроса живут у владельца слота. Пустая готовая ВМ может ждать. */
export async function runPreparedVm(config: Pick<Config, 'image' | 'maxOutputBytes'>, ready: Ready, signal: AbortSignal) {
  if (typeof ready !== 'function' || !signal) throw new Error('Не настроена подготовка машины');
  return executeContainer({image:config.image, maxOutputBytes:config.maxOutputBytes, runtime:'vm'},ready,signal);
}

async function executeContainer(config: Config, input: Buffer | Ready, signal?: AbortSignal): Promise<Buffer> {
  const { image, runtime, timeoutMs = 120_000, maxOutputBytes = 8 * MiB } = config;
  if (typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image) ||
      !['runsc', 'vm', 'fixture'].includes(runtime) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 32 * MiB)
    throw new Error('Некорректная конфигурация изолированного расчёта');
  const timeout = typeof input === 'function' ? undefined : AbortSignal.timeout(timeoutMs);
  const stop = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout!);
  if (stop.aborted) throw cancellation(stop);
  const label = 'by.peromebel.kernel.job=' + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), 'pero-kernel-'));
  const cli = client(dir);
  let primary: unknown;
  let id: string | undefined;
  try {
    if (runtime === 'vm') {
      // Защита от перепутанных образов. Доверие к самому образу задаёт закреплённый SHA256.
      const entry = await cli.command(['image', 'inspect', '--format', '{{json .Config.Entrypoint}}', image]);
      if (entry !== '["/bin/sh","/vm/start.sh"]') throw new Error('Неверная точка входа образа VM');
      if (stop.aborted) throw cancellation(stop);
    }
    // undefined означает, что create не отправлялся. Пустая строка означает потерю ответа.
    id = '';
    try {
      const created = await cli.command(createArgs(runtime, image, label));
      if (!containerId.test(created)) throw new Error('Docker не вернул идентификатор');
      id = created;
    } catch (cause) {
      throw new Error('Не удалось создать контейнер для расчёта (' + runtime + '), ' + label, { cause });
    }
    if (stop.aborted) throw cancellation(stop);
    return await exchange(cli.start(id), input, runtime === 'vm', maxOutputBytes, stop);
  } catch (error) {
    primary = stop.aborted ? cancellation(stop) : error;
    throw primary;
  } finally {
    const issues: Error[] = [];
    try {
      if (id !== undefined) await removeJob(cli, label, id);
    } catch (error) {
      issues.push(error instanceof Error ? error : new Error('Ошибка удаления контейнера'));
    }
    try {
      rmdirSync(dir);
    } catch {
      issues.push(new Error('Не удалось удалить временный профиль Docker'));
    }
    if (issues.length) {
      const initial = primary instanceof Error ? primary : undefined;
      const message = 'Не удалось очистить задание ' + label + '. ' + issues.map(e => e.message).join('. ');
      const combined = new AggregateError(initial ? [initial, ...issues] : issues,
        initial ? initial.message + '. ' + message : message, { cause: initial ?? issues[0] });
      if (initial) combined.name = initial.name;
      throw combined;
    }
  }
}
