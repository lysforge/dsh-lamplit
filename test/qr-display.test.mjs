import test from 'node:test'
import assert from 'node:assert/strict'
import { qrDisplay } from '../lib/qr-display.js'
import { qrSvg } from '../lib/vendor/weread/qr-login.js'

test('已编码的二维码图片直接显示，不再触发 27828 位溢出', () => {
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const raw = Buffer.concat([pixel, Buffer.alloc(2607 - pixel.length)]).toString('base64')
  assert.throws(() => qrSvg(raw), /27828>18672/)
  const qrImage = 'data:image/png;base64,' + raw
  for (const input of [raw, qrImage, raw.slice(0, 55) + '\n' + raw.slice(55)])
    assert.deepEqual(qrDisplay(input), { qrImage })
})

test('普通链接生成二维码，异常内容不当作图片或可执行标记', () => {
  assert.match(qrDisplay('https://example.org/demo').qrSvg, /^<svg/)
  for (const input of ['data:image/svg+xml;base64,AAAA', 'data:image/png;base64,AA', 'A'.repeat(3476), '<svg/>', ''])
    assert.throws(() => qrDisplay(input), /二维码加载失败/)
})
