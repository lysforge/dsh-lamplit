import { ProviderError } from './http.js'
import { qrSvg } from './vendor/weread/qr-login.js'

// A QR image is already encoded. Passing its base64 through the QR encoder
// either exceeds capacity or produces a scannable but useless second QR.
export function qrDisplay(value) {
  const text = String(value ?? '').trim()
  const invalid = () => { throw new ProviderError('UPSTREAM', '二维码加载失败，请重试。') }
  if (!text || text.length > 512 * 1024) invalid()
  if (/^(data:|iVBOR|\/9j\/|R0lGOD|UklGR)/i.test(text)) {
    const data = text.replace(/^data:image\/(png|jpe?g|gif|webp);base64,/i, '').replace(/\s/g, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) invalid()
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length < 24) invalid()
    const mime = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
      : bytes.readUIntBE(0, 3) === 0xffd8ff ? 'jpeg'
      : /^GIF8[79]a/.test(bytes.toString('ascii', 0, 6)) ? 'gif'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : ''
    if (!mime) invalid()
    return { qrImage: 'data:image/' + mime + ';base64,' + bytes.toString('base64') }
  }
  if (!/^[a-z][\w+.-]*:\/\/[^\s]+$/i.test(text) || Buffer.byteLength(text) > 2331) invalid()
  return { qrSvg: qrSvg(text) }
}
