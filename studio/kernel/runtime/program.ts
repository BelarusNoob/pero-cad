import { createHash } from 'node:crypto';
import { runContainer, runPreparedVm } from './container.js';
import { createVmSlot } from './prewarm.js';
import { runViaSocket } from './socket.js';
import { parseKernelResult } from './result.js';

export type KernelProfile = {
  image: string;
  runtime: 'runsc' | 'vm';
  timeoutMs?: number;
  vmSocket?:string;
};

type InputValue = string | boolean | number | null | InputValue[] | { [key: string]: InputValue };
export type Program = { source: string; params: Record<string, InputValue> };
const protocol = 1;

const inputLimit = 4 * 1024 * 1024;
function validateJson(value: unknown, budget: { left:number }, seen: Set<object>): void {
  // Нижняя оценка до сериализации не даёт многократно развернуть большое дерево ссылок.
  budget.left -= typeof value === 'string' ? Buffer.byteLength(value)+2 : 1;
  if (budget.left < 0) throw new Error('Задание превышает размер пакета 4 МиБ.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value) || seen.size > 128 ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype))
    throw new Error('В параметрах программы требуются конечные значения JSON.');
  seen.add(value);
  if (Array.isArray(value)) {
    for (const child of value) validateJson(child,budget,seen);
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value,key)) continue;
      budget.left -= Buffer.byteLength(key) + 3;
      validateJson((value as Record<string,unknown>)[key],budget,seen);
    }
  }
  seen.delete(value);
}

function packet(request: Program): Buffer {
  if (typeof request?.source !== 'string' || !request.source.trim() || !request.params ||
      typeof request.params !== 'object' || Array.isArray(request.params) ||
      Object.keys(request).some(k => k !== 'source' && k !== 'params'))
    throw new Error('Для построения нужны только программа и её параметры.');
  validateJson(request.params, {left: inputLimit-Buffer.byteLength(request.source)}, new Set());
  const input = Buffer.from(JSON.stringify({version:protocol, source:request.source, params:request.params}) + '\n');
  if (input.length > inputLimit) throw new Error('Задание превышает размер пакета 4 МиБ.');
  return input;
}

function settings(profile: KernelProfile) {
  const {image, runtime, timeoutMs, vmSocket} = profile;
  if(vmSocket!==undefined && (runtime!=='vm' || vmSocket!=='/run/pero/kernel.sock'))
    throw new Error('Проверьте адрес вычислителя.');
  if ((runtime !== 'runsc' && runtime !== 'vm') || typeof image !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Не настроен изолированный вычислитель.');
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000))
    throw new Error('Проверьте время ожидания расчёта.');
  return Object.freeze({image,runtime,timeoutMs,vmSocket,maxOutputBytes:16 * 1024 * 1024});
}

/** Только локальный рабочий процесс. На стенде ВМ принадлежит службе за сокетом. */
export function prepareKernel(profile: KernelProfile) {
  const config = settings(profile);
  if (config.runtime !== 'vm' || config.vmSocket !== undefined)
    throw new Error('Локальную подготовку можно включить только для отдельной ВМ.');
  const slot = createVmSlot((ready,stop)=>runPreparedVm(config,ready,stop), config.timeoutMs ?? 120_000);
  return Object.freeze({
    image: config.image, runtime: config.runtime, timeoutMs: config.timeoutMs,
    calculate: calculator(config, slot), ready: () => slot.ready(), close: () => slot.close(),
  });
}

/** Профиль выбирается только доверенным процессом. Вызывающая модель передаёт программу, не профиль. */
export function createKernel(profile: KernelProfile) {
  return calculator(settings(profile));
}

function calculator(config: ReturnType<typeof settings>, slot?: ReturnType<typeof createVmSlot>) {
  const {image, runtime, timeoutMs, vmSocket} = config;
  return async (request:Program, signal?:AbortSignal) => {
    const start = performance.now();
    const timeout = timeoutMs ?? 120_000;
    const check = () => {
      signal?.throwIfAborted();
      if (performance.now()-start >= timeout) throw new DOMException('Время расчёта истекло','TimeoutError');
    };
    check();
    const input = packet(request);
    const inputHash = createHash('sha256').update(input).digest('hex');
    check();
    const raw = slot ? await slot.run(input,signal)
      : vmSocket ? await runViaSocket(vmSocket,image,input,timeout,config.maxOutputBytes,signal)
      : await runContainer(config, input, signal);
    check();
    const model = parseKernelResult(raw);
    const sceneHash=createHash('sha256').update(JSON.stringify(model.scene)).digest('hex');
    check();
    return {
      ...model, status:'calculated' as const,
      proof: {
        protocol, runtime, image, inputHash,
        sceneHash,
        elapsedMs: Math.round(performance.now()-start),
      }
    };
  };
}
