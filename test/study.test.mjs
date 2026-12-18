import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createApi } from '../lib/api.js'
import { Store } from '../lib/store.js'
import { searchBook, companion, contextFor } from '../lib/study.js'

const chapter = (title, ...rows) => ({ title, blocks: rows.map((x) => ({ t: 'p', x })) })
const chapters = [
  chapter('开篇', '青云和南星在渡口相遇。'),
  chapter('启程', '沿着湖岸走。', '落日余晖。这里是剧透。', '凶手就是…'),
  chapter('未来的章节', '未来结局'),
]
const position = { chapterIndex: 1, block: 1, char: 5, mode: 'ask', question: '青云认识谁？' }

test('全文检索支持字面符号、大小写、多次出现和分页，区分缺失缓存', () => {
  const result = searchBook([chapter('开篇', '[a].'.repeat(43)), { blocks: null }], '[A].', 40)
  assert.equal(result.cached, 1)
  assert.equal(result.total, 2)
  assert.equal(result.count, 43)
  assert.equal(result.results.length, 3)
  assert.equal(result.results[0].offset, 160)
  assert.throws(() => searchBook([], '  '))
})

test('三种伴读只使用截止段落的可见内容，不发送未来标题、段落或问题以外的信息', async () => {
  for (const mode of ['ask', 'recap', 'graph']) {
    const row = await companion(
      {
        study: async (prompt) => {
          assert.doesNotMatch(prompt, /剧透|凶手|结局|未来的章节/)
          assert.match(prompt, /落日余晖/)
          return {
            answer:
              mode === 'graph'
                ? JSON.stringify([
                    { from: '青云', to: '南星', label: '相遇', ref: 1 },
                    { from: '青云', to: '无此人物', label: '相遇', ref: 1 },
                  ])
                : '他们相遇了。[1] [99]',
          }
        },
      },
      chapters,
      { ...position, mode },
    )
    assert.equal(row.sources.length, 1)
    assert.equal(row.sources[0].chapterIndex, 0)
    assert.equal(row.sources[0].block, 0)
    assert.equal(row.edges.length, mode === 'graph' ? 1 : 0)
    assert.doesNotMatch(row.answer, /99/)
  }
})
test('无内容、错误章节、伪造引用与异常图谱安全失败', async () => {
  assert.throws(() => contextFor(chapters, { ...position, chapterIndex: 0, block: 0, char: 0 }))
  assert.throws(() => contextFor(chapters, { ...position, chapterUid: '其他章节' }))
  assert.throws(() => contextFor(chapters, { ...position, block: 500 }))
  const ai = { study: async () => ({ answer: '[999] 没有原文依据' }) }
  await assert.rejects(companion(ai, chapters, position), { code: 'AI' })
  await assert.rejects(companion(ai, chapters, { ...position, mode: 'graph' }), { code: 'AI' })
})

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lamp-study-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store({ root })
  const book = await store.putBook({ source: 'local', format: 'txt', title: '游记', chapters })
  await store.patchProvider('fanqie', { owner: 'A', cookie: 'sensitive-fixture' })
  const remote = await store.putBook({
    source: 'fanqie',
    sourceId: '123',
    format: 'online',
    title: '连载',
    chapters: chapters.map((c, i) => ({ ...c, chapterId: String(i + 1) })),
  })
  const client = () => {
    const api = createApi({ config: { root } })
    return async (route, body, method) =>
      (
        await api.handle(
          new Request('http://localhost/lamplit/api/' + route, {
            method: method || (body ? 'POST' : 'GET'),
            body: JSON.stringify(body),
          }),
        )
      ).json()
  }
  return { client, call: client(), book, remote, root }
}

test('备份恢复补缺、重复导入幂等、保留新进度，不导出凭据不恢复发布权限', async (t) => {
  const { book, remote, call } = await setup(t)
  const mark = await call('notes', { bookId: book.id, mode: 'bookmark', quote: '青云', paragraphIndex: 0 })
  const note = await call('notes', {
    bookId: remote.id,
    scope: remote.scope,
    mode: 'thought',
    visibility: 'public',
    quote: '青云',
    note: '相遇',
  })
  await call('notes/' + note.note.id + '/replies', { bookId: remote.id, text: '回复', visibility: 'public' })
  const { data } = await call('backup')
  assert.equal(data.notes.length, 2)
  assert.doesNotMatch(JSON.stringify(data), /sensitive-fixture|cookie|public|scope|remoteCommentId/)
  for (const row of [mark, note]) await call('notes/' + row.note.id, undefined, 'DELETE')
  await call('progress', { bookId: book.id, chapterIndex: 2, percent: 0.4 })
  const restored = await call('restore', { data })
  assert.equal(restored.restored, 2)
  assert.equal((await call('restore', { data })).restored, 0)
  const list = (await call('notes')).notes
  assert.ok(list.every((n) => n.visibility === 'local'))
  assert.equal(list.find((n) => n.mode === 'thought').replies[0].visibility, 'local')
  assert.equal((await call('state')).shelf.find((b) => b.id === book.id).progress.chapterIndex, 2)
  assert.equal((await call('restore', { data: {} })).ok, false)
})
test('换账号后备份不串号，侧栏请求拒绝旧阅读器', async (t) => {
  const { remote, call, root, client } = await setup(t)
  await call('notes', { bookId: remote.id, scope: remote.scope, mode: 'thought', quote: '青云', note: 'A的想法' })
  const { data } = await call('backup')
  await new Store({ root }).patchProvider('fanqie', { owner: 'B' })
  const other = client()
  assert.equal((await other('restore', { data })).unmatched, 1)
  assert.equal((await other('notes')).notes.length, 0)
  for (const action of ['study', 'search', 'updates', 'seen'])
    assert.equal((await other('book/' + remote.id + '/' + action, { scope: remote.scope })).code, 'ACCOUNT')
})
test('多色划线可重新着色；无默认模型时给出可操作提示', async (t) => {
  const { book, call } = await setup(t)
  const fields = { bookId: book.id, mode: 'highlight', quote: '青云', range: '0-2', color: 'blue' }
  const result = await call('notes', fields)
  assert.equal(result.note.color, 'blue')
  const changed = await call('notes', { ...fields, color: 'rose' })
  assert.equal(changed.note.id, result.note.id)
  assert.equal(changed.note.color, 'rose')
  assert.notEqual((await call('notes', { ...fields, chapterIndex: 1 })).note.id, result.note.id)
  assert.equal((await call('book/' + book.id + '/study', position)).code, 'AI')
  assert.equal((await call('book/' + book.id + '/search', { query: '青云' })).count, 1)
})

test('长篇问答能找到前文人名，保留有限上下文并排除后文', () => {
  const long = Array.from({ length: 1000 }, (_, i) => chapter('章节' + i, '晨雾散去，山中溪水渐响。'.repeat(60)))
  long[18].blocks[0].x = '林舟搭上了渡船。' + long[18].blocks[0].x
  long[999].blocks[0].x = '林舟未来的结局'
  const { sources } = contextFor(long, { mode: 'ask', chapterIndex: 998, block: 0, char: 24, question: '林舟在哪里？' })
  assert.ok(sources.some((s) => s.text.includes('林舟搭上了渡船')))
  assert.ok(sources.every((s) => s.chapterIndex < 999))
  assert.ok(sources.reduce((sum, s) => sum + s.text.length, 0) <= 7400)
})

test('备份补回缺失进度，阅读设置需明确选择才恢复', async (t) => {
  const { call, book } = await setup(t)
  const { data } = await call('backup')
  data.shelf.find((b) => b.id === book.id).progress = { updatedAt: 1000, chapterIndex: 1, percent: 0.23 }
  data.settings.continuous = false
  assert.equal((await call('restore', { data })).positions, 1)
  const state = await call('state')
  assert.equal(state.shelf.find((b) => b.id === book.id).progress.percent, 0.23)
  assert.equal(state.settings.continuous, true)
  await call('restore', { data, settings: true })
  assert.equal((await call('state')).settings.continuous, false)
})

test('DSH 原生模型随宿主切换，划词和伴读不接受客户端模型覆盖、不携带主会话', async t => {
  const { root, book } = await setup(t)
  const seen = []
  let selected = { provider: 'route-a', model: 'first', reasoningEffort: 'high' }
  const services = {
    agentDefaultModel: { currentSelection: () => selected },
    llm: {
      async *stream(options) {
        seen.push(options)
        yield { type: 'text-delta', text: options.messages[0].content[0].text.includes('JSON 数组') ? '[]' : '相遇。[1]' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const api = createApi({ config: { root }, ctx: { get: name => services[name] } })
  const send = async (route, body) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: 'POST', body: JSON.stringify({ ...body, model: 'ignored', provider: 'ignored' }),
    }))
    return response.json()
  }
  for (const mode of ['explain', 'expand', 'ask', 'recap', 'graph']) {
    const route = ['explain','expand'].includes(mode) ? 'ai/ask' : 'book/' + book.id + '/study'
    const result = await send(route, { ...position, text: '青云', mode })
    assert.equal(result.ok, true, result.error)
    const request = seen.at(-1)
    assert.equal(request.provider, selected.provider)
    assert.equal(request.model, selected.model)
    assert.equal(request.reasoningEffort, selected.reasoningEffort)
    assert.equal(request.messages.length, 1)
    assert.ok(!('temperature' in request) && !('sessionId' in request))
    selected = { provider: 'route-b', model: mode }
  }
  selected = null
  assert.equal((await send('book/' + book.id + '/study', position)).code, 'AI')
  assert.equal(seen.length, 5)
})
