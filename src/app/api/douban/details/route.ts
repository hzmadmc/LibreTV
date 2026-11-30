import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchDoubanDetails } from '@/lib/douban';

export const runtime = 'nodejs';

/** 批量豆瓣详情：首页横卡一次取回一屏的简介 + 排序信息（评分/热度/年份/地区） */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const ids = (url.searchParams.get('ids') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) return NextResponse.json({});

  try {
    const details = await fetchDoubanDetails(ids);
    return NextResponse.json(details);
  } catch {
    return NextResponse.json({});
  }
}
