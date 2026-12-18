// 微信读书公开 Agent Gateway，只读。字段约定见 Tencent/WeChatReading 的 skills/。
import crypto from 'node:crypto'
import { ProviderError } from '../http.js'

export function accountId(vid, provider = 'weread') {
  const value = String(vid ?? '').trim()
  return value && value !== '0'
    ? crypto
        .createHash('sha256')
        .update(provider + ':' + value)
        .digest('hex')
    : ''
}

function invalid() {
  throw new ProviderError('SYNC', '微信读书返回的数据不完整，已保留上次同步的内容。')
}

function list(value) {
  if (!Array.isArray(value)) invalid()
  return value
}

function timestamp(value) {
  const n = Number(value) || 0
  return n < 1e12 ? n * 1000 : n
}

export function readingSync(key) {
  async function read(api_name, params = {}) {
    if (!key) throw new ProviderError('SYNC', '请先在设置中连接微信读书 API Key。')
    let response, result
    try {
      response = await fetch('https://i.weread.qq.com/api/agent/gateway', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ api_name, skill_version: '1.0.7', ...params }),
      })
      result = await response.json()
    } catch {
      throw new ProviderError('SYNC', '微信读书暂时无法连接，已保留本地记录。')
    }
    if (!response.ok || !result || Number(result.errcode ?? result.errCode ?? 0) !== 0) {
      throw new ProviderError('SYNC', '微信读书请求未成功，请检查授权、调用限额或稍后重试。')
    }
    return result.data ?? result
  }

  async function mine(bookId) {
    let synckey = 0
    const seen = new Set()
    const rows = []
    while (true) {
      if (seen.has(String(synckey)) || seen.size >= 100) invalid()
      seen.add(String(synckey))
      const page = await read('/review/list/mine', { bookid: bookId, count: 20, synckey })
      for (const item of list(page.reviews)) rows.push(item.review)
      if (!Number(page.hasMore)) {
        if (Number(page.totalCount) > rows.length) invalid()
        return rows
      }
      synckey = page.synckey
      if (synckey == null) invalid()
    }
  }

  return {
    async verify(owner) {
      const profile = await read('/user')
      if (!owner || accountId(profile.userVid) !== owner) {
        throw new ProviderError('ACCOUNT', 'API Key 与当前微信读书账号不匹配，请确认账号后重试。')
      }
    },
    async personal(book, chapters) {
      const bookId = book.sourceId
      const [progress, marks, thoughts] = await Promise.all([
        read('/book/getprogress', { bookId }),
        read('/book/bookmarklist', { bookId }),
        mine(bookId),
      ])
      return { remote: readingPosition(bookId, progress), notes: readingNotes(book, chapters, marks, thoughts) }
    },
    async popular(bookId, chapterUid) {
      const result = await read('/book/bestbookmarks', { bookId, chapterUid: Number(chapterUid) })
      return list(result.items)
        .filter((item) => String(item.chapterUid) === String(chapterUid) && item.markText)
        .map((item) => ({
          quote: String(item.markText),
          range: String(item.range || ''),
          count: Number(item.totalCount) || 0,
        }))
    },
    async reviews(bookId, maxIdx, synckey) {
      const result = await read('/review/list', {
        bookId,
        maxIdx,
        synckey,
        count: Math.min(20, 100 - maxIdx),
        reviewListType: 0,
      })
      const rows = list(result.reviews)
      const items = rows.map(({ review }) => ({
        id: String(review.reviewId),
        author: review.review.author?.name || '',
        text: String(review.review.content || ''),
        chapter: review.review.chapterName || '',
        createdAt: timestamp(review.review.createTime),
      }))
      const next = Number(rows.at(-1)?.idx)
      return {
        items,
        next: Number(result.reviewsHasMore) && next > maxIdx && next < 100 ? next : null,
        synckey: result.synckey ?? 0,
        count: result.reviewsCnt ?? items.length,
      }
    },
    async replies(reviewId) {
      const result = await read('/review/single', { reviewId, commentsCount: 20, commentsDirection: 0 })
      const rows = result.comments ?? result.review?.comments
      if (!Array.isArray(rows)) return null
      return rows
        .map((row) => row.comment ?? row)
        .filter((row) => row.content)
        .map((row) => ({
          author: row.author?.name || '',
          text: String(row.content),
          createdAt: timestamp(row.createTime),
        }))
    },
  }
}

export function readingPosition(bookId, progress) {
  const position = progress.book
  if (
    (position?.bookId != null && String(position.bookId) !== bookId) ||
    !position ||
    position.progress == null ||
    !(position.progress >= 0 && position.progress <= 100)
  )
    invalid()
  if (progress.bookId != null && String(progress.bookId) !== bookId) invalid()
  return {
    percent: Number(position.progress),
    chapterUid: Number(position.chapterUid) || 0,
    chapterOffset: Math.max(0, Number(position.chapterOffset) || 0),
    updatedAt: timestamp(position.updateTime),
    readingTime: Number(position.recordReadingTime) || 0,
    syncedAt: Date.now(),
  }
}

export function readingNotes(book, chapters, marks, thoughts = []) {
  const bookId = String(book.sourceId)
  if (!marks || ![undefined, null, false, 0, '0', 'false'].includes(marks.hasMore) || (marks.bookId != null && String(marks.bookId) !== bookId)) invalid()
  const entries = new Map()
  const indexes = new Map(chapters.map((chapter, i) => [String(chapter.chapterId), i]))
  function add(row, mode) {
    const id = mode === 'highlight' ? row?.bookmarkId : row?.reviewId
    if (!id || (row.bookId != null && String(row.bookId) !== bookId)) invalid()
    const index = indexes.get(String(row.chapterUid)) ?? -1
    const note = {
      id:
        'wr_' +
        crypto
          .createHash('sha256')
          .update(JSON.stringify([book.id, mode, String(id)]))
          .digest('hex'),
      origin: 'weread',
      mode,
      bookId: book.id,
      bookTitle: book.title,
      chapterUid: row.chapterUid ?? null,
      chapterIndex: index,
      chapterTitle: chapters[index]?.title || row.chapterName || '',
      quote: String(row.markText ?? row.abstract ?? ''),
      note: String(row.content ?? ''),
      range: String(row.range ?? ''),
      createdAt: timestamp(row.createTime),
      reviewId: mode === 'thought' ? String(id) : undefined,
      remoteId: String(id),
    }
    if (!note.quote && !note.note) invalid()
    entries.set(note.id, note)
  }
  for (const mark of list(marks.updated)) if (mark.type == null || Number(mark.type) === 1) add(mark, 'highlight')
  for (const review of thoughts) add(review, 'thought')
  return [...entries.values()]
}
