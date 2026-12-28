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
export const runtimeUrl = () => process.env.PERO_OPENCODE_URL?.replace(/\/$/, '');
export const runtimeProtocol = (): 1 | 2 => (process.env.PERO_OPENCODE_PROTOCOL === '1' ? 1 : 2);
export function runtimeHeaders(): Record<string, string> {
  const secret = process.env.PERO_OPENCODE_PASSWORD;
  const user = runtimeProtocol() === 2 ? 'opencode' : (process.env.PERO_OPENCODE_USERNAME ?? 'pero');
  return secret
    ? {
        authorization: 'Basic ' + Buffer.from(user + ':' + secret).toString('base64'),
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
type NativeListing = {
  id: string;
  upstream: string;
  name: string;
  chat: boolean;
  vision: boolean;
  enabled: boolean;
  price: 'free' | 'paid' | 'unknown';
  variants: string[];
};
type GoModelLimits = Readonly<{ context: number; output: number }>;
const fallbackGoLimits: GoModelLimits = Object.freeze({ context: 1_000_000, output: 131_072 });
type Snapshot = { models: WebModel[]; variants: Map<string, string[]>; goLimits: GoModelLimits };
let cached: { snapshot: Snapshot; expires: number; url: string | undefined } | undefined;
let pending: Promise<Snapshot> | undefined;
export function goModelLimits(): GoModelLimits {
  return cached?.snapshot.goLimits ?? fallbackGoLimits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function advertisedGoLimits(payload: unknown, id = goModelId): GoModelLimits | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return;
  const data: unknown[] = payload.data;
  const models = data.filter(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === id,
  );
  const limit = models.length === 1 ? models[0].limit : undefined;
  if (!isRecord(limit)) return;
  const { context, output } = limit;
  if (
    typeof context !== 'number' ||
    typeof output !== 'number' ||
    !Number.isSafeInteger(context) ||
    !Number.isSafeInteger(output) ||
    output <= 0 ||
    context < output
  )
    return;
  return Object.freeze({ context, output });
}

let profileLimits: {payload:unknown; expires:number} | undefined;
let profileLoad: Promise<unknown> | undefined;

export async function cadModelLimits(id:string) {
  if (!profileLimits || profileLimits.expires <= Date.now()) {
    profileLoad ??= json<unknown>('https://opencode.ai/inference/go/v1/models')
      .then(payload => {
        profileLimits = {payload, expires:Date.now()+300_000};
        return payload;
      }).finally(() => { profileLoad = undefined; });
    try { await profileLoad; } catch { /* Используем только прежний подтверждённый каталог. */ }
  }
  return advertisedGoLimits(profileLimits?.payload,id);
}

const freeLimits = new Map<string, number>();
export function noteFreeLimit(id: string, next?: number) {
  const now = Date.now();
  freeLimits.set(id, Number.isFinite(next) && next! > now ? next! : now + 60_000);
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
async function json<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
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
/** A missing price is unknown, whereas a nonzero price in any tier is paid. */
function v2Price(costs: unknown): NativeListing['price'] {
  if (!Array.isArray(costs) || !costs.length) return 'unknown';
  const prices = costs.flatMap((t) =>
    !isRecord(t)
      ? [undefined]
      : [t.input, t.output, ...(isRecord(t.cache) ? [t.cache.read, t.cache.write] : [])],
  );
  if (prices.some((price) => typeof price === 'number' && price > 0)) return 'paid';
  return prices.every((price) => price === 0) ? 'free' : 'unknown';
}

/** Released OpenCode V2 model.list response, scoped to its authenticated location. */
export function nativeV2Listings(payload: unknown): NativeListing[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) throw Error('Invalid OpenCode V2 model catalog');
  return payload.data.flatMap((m): NativeListing[] => {
    if (!isRecord(m) || m.providerID !== 'opencode' || typeof m.id !== 'string' || !m.id) return [];
    const formats =
      isRecord(m.capabilities) && Array.isArray(m.capabilities.input) ? m.capabilities.input : [];
    return [
      {
        id: m.id,
        upstream: typeof m.modelID === 'string' ? m.modelID : m.id,
        name: typeof m.name === 'string' && m.name ? m.name : m.id,
        chat: m.type === undefined || m.type === 'chat',
        vision: formats.some(
          (type) => typeof type === 'string' && (type === 'image' || type.startsWith('image/')),
        ),
        enabled: m.enabled === true && m.status !== 'deprecated',
        price: v2Price(m.cost),
        variants: Array.isArray(m.variants)
          ? m.variants.flatMap((v) => (isRecord(v) && typeof v.id === 'string' ? [v.id] : []))
          : [],
      },
    ];
  });
}

async function nativeListings(base: string): Promise<NativeListing[]> {
  if (runtimeProtocol() === 2)
    return nativeV2Listings(await json<unknown>(base + '/api/model?types=chat', runtimeHeaders()));
  const body = await json<{ providers: { id: string; models: Record<string, RuntimeModel> }[] }>(
    base + '/config/providers',
    runtimeHeaders(),
  );
  return Object.values(body.providers.find((p) => p.id === 'opencode')?.models ?? {}).map((m) => ({
    id: m.id,
    upstream: m.id,
    name: m.name || m.id,
    chat: true,
    vision: m.capabilities?.input?.image === true,
    enabled: true,
    price:
      m.cost?.input === 0 && m.cost.output === 0
        ? 'free'
        : m.cost?.input === undefined
          ? 'unknown'
          : 'paid',
    variants: Object.keys(m.variants ?? {}),
  }));
}

async function readSnapshot(): Promise<Snapshot> {
  const base = runtimeUrl();
  const [native, gateway, go] = await Promise.allSettled([
    base ? nativeListings(base) : Promise.reject(Error('unconfigured')),
    json<{ data: PublicModel[] }>('https://opencode.ai/inference/v1/models'),
    json<unknown>('https://opencode.ai/inference/go/v1/models'),
  ]);
  const entries = new Map<string, WebModel>(),
    variants = new Map<string, string[]>();
  const publicRows =
    gateway.status === 'fulfilled' && Array.isArray(gateway.value.data) ? gateway.value.data : [];
  const freePublic = new Set(
    publicRows
      .filter((m) => m.cost?.text?.input?.price === 0 && m.cost.text.output?.price === 0)
      .map((m) => m.id),
  );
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
    if (m.cost?.text?.input?.price !== 0 || m.cost.text.output?.price !== 0) continue;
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
  const registry = native.status === 'fulfilled' ? native.value : undefined;
  for (const m of registry ?? []) {
    if (
      m.price === 'paid' ||
      confirmedPaid.has(m.id) ||
      confirmedPaid.has(m.upstream) ||
      (m.price === 'unknown' && !(freePublic.has(m.id) || freePublic.has(m.upstream)))
    )
      continue;
    const id = 'opencode/' + m.id;
    entries.set(id, {
      id,
      name: m.name || m.id,
      provider: 'opencode',
      free: true,
      chat: m.chat,
      vision: m.vision,
      available: m.enabled && m.chat,
      ...(m.enabled ? {} : { reason: 'Модель отключена в OpenCode.' }),
    });
    variants.set(id, m.variants);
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
        (a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name),
      ),
    ],
    variants,
    goLimits: (go.status === 'fulfilled' ? advertisedGoLimits(go.value) : undefined) ?? goModelLimits(),
  };
  cached = {
    snapshot,
    expires: Date.now() + (registry?.length ? 300000 : registry ? 5000 : 30000),
    url: base,
  };
  return snapshot;
}
async function snapshot() {
  if (cached && cached.url === runtimeUrl() && cached.expires > Date.now()) return cached.snapshot;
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
    variant: ['max', 'xhigh', 'high', 'medium', 'low'].find((x) => levels.includes(x)),
  };
}
