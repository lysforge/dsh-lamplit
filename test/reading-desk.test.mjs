import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createApi } from '../lib/api.js'
import { Store } from '../lib/store.js'
import { ReadingIndex } from '../lib/reading-index.js'
import { searchBook } from '../lib/study.js'

const chapter = (title, ...lines) => ({ title, blocks: lines.map((x) => ({ t: 'p', x })) })
const chapters = [
  chapter('初遇', '林舟与阿青在码头', '[A]. 风过湖边。', '夜雨。'),
  chapter('出发', '林舟去了山顶', '人群中看见老友', '未读秘密'),
  chapter('未来', '未来结局'),
]
const initial = { chapterIndex: 0, block: 0, char: 8, mode: 'recap' }
async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lamplit-index-'))
  const store = new Store({ root })
  const book = await store.putBook({ title: '行路', source: 'local', format: 'txt', chapters })
  const requests = []
  const tools = new Map()
  const model = { provider: 'mock', model: 'word' }
  const services = {
    agentDefaultModel: { currentSelection: () => model },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    llm: {
      async *stream(options) {
        const prompt = options.messages[0].content[0].text
        requests.push(prompt)
        await new Promise((resolve) => setTimeout(resolve, 4))
        yield { type: 'usage', usage: { inputTokens: 65, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5 } }
        yield {
          type: 'text-delta',
          text: prompt.includes('JSON 数组')
            ? prompt.includes('阿青')
              ? '[{"from":"林舟","to":"阿青","ref":1,"label":"同行"}]'
              : '[]'
            : '相遇并出发。[1]',
        }
      },
    },
  }
  let api
  function restart() {
    api?.close()
    api = createApi({ config: { root }, ctx: { get: (n) => services[n] } })
  }
  restart()
  t.after(async () => {
    api.close()
    await rm(root, { recursive: true, force: true })
  })
  async function post(route, data) {
    const res = await api.handle(
      new Request('http://localhost/lamplit/api/' + route, { method: 'POST', body: JSON.stringify(data) }),
    )
    return res.json()
  }
  const run = (data = initial, action = 'study') => post('book/' + book.id + '/' + action, data)
  return { root, store, book, run, post, restart, requests, model, services, tools }
}

test('索引精确匹配、短词和标点，重启只替换变化章节，删章不残留', async (t) => {
  const { root, book } = await setup(t)
  const index = new ReadingIndex(root, book)
  assert.equal((await index.sync(chapters)).changed, 3)
  assert.equal((await stat(index.file)).mode & 0o777, 0o600)
  for (const query of ['舟', '林舟', '[a].', '舟与阿青', '。', '" OR', '雨', '未读秘密'])
    assert.deepEqual(searchBook(chapters, query, 0, index), searchBook(chapters, query))
  index.close()
  const other = new ReadingIndex(root, book)
  const next = [chapters[0], chapter('离开', '新人物')]
  assert.equal((await other.sync(next)).changed, 1)
  assert.equal(searchBook(next, '秘密', 0, other).count, 0)
  assert.equal(searchBook(next, '新人物', 0, other).count, 1)
  assert.equal((await other.sync(structuredClone(next))).changed, 0)
  other.close()
})

test('并发和重启命中只调一次，估算节省与 DSH 实际用量分开，切模型、强度和预算后失效', async (t) => {
  const { run, post, requests, restart, model } = await setup(t)
  const results = await Promise.all([run(), run(), run()])
  assert.ok(
    results.every((r) => r.ok),
    JSON.stringify(results),
  )
  assert.equal(requests.length, 1)
  restart()
  assert.equal((await run()).usage.hit, true)
  assert.deepEqual((await run({}, 'usage')).stats, {
    calls: 1,
    hits: 3,
    actual: 100,
    estimated: 0,
    saved: 300,
    entries: 1,
  })
  model.model = 'b'
  await run()
  model.reasoningEffort = 'high'
  await run()
  await post('settings', { patch: { aiBudget: 1000 } })
  await run()
  await run({ ...initial, refresh: true })
  assert.equal(requests.length, 5)
  await run({}, 'clear')
  assert.equal((await run({}, 'usage')).stats.entries, 0)
  await run()
  assert.equal(requests.length, 6)
})
test('回顾重用旧摘要和新段落，回退不复用未来摘要，章节变更失效', async (t) => {
  const { run, requests, store, book, restart } = await setup(t)
  await run()
  const next = { ...initial, chapterIndex: 1, block: 1, char: 3 }
  const result = await run(next)
  assert.equal(result.incremental, true, JSON.stringify(result))
  assert.match(requests[1], /既有回顾/)
  assert.match(requests[1], /林舟去了山顶/)
  assert.doesNotMatch(requests[1], /码头|老友|未读秘密|未来结局/)
  await run({ ...initial, char: 2 })
  assert.doesNotMatch(requests[2], /既有回顾|码头/)
  await store.putBook({ ...book, chapters: [chapter('新版本', '重新认识'), ...chapters.slice(1)] })
  restart()
  assert.equal((await run(next)).incremental, false)
  assert.match(requests[3], /重新认识/)
})
test('工具默认不注册，受阅读边界和单独笔记授权约束，撤销后旧引用失效', async (t) => {
  const { run, post, tools, requests, book } = await setup(t)
  const p = { ...initial, chapterIndex: 1, block: 1, char: 3, allow: true }
  await post('notes', { bookId: book.id, quote: '林舟', note: '私密', chapterIndex: 0 })
  assert.equal(tools.size, 0)
  await run(p, 'share')
  const tool = tools.get('lamplit_read')
  await assert.rejects(tool.execute({ action: 'notes' }))
  assert.equal(JSON.parse(await tool.execute({ action: 'excerpt' })).text, '人群中')
  assert.deepEqual(JSON.parse(await tool.execute({ action: 'search', query: '秘密' })), [])
  await assert.rejects(tool.execute({ action: 'excerpt', chapter: 2, block: 0 }))
  assert.equal(requests.length, 0)
  await run({ ...p, notes: true }, 'share')
  await assert.rejects(tool.execute({ action: 'progress' }))
  const updated = tools.get('lamplit_read')
  assert.match(await updated.execute({ action: 'notes' }), /私密/)
  await run(p)
  assert.match(await updated.execute({ action: 'recap' }), /相遇/)
  await run({ allow: false }, 'share')
  assert.equal(tools.size, 0)
  await assert.rejects(updated.execute({ action: 'progress' }))
})
test('失败不缓存、长问答遵守精简预算、划词复用、估算用量有标识', async (t) => {
  const { run, post, services, requests, book } = await setup(t)
  services.llm.stream = async function* ({ messages }) {
    requests.push(messages[0].content[0].text)
    yield { type: 'text-delta', text: requests.length === 1 ? '无引用' : '相遇。[1]' }
  }
  assert.equal((await run()).ok, false)
  assert.equal((await run()).usage.estimated, true)
  await post('settings', { patch: { aiBudget: 1000 } })
  const result = await run({ ...initial, mode: 'ask', question: '谁'.repeat(420) })
  assert.ok(result.usage.inputEstimate <= 1000)
  const input = { bookId: book.id, mode: 'explain', chapterIndex: 0, bookTitle: '题'.repeat(48), chapterTitle: '章'.repeat(48), text: '海'.repeat(3500) }
  assert.ok((await post('ai/ask', input)).usage.inputEstimate <= 1000)
  assert.equal((await post('ai/ask', input)).usage.hit, true)
  assert.equal(requests.length, 4)
})
test('仅翻页没有新增正文时复用记忆，人物关系独立累积', async (t) => {
  const { run, requests } = await setup(t)
  await run()
  assert.equal((await run({ ...initial, block: 1, char: 0 })).usage.hit, true)
  const graph = { ...initial, mode: 'graph' }
  assert.equal((await run(graph)).edges.length, 1)
  const updated = await run({ ...graph, chapterIndex: 1 })
  assert.equal(updated.incremental, true)
  assert.equal(updated.edges.length, 1)
  assert.match(updated.sources.find((s) => s.ref === updated.edges[0].ref).text, /码头/)
  assert.doesNotMatch(requests[2], /码头/)
  assert.equal(requests.length, 3)
})
test('清空期间返回的旧回答不能写回', async (t) => {
  const { run, services } = await setup(t)
  const ready = Promise.withResolvers(),
    gate = Promise.withResolvers()
  services.llm.stream = async function* () {
    ready.resolve()
    await gate.promise
    yield { type: 'text-delta', text: '相遇。[1]' }
  }
  const response = run()
  await ready.promise
  await run({}, 'clear')
  gate.resolve()
  assert.equal((await response).ok, false)
  const { stats } = await run({}, 'usage')
  assert.equal(stats.entries, 0)
  assert.equal(stats.calls, 0)
})
test('同一本在线书按账号隔离缓存，退出立即撤销工具', async (t) => {
  const { store, restart, post, tools, requests } = await setup(t)
  async function login(owner) {
    await store.patchProvider('fanqie', { owner })
    const b = await store.putBook({
      source: 'fanqie',
      sourceId: '12345',
      format: 'online',
      title: '行路',
      chapters: chapters.map((ch, i) => ({ ...ch, chapterId: String(i + 1) })),
    })
    restart()
    return (a = 'study') => post('book/' + b.id + '/' + a, { ...initial, scope: b.scope, allow: true })
  }
  const read = await login('A')
  assert.equal((await read()).ok, true)
  await read('share')
  const tool = tools.get('lamplit_read')
  assert.ok(tool)
  assert.equal((await post('provider/fanqie/logout', {})).ok, true)
  assert.equal(tools.size, 0)
  await assert.rejects(tool.execute({ action: 'progress' }))
  const other = await login('B')
  assert.equal((await other('usage')).stats.entries, 0)
  await other()
  const back = await login('A')
  assert.equal((await back()).usage.hit, true)
  assert.equal(requests.length, 2)
})
