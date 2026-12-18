import assert from 'node:assert/strict'
import test from 'node:test'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createApi } from '../lib/api.js'
import { Store } from '../lib/store.js'

async function temporaryStore(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lamplit-store-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return new Store({ root })
}

const item = { sourceId: '42', title: '山中' }
const online = { ...item, source: 'weread', format: 'online' }
const first = { title: '上山', chapterId: '11', blocks: null }
const blocks = [{ t: 'p', x: '清晨的雾' }]

test('批量同步只写索引，批内去重并保留最后一次更新', async (t) => {
  const store = await temporaryStore(t)
  const rows = await store.putOnlineBooks('weread', [item, { ...item, sourceId: 42, title: '新书名' }])
  assert.deepEqual(
    rows.map((row) => row.created),
    [true, false],
  )
  const books = await new Store({ root: store.root }).books()
  assert.equal(books.length, 1)
  const [book] = books
  assert.equal(book.title, '新书名')
  assert.deepEqual((await store.readBook(book.id)).chapters, [])
  assert.deepEqual(await fsp.readdir(store.root), ['state.json'])
})

test('再次同步并重启后，目录、正文和本地进度仍在，云端信息更新', async (t) => {
  const store = await temporaryStore(t)
  const { id } = await store.putBook({ ...online, chapters: [first] })
  await store.patchChapter(id, 0, blocks)
  await store.updateProgress({ bookId: id, chapterIndex: 0, percent: 0.3 })
  await store.putOnlineBooks('weread', [{ ...item, percent: 70 }])
  const { book, chapters } = await new Store({ root: store.root }).readBook(id)
  assert.deepEqual(chapters[0]?.blocks, blocks)
  assert.equal(book.progress.percent, 0.3)
  assert.equal(book.remote.percent, 70)
  assert.equal(book.tocStale, true)
})

test('刷新目录按章节 ID 复用正文，新增章按需加载', async (t) => {
  const store = await temporaryStore(t)
  const { id } = await store.putBook({ ...online, chapters: [first] })
  await store.patchChapter(id, 0, blocks)
  await store.putOnlineBooks('weread', [item])
  await store.putBook({ ...online, chapters: [first, { ...first, chapterId: '12', title: '下山' }] })
  const { book, chapters } = await store.readBook(id)
  assert.deepEqual(chapters[0].blocks, blocks)
  assert.equal(chapters[1].blocks, null)
  assert.equal(book.chars, 4)
  assert.ok(!book.tocStale)
})

test('空目录不覆盖旧缓存，章节改名或锁定后不沿用旧正文', async (t) => {
  const store = await temporaryStore(t)
  const second = { ...first, chapterId: '12', title: '下山' }
  const { id } = await store.putBook({
    ...online,
    chapters: [
      { ...first, blocks },
      { ...second, blocks },
    ],
  })
  await assert.rejects(store.putBook({ ...online, chapters: [] }), /目录为空/)
  assert.deepEqual((await store.readBook(id)).chapters[0].blocks, blocks)
  await store.putBook({
    ...online,
    chapters: [
      { ...first, locked: true },
      { ...second, title: '夜归' },
    ],
  })
  assert.deepEqual(
    (await store.readBook(id)).chapters.map((chapter) => chapter.blocks),
    [null, null],
  )
})

test('未登录时目录刷新失败，仍可通过阅读接口打开已缓存的章节', async (t) => {
  const store = await temporaryStore(t)
  const { id } = await store.putBook({ ...online, chapters: [{ ...first, blocks }] })
  await store.putOnlineBooks('weread', [item])
  const api = createApi({ ctx: {}, config: { root: store.root } })
  const url = 'http://localhost/lamplit/api/book/' + id
  const book = await (await api.handle(new Request(url))).json()
  assert.ok(book.tocError)
  assert.equal(book.chaptersReady, 1)
  const result = await (await api.handle(new Request(url + '/chapter/0'))).json()
  assert.deepEqual(result.chapter.blocks, blocks)
})

test('首页查询章名不累计打开次数，也不改最近阅读时间', async (t) => {
  const store = await temporaryStore(t)
  const { id } = await store.putBook({ ...online, chapters: [{ ...first, blocks }] })
  const api = createApi({ config: { root: store.root } })
  const response = await api.handle(new Request('http://localhost/lamplit/api/book/' + id + '?preview=1'))
  assert.equal((await response.json()).toc[0].title, first.title)
  const state = await new Store({ root: store.root }).stateSnapshot()
  assert.equal(state.stats.opened, 0)
  assert.equal(state.shelf[0].lastOpenedAt, 0)
})

test('连续换章只解析一次正文，章节回写和整书替换后立即读到新内容', async (t) => {
  const store = await temporaryStore(t)
  const { id } = await store.putBook({ ...online, chapters: [first] })
  const read = t.mock.method(fsp, 'readFile')
  await Promise.all([store.readBook(id), store.readBook(id)])
  await store.readBook(id)
  assert.equal(read.mock.callCount(), 1)
  await store.patchChapter(id, 0, blocks)
  assert.deepEqual((await store.readBook(id)).chapters[0].blocks, blocks)
  await store.putBook({ ...online, chapters: [{ ...first, title: '改名' }] })
  assert.equal((await store.readBook(id)).chapters[0].title, '改名')
  await store.deleteBook(id)
  assert.equal(await store.readBook(id), null)
})

test('首次目录定位不当作本机阅读，晚到的进度按章节 ID 保存', async (t) => {
  const store = await temporaryStore(t)
  const second = { ...first, chapterId: '12', title: '下山' }
  await store.putOnlineBooks('weread', [{ ...item, chapterUid: 12, percent: 60 }])
  const { id, progress } = await store.putBook({ ...online, chapters: [first, second] })
  assert.equal(progress.chapterIndex, 1)
  assert.equal(progress.percent, 0)
  assert.equal(progress.updatedAt, 0)
  const idle = await store.updateProgress({ bookId: id, chapterIndex: 1, chapterUid: '12', percent: 0, seconds: 10 })
  assert.equal(idle.progress.updatedAt, 0)
  await store.putBook({ ...online, chapters: [second, first] })
  const moved = await store.updateProgress({ bookId: id, chapterIndex: 1, chapterUid: '12', percent: 0.4 })
  assert.equal(moved.progress.chapterIndex, 0)
  assert.ok(moved.progress.updatedAt > 0)
  await store.putBook({ ...online, chapters: [first] })
  await assert.rejects(store.updateProgress({ bookId: id, chapterIndex: 0, chapterUid: '12', percent: 0.9 }), /章节/)
  assert.equal((await store.book(id)).progress.percent, 0.4)
})
