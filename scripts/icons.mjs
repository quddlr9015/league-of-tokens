// Draws the tray icons (a small bar chart) as PNGs without an image library.
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

function png(size, color, draw) {
  const pixels = Buffer.alloc(size * size * 4)
  const fill = (x0, y0, x1, y1) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) pixels.set(color, (y * size + x) * 4)
  }
  draw(fill, size / 16)
  const rows = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'ascii')
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

// Four rising bars on a baseline, on a 16-unit grid.
const chart = (fill, u) => {
  const bar = (x, top) => fill(Math.round(x * u), Math.round(top * u), Math.round((x + 2) * u), Math.round(13 * u))
  bar(2, 9); bar(5.5, 6); bar(9, 7.5); bar(12.5, 3)
  fill(Math.round(1 * u), Math.round(13 * u), Math.round(15 * u), Math.round(14.2 * u))
}
const out = process.argv[2]
writeFileSync(out + '/trayTemplate.png', png(16, [0, 0, 0, 255], chart))
writeFileSync(out + '/trayTemplate@2x.png', png(32, [0, 0, 0, 255], chart))
writeFileSync(out + '/tray.png', png(32, [23, 121, 76, 255], chart))
