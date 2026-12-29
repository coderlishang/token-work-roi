import { readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { loadCollectorConfig } from '../collector-config.ts';

const REASONING_TIERS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'auto', 'none']);
let chinaDateFormatter: Intl.DateTimeFormat | undefined;

// 1992 年起上海无夏令时。相邻事件只保留一个北京时间日，早期日期仍逐条走 ICU。
export const standardTimeStart = Date.UTC(1992, 0, 1);
const firstExtendedDay = Date.UTC(10000, 0, 1) / 86_400_000;
let recentDay = NaN;
let recentDate = '';

export function localDateFromTimestamp(value, fallback = 'unknown') {
  if (value == null || value === '') return fallback;

  let ms;
  if (typeof value === 'number') {
    ms = value > 1e12 ? value : value * 1000;
  } else {
    ms = new Date(value).getTime();
  }

  if (!Number.isFinite(ms)) return fallback;
  if (Math.abs(ms) > 8.64e15) return fallback;
  const day = ms >= standardTimeStart ? Math.floor((ms + 8 * 3_600_000) / 86_400_000) : NaN;
  if (day === recentDay) return recentDate;
  // 四位年份可从北京时间日序取 ISO 日期，历史夏令时和扩展年份仍用 ICU。
  if (day < firstExtendedDay) {
    recentDay = day;
    recentDate = new Date(day * 86_400_000).toISOString().slice(0, 10);
    return recentDate;
  }
  chinaDateFormatter ??= new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const parts = chinaDateFormatter.formatToParts(new Date(ms));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function normalizeModelForGrouping(modelId, usageDate = null) {
  let name = String(modelId || 'unknown').trim().toLowerCase();
  if (!name) return 'unknown';

  if (name.endsWith(')')) {
    const openIndex = name.lastIndexOf('(');
    if (openIndex > 0) {
      const base = name.slice(0, openIndex);
      const tier = name.slice(openIndex + 1, -1);
      if (base.trim() === base && REASONING_TIERS.has(tier)) {
        name = base;
      }
    }
  }

  if (name.length > 9) {
    const suffix = name.slice(-8);
    if (/^\d{8}$/.test(suffix) && name.at(-9) === '-') {
      name = name.slice(0, -9);
    }
  }

  if (name.includes('claude')) {
    name = name.replace(/(?<=\d)\.(?=\d)/g, '-');
  }

  if (['hy3-x', 'hy3_x', 'hunyuan-hy3-x', 'hunyuan_hy3_x'].includes(name)) {
    return applyConfiguredModelAlias('hy3', usageDate);
  }

  // WorkBuddy logs hy4 usage as hy4-free; Tencent lists no free tier for hy4.
  if (name === 'hy4-free') return applyConfiguredModelAlias('hy4', usageDate);

  // flash 系列的免费档标签同样归到真实模型名，腾讯目录价与 hy4 flash 相同
  if (name === 'hy4-flash-free') return applyConfiguredModelAlias('hy4-flash', usageDate);
  if (name === 'hy4.1-flash-free') return applyConfiguredModelAlias('hy4.1-flash', usageDate);

  // WorkBuddy recorded this release label for the Kimi K3 model. Keep the
  // canonical model name stable without treating later K3 variants as K3.
  if (name === 'kimi-k3-1') return applyConfiguredModelAlias('kimi-k3', usageDate);

  return applyConfiguredModelAlias(name, usageDate);
}

/**
 * 代理供应商让客户端记录假 slug，真实模型不落盘。collectors.json 顶层
 * modelAliases 两种形态："slug": "real"（全局），或 "slug": {to, from}
 * （仅本地日期 ≥ from 重映射，用于供应商切换前后同 slug 是不同模型）。
 * 键匹配归一化分组名，档位/日期后缀变体同样命中；usageDate 非严格
 * YYYY-MM-DD（含 'unknown' 回退值）时 scoped 条目一律惰性。
 */
let aliasState = null;

function applyConfiguredModelAlias(name, usageDate = null) {
  const aliases = modelAliasMap();
  if (!aliases) return name;
  const base = baseModelKey(name);
  const hit = aliasLookup(aliases.unscoped, name, base);
  if (hit) return hit;
  if (usageDate && aliases.scoped.length) {
    // cutoff 是字典序比较，非严格日期（如 'unknown'）不得通过
    if (!/^\d{4}-\d{2}-\d{2}$/.test(usageDate)) return name;
    let scopedTo = null;
    for (const entry of aliases.scoped) {
      if (entry.from <= usageDate && (entry.key === name || entry.key === base)) {
        scopedTo = entry.to;
      }
    }
    if (scopedTo) return scopedTo;
  }
  return name;
}

// 档位后缀变体（"slug (high)"）归属同一基模型
function baseModelKey(name) {
  const openIndex = name.lastIndexOf('(');
  if (openIndex > 0 && name.endsWith(')')) {
    const tier = name.slice(openIndex + 1, -1).trim();
    if (REASONING_TIERS.has(tier)) {
      return name.slice(0, openIndex).trim();
    }
  }
  return null;
}

function aliasLookup(map, name, base = baseModelKey(name)) {
  if (!map) return null;
  const hit = map.get(name);
  if (hit) return hit;
  return base ? (map.get(base) || null) : null;
}

function modelAliasMap() {
  const raw = loadCollectorConfig().modelAliases;
  if (aliasState && aliasState.source === raw) return aliasState.map;
  const unscoped = new Map();
  const scoped = [];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [slug, target] of Object.entries(raw)) {
      const key = String(slug).trim().toLowerCase();
      if (!key) continue;
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        const to = String(target.to ?? '').trim().toLowerCase();
        const from = String(target.from ?? '').trim();
        if (to && from && key !== to && /^\d{4}-\d{2}-\d{2}$/.test(from)) scoped.push({ from, to, key });
      } else {
        const to = String(target ?? '').trim().toLowerCase();
        if (to && key !== to) unscoped.set(key, to);
      }
    }
  }
  scoped.sort((left, right) => left.from.localeCompare(right.from));
  aliasState = {
    source: raw,
    map: (unscoped.size || scoped.length) ? { unscoped, scoped } : null
  };
  return aliasState.map;
}

// 规范名与去重 ID 分离；实现在零依赖叶子模块，浏览器经 pricing.ts 可达
export { canonicalModelName } from '../model-name.ts';

export function canonicalProvider(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().replace(/-/g, '_').split(/[/.]/);
  for (const part of parts) {
    const value = part.trim().toLowerCase();
    if (!value || value === 'unknown') continue;
    if (value === 'x_ai' || value === 'xai') return 'xai';
    if (value === 'z_ai' || value === 'zai' || value === 'zhipu' || value === 'zhipu glm' || value === 'bigmodel') return 'Zhipu GLM';
    if (value === 'doubao' || value === 'doubao seed' || value === 'doubaoseed' || value === 'volcengine' || value === 'ark' || value === 'bytedance') return 'DoubaoSeed';
    if (value === 'moonshot' || value === 'moonshotai' || value === 'kimi') return 'Kimi';
    if (value === 'meta' || value === 'meta_llama') return 'meta_llama';
    if (value === 'azure' || value === 'azure_ai') return 'azure_ai';
    if (value === 'anthropic' || value === 'vertex' || value === 'vertex_ai') return 'anthropic';
    if (value === 'together' || value === 'together_ai') return 'together_ai';
    if (value === 'fireworks' || value === 'fireworks_ai') return 'fireworks_ai';
    if (value === 'google' || value === 'gemini') return 'Gemini';
    if (value === 'openai' || value === 'openai_codex') return 'openai';
    if (value === 'mistral' || value === 'mistralai') return 'mistralai';
    if (value === 'ai21') return 'ai21';
    if (!/\d/.test(value)) return value;
  }
  return null;
}

export function inferProviderFromModel(model) {
  const lower = String(model || '').toLowerCase();
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'Kimi';
  if (lower.includes('claude') || lower.includes('anthropic') || /\b(opus|sonnet|haiku)\b/.test(lower)) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('openai') || /\b(o1|o3|o4)\b/.test(lower)) return 'openai';
  if (lower.includes('gemini') || lower.includes('google')) return 'Gemini';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('mimo') || lower.includes('xiaomi')) return 'xiaomi';
  if (lower.includes('mistral') || lower.includes('mixtral')) return 'mistral';
  if (lower.includes('llama') || /\bmeta\b/.test(lower)) return 'meta';
  if (lower.includes('qwen')) return 'qwen';
  if (lower.includes('glm')) return 'Zhipu GLM';
  if (lower.includes('doubao')) return 'DoubaoSeed';
  return null;
}

export async function* streamJsonLines(filePath: string, {
  accept, directRead = false, highWaterMark = 1024 * 1024, tailBytes = 0
}: { accept?: (line: Buffer) => boolean; directRead?: boolean; highWaterMark?: number; tailBytes?: number } = {}) {
  // 尾读保持原来的字节范围和 LF 分行规则，首个残行可能跨过多个块。
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 0) throw new RangeError('Invalid highWaterMark');
  const file = await open(filePath, 'r');
  const fragments: Buffer[] = [];
  try {
    const size = tailBytes > 0 ? (await file.stat()).size : 0;
    let skipPartial = size > tailBytes;
    let position = skipPartial ? size - tailBytes : 0;
    const limit = skipPartial ? size : Infinity;
    // 完整行在下一次读之前已解码。只有跨块的末段需要独立保存。
    const buffer = Buffer.allocUnsafe(highWaterMark);
    let blocks = 0;
    while (position < limit) {
      const length = Math.min(highWaterMark, limit - position);
      // 独立采集进程按位置直接读小块，每 16 块走一次异步读取，让出事件循环。
      const bytesRead = directRead && ++blocks % 16 !== 0
        ? readSync(file.fd, buffer, 0, length, position)
        : (await file.read(buffer, 0, length, position)).bytesRead;
      if (!bytesRead) break;
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      if (skipPartial) {
        start = chunk.indexOf(10) + 1;
        if (!start) continue;
        skipPartial = false;
      }
      // 拼齐整行再筛选和解码，避免截断跨块的 UTF-8 字符。全量读取还支持单独的 CR。
      let cr = tailBytes > 0 ? -1 : chunk.indexOf(13);
      let lf = chunk.indexOf(10, start);
      while (cr !== -1 || lf !== -1) {
        const end = lf === -1 || (cr !== -1 && cr < lf) ? cr : lf;
        let line = chunk.subarray(start, end);
        start = end + 1;
        if (end === cr) cr = chunk.indexOf(13, start);
        else lf = chunk.indexOf(10, start);
        if (fragments.length) {
          fragments.push(line);
          line = Buffer.concat(fragments);
          fragments.length = 0;
        }
        if (!accept || accept(line)) yield line.toString('utf8');
      }
      if (start < chunk.length) fragments.push(Buffer.from(chunk.subarray(start)));
    }
  } finally {
    await file.close();
  }
  if (fragments.length) {
    const last = Buffer.concat(fragments);
    if (!accept || accept(last)) yield last.toString('utf8');
  }
}
