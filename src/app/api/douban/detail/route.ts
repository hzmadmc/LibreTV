import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchDoubanDetail } from '@/lib/douban';

export const runtime = 'nodejs';

/** 豆瓣影片简介（首页卡片悬停用）：按纯数字 id 查，查不到返回 intro 空串由前端静默降级 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  if (!/^\d+$/.test(id)) {
    return NextResponse.json({ intro: '', subtitle: '' });
  }

  try {
    const detail = await fetchDoubanDetail(id);
    return NextResponse.json(detail ?? { intro: '', subtitle: '' });
  } catch {
    return NextResponse.json({ intro: '', subtitle: '' });
  }
}
