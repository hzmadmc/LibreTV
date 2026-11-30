import type { DoubanItem, DoubanDetail } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';

/**
 * 豆瓣推荐数据获取（服务端直连，带内存缓存与降级链）。
 * 旧版在浏览器里经公共 CORS 代理请求豆瓣（隐私差且不稳定），
 * 重构后由服务端直连，仅在直连被拒时降级到公共代理。
 */

const DOUBAN_API = 'https://movie.douban.com/j/search_subjects';
// 移动端 rexxar 接口：带完整剧情简介(intro)和副标题(card_subtitle)
const DOUBAN_MOBILE_API = 'https://m.douban.com/rexxar/api/v2/movie';
const CACHE_TTL = 10 * 60 * 1000;
const DETAIL_CACHE_TTL = 60 * 60 * 1000;
// 被豆瓣风控/请求失败时只短暂缓存，避免一次限流把「查不到」钉死一小时
const DETAIL_FAIL_TTL = 2 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface DoubanRawSubject {
  id: string;
  title: string;
  cover: string;
  rate: string;
  url?: string;
}

function fallbackProxies(): string[] {
  const proxies: string[] = [];
  if (process.env.FALLBACK_CORS_PROXY) proxies.push(process.env.FALLBACK_CORS_PROXY);
  return proxies;
}

export async function fetchDoubanRecommend(
  type: 'movie' | 'tv',
  tag: string,
  pageStart: number,
  pageSize: number
): Promise<DoubanItem[]> {
  const cacheKey = `douban:${type}:${tag}:${pageStart}:${pageSize}`;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const target = `${DOUBAN_API}?type=${type}&tag=${encodeURIComponent(tag)}&sort=recommend&page_limit=${pageSize}&page_start=${pageStart}`;

  let raw: DoubanRawSubject[] | undefined;

  // 1) 服务端直连
  try {
    const res = await fetchUpstream(target, {
      timeoutMs: 8000,
      headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
      raw = data.subjects;
    }
  } catch {
    // 忽略，走降级
  }

  // 2) 降级：经 FALLBACK_CORS_PROXY
  if (!raw) {
    for (const proxy of fallbackProxies()) {
      try {
        const res = await fetchUpstream(proxy + encodeURIComponent(target), {
          timeoutMs: 8000,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
          raw = data.subjects;
          if (raw) break;
        }
      } catch {
        // 继续尝试下一个
      }
    }
  }

  if (!raw) throw new Error('豆瓣推荐获取失败');

  const items: DoubanItem[] = raw.map((s) => ({
    id: s.id,
    title: s.title,
    cover: s.cover,
    rating: s.rate && s.rate !== '0' ? s.rate : undefined,
    isTv: type === 'tv',
  }));

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}

/**
 * 按豆瓣 id 查剧情简介（首页卡片悬停用）。
 * 走移动端 rexxar 接口拿 intro + card_subtitle，服务端缓存 1 小时。
 * id 必须是纯数字，避免拼接出意外 URL；查不到返回 null 由前端静默降级。
 */
export async function fetchDoubanDetail(id: string): Promise<DoubanDetail | null> {
  if (!/^\d+$/.test(id)) return null;
  const cacheKey = `douban-detail:${id}`;
  const cached = getCache<DoubanDetail | null>(cacheKey);
  if (cached !== undefined) return cached;

  const target = `${DOUBAN_MOBILE_API}/${id}?for_mobile=1`;
  try {
    const res = await fetchUpstream(target, {
      timeoutMs: 8000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        Referer: `https://m.douban.com/movie/subject/${id}/`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      setCache(cacheKey, null, DETAIL_FAIL_TTL);
      return null;
    }
    const data = (await res.json()) as {
      intro?: string;
      card_subtitle?: string;
      title?: string;
      code?: number;
      rating?: { value?: number; count?: number };
      year?: string;
      countries?: string[];
      genres?: string[];
    };
    // 豆瓣风控返回 200 + { code, msg } 而非正常数据；短缓存稍后重试，别钉死一小时
    if (!data.title && !data.intro && !data.card_subtitle) {
      setCache(cacheKey, null, DETAIL_FAIL_TTL);
      return null;
    }
    const yearNum = Number.parseInt(data.year || '', 10);
    const detail: DoubanDetail = {
      intro: (data.intro || '').trim(),
      subtitle: (data.card_subtitle || '').trim(),
      rating: typeof data.rating?.value === 'number' ? data.rating.value : undefined,
      votes: typeof data.rating?.count === 'number' ? data.rating.count : undefined,
      year: Number.isFinite(yearNum) ? yearNum : undefined,
      regions: Array.isArray(data.countries) ? data.countries.slice(0, 3) : undefined,
      genres: Array.isArray(data.genres) ? data.genres.slice(0, 3) : undefined,
    };
    const result = detail.intro || detail.subtitle ? detail : null;
    setCache(cacheKey, result, DETAIL_CACHE_TTL);
    return result;
  } catch {
    setCache(cacheKey, null, DETAIL_FAIL_TTL);
    return null;
  }
}

/**
 * 批量查详情：首页横卡进页面就把这一屏的简介/排序信息取回。
 * 豆瓣对短时间大量请求有风控（invalid_request_1284），所以严格限流：
 * 只取前 20 个 id（首屏两列约 10 张卡，留余量），并发 4，每个之间错开 150ms。
 * 失败/风控只短缓存，过几分钟能自动重试恢复。
 */
export async function fetchDoubanDetails(ids: string[]): Promise<Record<string, DoubanDetail>> {
  const valid = [...new Set(ids)].filter((id) => /^\d+$/.test(id)).slice(0, 20);
  const result: Record<string, DoubanDetail> = {};
  let cursor = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const worker = async () => {
    while (cursor < valid.length) {
      const id = valid[cursor++];
      const detail = await fetchDoubanDetail(id);
      if (detail) result[id] = detail;
      await sleep(150); // 轻微错开，降低触发豆瓣风控的概率
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, valid.length) }, worker));
  return result;
}
