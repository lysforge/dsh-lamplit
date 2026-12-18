import { WereadWebApi } from '../lib/vendor/weread/web.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createApi } from '../lib/api.js'
import { Store } from '../lib/store.js'
import { accountId } from '../lib/providers/reading-sync.js'

const input = {
  source: 'weread',
  sourceId: '123',
  format: 'online',
  title: '试读',
  chapters: [
    { chapterId: '41', title: '上卷', blocks: [{ t: 'p', x: '一段原文。' }] },
    { chapterId: '92', title: '下卷', blocks: [{ t: 'p', x: '第二段。' }] },
  ],
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lamplit-sync-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const store = new Store({ root })
  await store.patchProvider('weread', { owner: accountId('1001'), cookie: 'fixture' })
  const book = await store.putBook(input)
  await store.updateProgress({ bookId: book.id, chapterIndex: 0, percent: 0.25 })
  const pages = {
    '/user': { userVid: 1001 },
    '/book/getprogress': { book: { chapterUid: 92, chapterOffset: 2, progress: 1, updateTime: 1700000000 } },
    '/book/bookmarklist': {
      updated: [
        { bookmarkId: 'm', chapterUid: 41, markText: '原文', range: '2-4', createTime: 1700000000 },
        { bookmarkId: 'bookmark', type: 0 },
      ],
    },
    '/review/list/mine': ({ synckey }) =>
      synckey === 0
        ? {
            reviews: [{ review: { reviewId: 'a', abstract: '第二段', chapterUid: 92, content: '我的想法' } }],
            hasMore: 1,
            synckey: 10,
          }
        : { reviews: [{ review: { reviewId: 'b', content: '整本点评' } }], hasMore: 0 },
    '/book/bestbookmarks': { items: [{ chapterUid: 92, markText: '第二段', totalCount: 18 }] },
    '/review/list': {
      reviews: [{ idx: 1, review: { reviewId: 'public', review: { content: '公开点评', author: { name: '读者' } } } }],
      reviewsHasMore: 1,
      synckey: 2,
    },
    '/review/single': { comments: [{ content: '回复', author: { name: '小林' } }] },
  }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://i.weread.qq.com/api/agent/gateway')
    assert.equal(options.headers.Authorization, 'Bearer wrk-test')
    const params = JSON.parse(options.body)
    assert.ok(params.skill_version)
    calls.push(params)
    const result = pages[params.api_name]
    return Response.json(typeof result === 'function' ? result(params) : result)
  })
  const client = () => {
    const api = createApi({ config: { root } })
    return async (route, body, method = body ? 'POST' : 'GET') => {
      const response = await api.handle(
        new Request('http://localhost/lamplit/api' + route, { method, body: JSON.stringify(body) }),
      )
      const data = await response.json()
      assert.ok(!JSON.stringify(data).includes('wrk-test'))
      return data
    }
  }
  return { root, book, client, pages, calls, api: client(), url: '/reading/' + book.id }
}

test('个人同步按章节 UID 归位、翻页、幂等，重启后本地记录和云端位置各自保留', async (t) => {
  const { book, api, url, client, calls, pages } = await fixture(t)
  const local = await api('/notes', {
    bookId: book.id,
    chapterIndex: 0,
    quote: '一段',
    note: '本地想法',
    mode: 'thought',
  })
  assert.equal((await api('/reading/key', { key: 'wrk-test' })).provider.readingSync, true)
  const first = await api(url + '/sync', {})
  assert.equal(first.book.progress.percent, 0.25)
  assert.equal(first.book.remote.chapterOffset, 2)
  assert.equal(first.book.remote.percent, 1)
  assert.equal(first.book.remote.updatedAt, 1700000000000)
  assert.equal(first.notes.length, 4)
  assert.equal(first.notes.find((n) => n.reviewId === 'a').chapterIndex, 1)
  assert.equal(first.notes.find((n) => n.reviewId === 'b').chapterIndex, -1)
  assert.deepEqual(
    calls.filter((x) => x.api_name === '/review/list/mine').map((x) => [x.bookid, x.synckey]),
    [
      ['123', 0],
      ['123', 10],
    ],
  )
  const again = await api(url + '/sync', {})
  assert.deepEqual(again.notes, first.notes)
  const removedThought = first.notes.find((n) => n.reviewId === 'a')
  const deleted = await api('/notes/' + removedThought.id, undefined, 'DELETE')
  assert.equal(deleted.ok, true)
  assert.equal(deleted.pendingCloudDelete, true)
  assert.equal((await api('/notes')).notes.some((n) => n.reviewId === 'a'), false)
  pages['/review/list/mine'] = () => ({ hasMore: 1, synckey: 10, reviews: [] })
  assert.equal((await api(url + '/sync', {})).ok, false)
  assert.deepEqual((await client()('/notes')).notes, first.notes.filter((n) => n.id !== removedThought.id))
  pages['/review/list/mine'] = { reviews: [], hasMore: 0 }
  pages['/book/bookmarklist'] = { updated: [] }
  assert.deepEqual((await api(url + '/sync', {})).notes, [local.note])
})

test('热门划线、公开书评与想法回复单独读取，不混入个人导出', async (t) => {
  const { api, url } = await fixture(t)
  await api('/reading/key', { key: 'wrk-test' })
  const { notes } = await api(url + '/sync', {})
  const reviews = await api(url + '/reviews', {})
  assert.equal(reviews.items[0].author, '读者')
  assert.equal(reviews.next, 1)
  assert.equal((await api(url + '/popular', { index: 1 })).items[0].count, 18)
  assert.equal(
    (await api(url + '/replies', { noteId: notes.find((n) => n.reviewId === 'a').id })).items[0].text,
    '回复',
  )
  const { markdown } = await api('/notes/export')
  assert.match(markdown, /我的想法/)
  assert.doesNotMatch(markdown, /公开点评|回复/)
})

test('错误账号拒绝连接，换号隔离同名书、缓存、进度与笔记，原账号回来可恢复', async (t) => {
  const { api, client, url, root, book, pages } = await fixture(t)
  pages['/user'].userVid = 1002
  assert.equal((await api('/reading/key', { key: 'wrk-test' })).code, 'ACCOUNT')
  assert.equal((await api(url + '/sync', {})).ok, false)
  pages['/user'].userVid = 1001
  await api('/reading/key', { key: 'wrk-test' })
  await api(url + '/sync', {})
  await api('/provider/weread/logout', {})
  assert.deepEqual((await api('/state')).shelf, [])
  assert.deepEqual((await api('/notes')).notes, [])
  const store = new Store({ root })
  await store.patchProvider('weread', { owner: accountId(1002), cookie: 'fixture2' })
  const other = await store.putBook(input)
  assert.notEqual(other.id, book.id)
  const second = client()
  assert.equal((await second('/book/' + book.id)).code, 'NOTFOUND')
  assert.equal((await second('/progress', { bookId: book.id, percent: 0.7 })).ok, false)
  assert.equal((await second('/notes/export')).count, 0)
  assert.equal((await second('/state')).providers[0].readingSync, false)
  await store.patchProvider('weread', { owner: accountId(1001), cookie: 'fixture' })
  const restored = client()
  assert.equal((await restored('/state')).shelf[0].progress.percent, 0.25)
  assert.equal((await restored('/notes')).notes.length, 3)
})

test('目录重排后按章节 ID 还原本地位置、划线和云端想法', async (t) => {
  const { root, api, book, url, client } = await fixture(t)
  await api('/notes', { bookId: book.id, chapterIndex: 0, quote: '一段', mode: 'highlight' })
  await api('/reading/key', { key: 'wrk-test' })
  await api(url + '/sync', {})
  const store = new Store({ root })
  await store.putBook({ ...input, id: book.id, chapters: input.chapters.slice().reverse() })
  const updated = client()
  const result = await updated('/book/' + book.id)
  assert.equal(result.book.progress.chapterIndex, 1)
  assert.equal(result.book.progress.percent, 0.25)
  assert.equal(result.book.remote.chapterUid, 92)
  assert.equal('owner' in result.book, false)
  const { notes } = await updated('/notes')
  assert.equal(notes.find((n) => n.quote === '一段').chapterIndex, 1)
  assert.equal(notes.find((n) => n.reviewId === 'a').chapterIndex, 0)
  const chapter = await updated('/book/' + book.id + '/chapter/1')
  assert.equal(chapter.notes.length, 2)
})

test('扫码模式无需 Key，进度和划线独立更新，保留原有想法和本地笔记', async (t) => {
  const { api, url, book, pages, calls } = await fixture(t)
  t.mock.method(WereadWebApi.prototype, 'progress', async (id) => pages['/book/getprogress'])
  t.mock.method(WereadWebApi.prototype, 'bookmarks', async (id) => pages['/book/bookmarklist'])
  const first = await api(url + '/basic', {})
  assert.equal(first.ok, true, first.error)
  assert.equal(first.book.remote.chapterOffset, 2)
  assert.equal(first.notes.length, 1)
  assert.equal(first.notes[0].quote, '原文')
  assert.equal(calls.length, 0)
  await api('/reading/key', { key: 'wrk-test' })
  await api(url + '/sync', {})
  await api('/reading/key', { key: '' })
  await api('/notes', { bookId: book.id, chapterIndex: 0, quote: '一段', mode: 'highlight' })
  pages['/book/bookmarklist'] = { hasMore: 1, updated: [] }
  pages['/book/getprogress'].book.progress = 50
  const partial = await api(url + '/basic', {})
  assert.equal(partial.marksFailed, true)
  assert.equal(partial.marksIssue, 'incomplete')
  pages['/book/bookmarklist'] = { hasMore: '0', updated: [{ bookmarkId: 'm1', markText: '原文' }] }
  const complete = await api(url + '/basic', {})
  assert.equal(complete.marksFailed, false)
  assert.equal(complete.notes.length, 4)
  const expired = t.mock.method(WereadWebApi.prototype, 'bookmarks', async () => {
    throw Object.assign(new Error('untrusted response'), { code: 'weread/session-expired' })
  })
  const retry = await api(url + '/basic', {})
  expired.mock.restore()
  assert.equal(retry.marksIssue, 'auth')
  assert.equal(retry.notes.length, 4)
  assert.doesNotMatch(JSON.stringify(retry), /untrusted response/)
  assert.equal(partial.book.remote.percent, 50)
  assert.equal(partial.notes.length, 4)
  pages['/book/getprogress'] = {}
  pages['/book/bookmarklist'] = { updated: [] }
  const removed = await api(url + '/basic', {})
  assert.equal(removed.progressFailed, true)
  assert.equal(removed.book.remote.percent, 50)
  assert.equal(removed.notes.length, 3)
  assert.equal(removed.notes.filter((n) => n.mode === 'thought').length, 2)
  assert.equal(removed.book.progress.percent, 0.25)
})

test('相同选区重复提交只存一次，正文相同的不同选区仍能独立保存', async (t) => {
  const { api, book, client } = await fixture(t)
  const note = { bookId: book.id, chapterIndex: 0, chapterUid: '41', quote: '原文', range: '2-4', mode: 'highlight' }
  const [first, retry] = await Promise.all([api('/notes', note), api('/notes', note)])
  assert.equal(first.ok, true)
  assert.equal(first.note.id, retry.note.id)
  const different = await api('/notes', { ...note, range: '22-24' })
  assert.notEqual(different.note.id, first.note.id)
  const thought = await api('/notes', { ...note, mode: 'thought', note: '再想想' })
  assert.notEqual(thought.note.id, first.note.id)
  assert.equal((await api('/notes', { ...note, chapterUid: '92' })).code, 'STALE')
  assert.equal((await client()('/notes')).notes.length, 3)
})

test('先发后至的旧云端响应不能覆盖新进度或恢复已删除的划线', async (t) => {
  const { api, url, pages, client } = await fixture(t)
  const started = Promise.withResolvers()
  const slow = Promise.withResolvers()
  let count = 0
  t.mock.method(WereadWebApi.prototype, 'progress', async () => pages['/book/getprogress'])
  t.mock.method(WereadWebApi.prototype, 'bookmarks', async () => {
    if (count++ === 0) {
      started.resolve()
      return slow.promise
    }
    return { updated: [] }
  })
  const first = api(url + '/basic', {})
  await started.promise
  pages['/book/getprogress'].book.progress = 91
  const latest = await api(url + '/basic', {})
  slow.resolve(pages['/book/bookmarklist'])
  assert.equal(latest.book.remote.percent, 91)
  assert.equal((await first).ok, false)
  assert.equal((await client()('/state')).shelf[0].remote.percent, 91)
  assert.deepEqual((await client()('/notes')).notes, [])
})

test('同一划线合并展示、计数与导出，备份保留两份，云端删除不丢本地副本', async (t) => {
  const { api, url, book, pages, client } = await fixture(t)
  t.mock.method(WereadWebApi.prototype, 'progress', async () => pages['/book/getprogress'])
  t.mock.method(WereadWebApi.prototype, 'bookmarks', async () => pages['/book/bookmarklist'])
  const input = { bookId: book.id, chapterIndex: 0, quote: '原文', range: '2-4', mode: 'highlight' }
  const local = await api('/notes', input)
  const synced = await api(url + '/basic', {})
  assert.equal(synced.notes.length, 1)
  assert.equal(synced.notes[0].localCopy, local.note.id)
  assert.equal((await api('/notes', input)).note.id, synced.notes[0].id)
  assert.equal((await api('/state')).shelf[0].notes, 1)
  assert.equal((await api('/notes/export')).count, 1)
  assert.equal((await api('/notes?copies=all')).notes.length, 2)
  pages['/book/bookmarklist'] = { updated: [] }
  await api(url + '/basic', {})
  assert.deepEqual((await client()('/notes')).notes, [local.note])
})
