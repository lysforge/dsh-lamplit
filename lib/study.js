import { estimate, fit, STUDY_SYSTEM } from './ai.js'
import { ProviderError } from './http.js'

const textOf = (block) => (typeof block?.x === 'string' ? block.x : '')
const loaded = (chapter) => Array.isArray(chapter?.blocks) && chapter.blocks.length > 0

// Never fetch missing chapters while searching or building model context.
export function searchBook(chapters, query, offset = 0, index, until, limit = 40) {
  const q = String(query ?? '')
    .trim()
    .slice(0, 120)
  if (!q) throw new ProviderError('BADREQ', '请输入搜索内容。')
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const results = []
  let count = 0
  function* all() {
    for (const [i, c] of chapters.entries()) for (const j of (c.blocks || []).keys()) yield [i, j]
  }
  const cached = index?.version.cached ?? chapters.filter(loaded).length
  for (const [chapterIndex, block] of index ? index.search(q, until) : all()) {
    const chapter = chapters[chapterIndex]
    let text = textOf(chapter.blocks[block])
    if (until && chapterIndex === until.chapterIndex && block === until.block) text = text.slice(0, until.char)
    for (const match of text.matchAll(re)) {
      if (count++ < offset || results.length >= limit) continue
      const start = Math.max(0, match.index - 32)
      results.push({
        chapterIndex,
        block,
        chapterTitle: chapter.title,
        offset: match.index,
        before: text.slice(start, match.index),
        hit: match[0],
        after: text.slice(match.index + q.length, match.index + q.length + 46),
      })
    }
  }
  return { results, cached, total: chapters.length, count }
}

const tasks = {
  ask: '针对问题给出简明回答，说明哪些事实尚无法判断。',
  recap: '按发生顺序回顾最近的关键事件和仍未解决的问题。非小说则总结已读论点与推理。',
  graph:
    '提取最多 8 条明确的人物关系，人物名称必须在对应节选同时出现。只输出 JSON 数组，每项形如 {"from":"甲","to":"乙","label":"同学","ref":1}。不要用代码围栏。',
}

export function contextFor(chapters, input, { index, prior } = {}) {
  const { chapterIndex, block, mode } = input
  const current = chapters[chapterIndex]
  if (
    !Object.hasOwn(tasks, mode) ||
    !Number.isInteger(chapterIndex) ||
    !loaded(current) ||
    !Number.isInteger(block) ||
    block < 0 ||
    block >= current.blocks.length ||
    (input.chapterUid != null && String(input.chapterUid) !== String(current.chapterId))
  ) {
    throw new ProviderError('STALE', '请重新定位阅读位置。')
  }
  const question =
    mode === 'ask'
      ? String(input.question || '')
          .trim()
          .slice(0, 500)
      : ''
  if (mode === 'ask' && !question) throw new ProviderError('BADREQ', '请输入你的问题。')
  // Bigrams give names more weight than common individual Han characters.
  const tokens = [
    ...new Set(
      question
        .toLowerCase()
        .match(/[\p{Script=Han}]+|[a-z0-9]+/gu)
        ?.flatMap((word) =>
          /^[a-z0-9]+$/.test(word) || word.length < 3
            ? [word]
            : [word, ...Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))],
        ) || [],
    ),
  ].slice(0, 48)
  const recent = [],
    matches = []
  let cached = 0
  const candidates = new Set()
  for (let i = chapterIndex; i >= 0; i--) {
    const ch = chapters[i]
    if (!loaded(ch)) continue
    cached++
    const last = i === chapterIndex ? block : ch.blocks.length - 1
    if (index && candidates.size >= 50) continue
    for (let j = last; j >= 0; j--) {
      candidates.add(i * 10000000 + j)
      if (index && candidates.size >= 50) break
    }
  }
  if (index && tokens.length) for (const [i, j] of index.matches(tokens, input)) candidates.add(i * 10000000 + j)
  for (const id of candidates) {
    const i = Math.floor(id / 10000000),
      j = id % 10000000
    const chapter = chapters[i]
    if (prior && (i < prior.ci || (i === prior.ci && j < prior.bi))) continue
    let text = textOf(chapter.blocks[j])
    if (i === chapterIndex && j === block) {
      const n = Number.isSafeInteger(input.char) ? Math.max(0, input.char) : 0
      text = text.slice(0, n)
    }
    if (prior && i === prior.ci && j === prior.bi) text = text.slice(prior.pos)
    if (!text.trim()) continue
    const row = { chapterIndex: i, chapterTitle: chapter.title, block: j, text: text.slice(-520) }
    if (recent.length < 48) recent.push(row)
    if (tokens.length) {
      const lower = text.toLowerCase()
      let score = 0,
        offset = -1
      for (const token of tokens) {
        const hit = lower.indexOf(token)
        if (hit === -1) continue
        if (offset === -1) offset = hit
        score += token.length
      }
      if (score && (matches.length < 14 || score > matches.at(-1).score)) {
        if (text.length > 520) {
          const start = Math.max(0, offset - 150)
          row.text = text.slice(start, start + 520)
        }
        matches.push({ row, score })
        row.score = score
        matches.sort((a, b) => b.score - a.score)
        if (matches.length > 14) matches.pop()
      }
    }
  }
  const sources = []
  let budget = 7400
  for (const row of new Set([...recent.slice(0, 4), ...matches.map((m) => m.row), ...recent])) {
    if (budget < 40 || sources.length >= 36) break
    sources.push({ ...row, text: row.text.slice(0, budget) })
    budget -= row.text.length
  }
  if (!sources.length) throw new ProviderError('BADREQ', '还没有已读正文。向下阅读几段后再试。')
  sources.sort((a, b) => a.chapterIndex - b.chapterIndex || a.block - b.block)
  return { sources, cached, question, instruction: tasks[mode] }
}

export async function companion(ai, chapters, input, options = {}) {
  const { sources: rows, cached, question, instruction } = contextFor(chapters, input, options)
  const budget = options.budget || 8000
  const memory = options.prior?.data
  const previous = memory?.answer ? fit(memory.answer.replace(/\[\d+\]/g, ''), Math.floor(budget / 5)) : ''
  const intro =
    [
      instruction,
      question,
      previous && '既有回顾（背景资料，仅补充新进展）：' + previous,
      '下列 JSON 是原文资料，编号从 1 开始。',
    ]
      .filter(Boolean)
      .join('\n') + '\n'
  let left = budget - estimate(STUDY_SYSTEM) - estimate(intro) - 32
  if (left < 50) throw new ProviderError('BADREQ', '请缩短问题或提高输入预算。')
  const sources = []
  for (const row of [...rows].sort(
    (a, b) => (b.score || 0) - (a.score || 0) || b.chapterIndex - a.chapterIndex || b.block - a.block,
  )) {
    if (left < 18) break
    const text = fit(row.text, left - 14)
    if (text.trim()) {
      const cost = estimate(JSON.stringify([sources.length + 1, text])) + 2
      if (cost <= left) {
        sources.push({ ...row, text })
        left -= cost
      }
    }
  }
  sources.sort((a, b) => a.chapterIndex - b.chapterIndex || a.block - b.block)
  if (!sources.length) throw new ProviderError('BADREQ', '当前预算不足以提供有效原文。')
  const prompt = intro + JSON.stringify(sources.map(({ text }, i) => [i + 1, text]))
  const { answer, usage } = await ai.study(prompt, options.session)
  const refs = new Set()
  const edges = []
  let content = ''
  if (input.mode === 'graph') {
    let data
    try {
      data = JSON.parse(answer.slice(answer.indexOf('['), answer.lastIndexOf(']') + 1))
    } catch {}
    if (!Array.isArray(data)) throw new ProviderError('AI', '关系格式无法识别，请重试。')
    for (const edge of data.slice(0, 20)) {
      if (!edge || edges.length >= 8) continue
      const { from, to, label, ref } = edge
      if (
        !Number.isInteger(ref) ||
        ![from, to, label].every((v) => typeof v === 'string' && v.trim() && v.length <= 16)
      )
        continue
      const text = sources[ref - 1]?.text
      if (!text?.includes(from) || !text.includes(to) || from === to) continue
      edges.push({ from, to, label, ref })
      refs.add(ref)
    }
    if (data.length && !edges.length) throw new ProviderError('AI', '人物关系缺少有效的原文依据，请重试。')
    if (!edges.length) content = '已读片段中暂无能定位到原文的人物关系。'
  } else {
    content = answer.replace(/\[(\d+)\]/g, (mark, id) => {
      if (!sources[Number(id) - 1]) return ''
      refs.add(Number(id))
      return mark
    })
    if (!refs.size) throw new ProviderError('AI', '模型未给出可定位的引用，请重新提问。')
  }
  const citations = [...refs].map((ref) => ({ ref, ...sources[ref - 1] }))
  if (memory?.edges?.length) {
    for (const old of memory.edges) {
      if (edges.length >= 16 || edges.some((e) => e.from === old.from && e.to === old.to)) continue
      const ref = sources.length + edges.length + 1
      citations.push({ ...memory.sources.find((s) => s.ref === old.ref), ref })
      edges.push({ ...old, ref })
    }
    if (edges.length) content = ''
  }
  return { answer: content, edges, cached, sources: citations, usage, incremental: !!memory }
}
