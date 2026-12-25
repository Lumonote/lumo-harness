import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function ensureWindowsIcon(desktopRoot) {
  const iconPath = resolve(desktopRoot, 'icons', 'icon.ico')
  const png = readFileSync(resolve(desktopRoot, 'icons', 'icon.png'))
  // An ICO may contain PNG-compressed image data. Keeping the source PNG as
  // the payload avoids requiring ImageMagick or a Windows-only icon tool.
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(1, 4)
  const entry = Buffer.alloc(16)
  entry.writeUInt8(0, 0) // 0 means 256px or larger
  entry.writeUInt8(0, 1)
  entry.writeUInt8(0, 2)
  entry.writeUInt8(0, 3)
  entry.writeUInt16LE(1, 4)
  entry.writeUInt16LE(32, 6)
  entry.writeUInt32LE(png.length, 8)
  entry.writeUInt32LE(header.length + entry.length, 12)
  writeFileSync(iconPath, Buffer.concat([header, entry, png]))
}

