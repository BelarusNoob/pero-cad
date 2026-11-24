const goModelId = 'glm-5.3-flash';
export const DEFAULT_WEB_MODEL = `opencode-go/${goModelId}` as const;
export type WebModel = {
  id: string;
  name: string;
  provider: 'opencode-go' | 'opencode';
  free: boolean;
  vision: boolean;
  chat?: boolean;
  available: boolean;
  reason?: string;
};
const defaultModel: WebModel = {
  id: DEFAULT_WEB_MODEL,
  name: 'GLM‑5.3‑Flash',
  provider: 'opencode-go',
  free: false,
  vision: true,
  chat: true,
  available: true,
};
export const runtimeUrl = () =>
  process.env.PERO_OPENCODE_URL?.replace(/\/$/, '');
export function runtimeHeaders(): Record<string, string> {
  const secret = process.env.PERO_OPENCODE_PASSWORD;
  return secret
    ? {
        authorization:
          'Basic ' +
          Buffer.from(
            (process.env.PERO_OPENCODE_USERNAME ?? 'pero') + ':' + secret,
          ).toString('base64'),
      }
    : {};
}
type RuntimeModel = {
  id: string;
  name: string;
  cost?: { input?: number; output?: number };
  capabilities?: { input?: { image?: boolean }; toolcall?: boolean };
  variants?: Record<string, unknown>;
};
type PublicModel = {
  id: string;
  name: string;
  type: string;
  modalities?: { input?: string[] };
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } };
};
type GoModelLimits = Readonly<{ context: number; output: number }>;
const fallbackGoLimits: GoModelLimits = Object.freeze({ context: 1_000_000, output: 131_072 });
type Snapshot = { models: WebModel[]; variants: Map<string, string[]>; goLimits: GoModelLimits };
let cached:
  | { snapshot: Snapshot; expires: number; url: string | undefined }
  | undefined;
let pending: Promise<Snapshot> | undefined;
export function goModelLimits(): GoModelLimits {
  return cached?.snapshot.goLimits ?? fallbackGoLimits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function advertisedGoLimits(payload: unknown): GoModelLimits | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return;
  const data: unknown[] = payload.data;
  const models = data.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === goModelId);
  const limit = models.length === 1 ? models[0].limit : undefined;
  if (!isRecord(limit)) return;
  const { context, output } = limit;
  if (typeof context !== 'number' || typeof output !== 'number' ||
      !Number.isSafeInteger(context) || !Number.isSafeInteger(output) ||
      output <= 0 || context < output) return;
  return Object.freeze({ context, output });
}

const freeLimits = new Map<string, number>();
export function noteFreeLimit(id: string, next?: number) {
  const now = Date.now();
  freeLimits.set(
    id,
    Number.isFinite(next) && next! > now ? next! : now + 60_000,
  );
}
function withQuota(model: WebModel): WebModel {
  const until = freeLimits.get(model.id);
  if (!until) return model;
  if (until <= Date.now()) {
    freeLimits.delete(model.id);
    return model;
  }
  return {
    ...model,
    available: false,
    reason:
      'OpenCode сообщил о лимите бесплатного доступа; следующая проверка после ' +
      new Date(until).toISOString() +
      '.',
  };
}
async function json<T>(
  url: string,
  headers: Record<string, string> = {},
): Promise<T> {
  const r = await fetch(url, {
    headers: {
      accept: 'application/json',
      'user-agent': 'pero-cad-catalog/0.3',
      ...headers,
    },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  });
  if (!r.ok) throw Error('HTTP ' + r.status);
  return r.json() as Promise<T>;
}
async function readSnapshot(): Promise<Snapshot> {
  const base = runtimeUrl();
  const [native, gateway, go] = await Promise.allSettled([
    base
      ? json<{
          providers: { id: string; models: Record<string, RuntimeModel> }[];
        }>(base + '/config/providers', runtimeHeaders())
      : Promise.reject(Error('unconfigured')),
    json<{ data: PublicModel[] }>('https://opencode.ai/inference/v1/models'),
    json<unknown>('https://opencode.ai/inference/go/v1/models'),
  ]);
  const entries = new Map<string, WebModel>(),
    variants = new Map<string, string[]>();
  const publicRows = gateway.status === 'fulfilled' ? gateway.value.data : [];
  const confirmedPaid = new Set(
    publicRows
      .filter(
        (x) =>
          x.cost?.text?.input?.price !== undefined &&
          (x.cost.text.input.price !== 0 || x.cost.text.output?.price !== 0),
      )
      .map((x) => x.id),
  );
  for (const m of publicRows) {
    if (m.cost?.text?.input?.price !== 0 || m.cost.text.output?.price !== 0)
      continue;
    const id = 'opencode/' + m.id;
    entries.set(id, {
      id,
      name: m.name || m.id,
      provider: 'opencode',
      free: true,
      chat: m.type === 'chat',
      vision: !!m.modalities?.input?.some((x) => x.startsWith('image')),
      available: false,
      reason:
        m.type === 'chat'
          ? 'Бесплатная модель сейчас недоступна в локальном OpenCode.'
          : 'Специализированная модель, без проектирования в чате.',
    });
  }
  const registry =
    native.status === 'fulfilled'
      ? native.value.providers.find((p) => p.id === 'opencode')?.models
      : undefined;
  for (const m of Object.values(registry ?? {})) {
    if (m.cost?.input !== 0 || m.cost.output !== 0 || confirmedPaid.has(m.id))
      continue;
    const id = 'opencode/' + m.id;
    entries.set(id, {
      id,
      name: m.name || m.id,
      provider: 'opencode',
      free: true,
      chat: true,
      vision: m.capabilities?.input?.image === true,
      available: true,
    });
    variants.set(id, Object.keys(m.variants ?? {}));
  }
  if (!entries.size && cached)
    for (const m of cached.snapshot.models.filter((m) => m.free))
      entries.set(m.id, {
        ...m,
        available: false,
        reason: 'Не удалось подтвердить доступность у OpenCode.',
      });
  const snapshot = {
    models: [
      defaultModel,
      ...[...entries.values()].sort(
        (a, b) =>
          Number(b.available) - Number(a.available) ||
          a.name.localeCompare(b.name),
      ),
    ],
    variants,
    goLimits: (go.status === 'fulfilled' ? advertisedGoLimits(go.value) : undefined) ?? goModelLimits(),
  };
  cached = {
    snapshot,
    expires: Date.now() + (registry ? 300000 : 30000),
    url: base,
  };
  return snapshot;
}
async function snapshot() {
  if (cached && cached.url === runtimeUrl() && cached.expires > Date.now())
    return cached.snapshot;
  if (!pending)
    pending = readSnapshot().finally(() => {
      pending = undefined;
    });
  return pending;
}
export async function listWebModels() {
  return {
    defaultId: DEFAULT_WEB_MODEL,
    models: (await snapshot()).models.map(withQuota),
  };
}
export async function freeRuntimeModel(id: string) {
  const s = await snapshot(),
    model = s.models.find((x) => x.id === id);
  if (!model?.free || !withQuota(model).available) return;
  const levels = s.variants.get(id) ?? [];
  return {
    model,
    variants: levels,
    variant: ['max', 'xhigh', 'high', 'medium', 'low'].find((x) =>
      levels.includes(x),
    ),
  };
}
