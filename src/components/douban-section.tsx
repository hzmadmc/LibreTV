'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import type { DoubanItem } from '@/lib/types';
import {
  MOVIE_TAGS,
  TV_TAGS,
  normalizeDoubanCategories,
  type DoubanCategory,
} from '@/lib/douban-categories';
import { mergeRecommendationPages, nextRecommendationOffset, RECOMMEND_PAGE_SIZE } from '@/lib/recommendation-pages';
import { DoubanCard } from './video-card';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 首页推荐区：数据源由设置决定（豆瓣热门 / Bangumi 新番放送 / 影视热榜），二选一展示 */
export function RecommendSection({ onPick }: { onPick: (title: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);

  if (!doubanEnabled) return null;
  if (recommendSource === 'bangumi') return <BangumiView onPick={onPick} />;
  if (recommendSource === 'hot-list') return <HotListView onPick={onPick} />;
  return <DoubanView onPick={onPick} />;
}

/**
 * 豆瓣推荐：影视切换 + 标签筛选；设置里配置了自定义栏目时改为按栏目切换。
 * 首批 50 条，滚动接近列表末尾时获取下一批真实数据；分类之间隔离缓存。
 * 卡片为横卡（封面 + 简介直显），进页面即批量取详情；排序/地区筛选只作用于当前标签这批。
 */
type SortKey = 'recommend' | 'rating' | 'hot' | 'newest';
type RegionKey = 'all' | 'cn' | 'us' | 'kr' | 'hk' | 'other';
const SORT_LABELS: { key: SortKey; label: string }[] = [
  { key: 'recommend', label: '推荐' },
  { key: 'rating', label: '评分最高' },
  { key: 'hot', label: '热度最高' },
  { key: 'newest', label: '最新上映' },
];
const REGION_LABELS: { key: RegionKey; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'cn', label: '中国大陆' },
  { key: 'us', label: '美国' },
  { key: 'kr', label: '韩国' },
  { key: 'hk', label: '中国香港' },
  { key: 'other', label: '其他' },
];
const REGION_MATCH: Record<Exclude<RegionKey, 'all'>, string[]> = {
  cn: ['中国大陆', '中国', '大陆'],
  us: ['美国'],
  kr: ['韩国', '南韩'],
  hk: ['中国香港', '香港'],
  other: [],
};

function DoubanView({ onPick }: { onPick: (title: string) => void }) {
  const rawCategories = useAppStore((s) => s.doubanCategories);
  // 编辑中的空名称/空标签条目不会进入首页；填完即自动生效
  const categories = useMemo(() => normalizeDoubanCategories(rawCategories), [rawCategories]);
  const custom = categories.length > 0;
  const first = categories[0];
  const [activeId, setActiveId] = useState<string | null>(first?.id ?? null);
  const [type, setType] = useState<'movie' | 'tv'>(first?.type ?? 'movie');
  const [tag, setTag] = useState(first?.tag ?? '热门');
  const [sortBy, setSortBy] = useState<SortKey>('recommend');
  const [region, setRegion] = useState<RegionKey>('all');
  const loadMoreRef = useRef<HTMLDivElement>(null);

  // 设置里增删/重排栏目后，保证当前选中项仍然有效（失效则回到第一个）
  useEffect(() => {
    if (!custom) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!categories.some((c) => c.id === activeId)) {
      const next = categories[0];
      setActiveId(next.id);
      setType(next.type);
      setTag(next.tag);
    }
  }, [custom, categories, activeId]);

  const query = useInfiniteQuery({
    queryKey: ['douban-scroll', type, tag, RECOMMEND_PAGE_SIZE],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.douban(type, tag, pageParam, RECOMMEND_PAGE_SIZE, signal),
    getNextPageParam: (last, pages, offset) => nextRecommendationOffset(last, pages, offset),
    retry: false,
  });

  const tags = type === 'movie' ? MOVIE_TAGS : TV_TAGS;
  const items = useMemo(() => mergeRecommendationPages(query.data?.pages ?? []), [query.data]);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;

  // 进页面就批量取当前这批的详情（简介 + 排序字段）；非豆瓣 id（Bangumi/热榜）会被后端忽略。
  const detailIds = useMemo(() => items.map((i) => i.id).filter((id) => /^\d+$/.test(id)), [items]);
  const detailKey = detailIds.join(',');
  const detailQuery = useQuery({
    queryKey: ['douban-details', detailKey],
    queryFn: ({ signal }) => api.doubanDetails(detailIds, signal),
    enabled: detailIds.length > 0,
    staleTime: 60 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
  const details = detailQuery.data ?? {};

  // 排序 + 地区筛选，只作用于当前标签这批已加载的卡片
  const displayItems = useMemo(() => {
    let arr = items;
    if (region !== 'all') {
      arr = arr.filter((it) => {
        const d = details[it.id];
        if (!d?.regions?.length) return false;
        if (region === 'other') {
          return !d.regions.some((r) => REGION_MATCH.cn.concat(REGION_MATCH.us, REGION_MATCH.kr, REGION_MATCH.hk).some((x) => r.includes(x)));
        }
        return d.regions.some((r) => REGION_MATCH[region].some((x) => r.includes(x)));
      });
    }
    if (sortBy !== 'recommend') {
      arr = [...arr].sort((a, b) => {
        const da = details[a.id];
        const db = details[b.id];
        if (sortBy === 'rating') return (db?.rating ?? -1) - (da?.rating ?? -1);
        if (sortBy === 'hot') return (db?.votes ?? -1) - (da?.votes ?? -1);
        return (db?.year ?? -1) - (da?.year ?? -1);
      });
    }
    return arr;
  }, [items, details, sortBy, region]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchNextPageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage({ cancelRefetch: false });
    }, { rootMargin: '600px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, type, tag]);

  const resetFilters = () => {
    setSortBy('recommend');
    setRegion('all');
  };

  const switchType = (t: 'movie' | 'tv') => {
    if (t === type) return;
    setType(t);
    setTag('热门');
    resetFilters();
  };

  const selectCategory = (c: DoubanCategory) => {
    if (c.id === activeId) return;
    setActiveId(c.id);
    setType(c.type);
    setTag(c.tag);
    resetFilters();
  };

  const selectTag = (t: string) => {
    if (t === tag) return;
    setTag(t);
    resetFilters();
  };

  return (
    <section aria-label="影视推荐">
      {!custom && (
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="flex bg-chip rounded-lg p-0.5">
              <TypeButton active={type === 'movie'} onClick={() => switchType('movie')}>
                电影
              </TypeButton>
              <TypeButton active={type === 'tv'} onClick={() => switchType('tv')}>
                剧集
              </TypeButton>
            </div>
          </div>
        </div>
      )}

      {custom ? (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {categories.map((c) => (
            <button
              key={c.id}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                c.id === activeId ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => selectCategory(c)}
            >
              {c.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {tags.map((t) => (
            <button
              key={t}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                t === tag ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => selectTag(t)}
            >
              {t}
            </button>
          ))}
        </div>
      )}

      {/* 排序 + 地区筛选：只对当前标签这批生效，切标签自动重置 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-4 text-xs">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-faint shrink-0">排序</span>
          {SORT_LABELS.map((s) => (
            <button
              key={s.key}
              className={cn(
                'px-2 py-1 rounded-md transition-colors',
                sortBy === s.key ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => setSortBy(s.key)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-faint shrink-0">地区</span>
          {REGION_LABELS.map((r) => (
            <button
              key={r.key}
              className={cn(
                'px-2 py-1 rounded-md transition-colors',
                region === r.key ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => setRegion(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {query.isError && items.length === 0 ? (
        <div className="text-center text-sm text-faint py-8">
          <p>推荐内容加载失败</p>
          <button className="btn-ghost btn-sm mt-2" onClick={() => void query.refetch()}>重试</button>
        </div>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : displayItems.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">
          {region !== 'all' && items.length > 0 ? '这个地区暂无推荐，换个地区试试' : '该分类暂无推荐内容'}
        </p>
      ) : (
        <div data-recommendation-grid className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {displayItems.map((item) => (
            <DoubanCard key={item.id} item={item} detail={details[item.id]} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
      {items.length > 0 && (
        <div ref={loadMoreRef} data-recommendation-more className="text-center text-sm text-muted py-6">
          {query.isFetchingNextPage ? (
            <p role="status">正在加载更多推荐...</p>
          ) : query.isFetchNextPageError ? (
            <div role="status">
              <p>加载更多失败，已加载内容仍可浏览</p>
              <button className="btn-ghost btn-sm mt-2" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>重试加载更多</button>
            </div>
          ) : query.hasNextPage ? (
            <button className="btn-ghost btn-sm" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>加载更多</button>
          ) : (
            <p role="status">已显示全部 {items.length} 部推荐</p>
          )}
        </div>
      )}
    </section>
  );
}

/** Bangumi 每日放送：星期筛选，一次拉全量无分页 */
function BangumiView({ onPick }: { onPick: (title: string) => void }) {
  const [weekday, setWeekday] = useState<number | 'all'>('all');

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items = weekday === 'all'
      ? query.data.days.flatMap((d) => d.items)
      : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <section aria-label="新番放送推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => (
          <ChipButton key={name} active={weekday === i + 1} onClick={() => setWeekday(i + 1)}>
            {name}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，chips 切换 */
function HotListView({ onPick }: { onPick: (title: string) => void }) {
  const [listId, setListId] = useState(HOT_LISTS[0].id);

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <section aria-label="影视榜单推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="card flex gap-3 p-2.5">
          <div className="w-24 sm:w-28 aspect-[2/3] shrink-0 rounded-lg bg-chip animate-pulse" />
          <div className="flex-1 py-1">
            <div className="h-4 w-2/5 rounded bg-chip animate-pulse" />
            <div className="h-3 w-4/5 mt-2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-full mt-2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-3/4 mt-2 rounded bg-chip animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn(
        'px-2.5 py-1 rounded-full text-xs transition-colors',
        active ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TypeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn('px-3.5 py-1.5 rounded-md text-sm transition-colors', active ? 'bg-accent text-on-accent' : 'text-muted hover:text-content')}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
