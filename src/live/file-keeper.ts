// A live sounding's log on disk, written line by line while it runs: if the
// server dies, everything up to that moment is already in soundings/.
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { encodeEvents } from '../core/saved-log'
import type { LogKeeper } from './engine'

/** Files still being written by this process, by name. They are not earlier soundings yet: not listed, and not removable. */
const open = new Set<string>()
export const isBeingWritten = (name: string): boolean => open.has(name)

export function fileKeeper(soundingId: string, dir = 'soundings'): LogKeeper {
  const path = join(dir, `${soundingId}.jsonl`)
  const name = basename(path)
  let fd: number | null = null
  let failed = false
  const letGo = () => {
    if (fd === null) return
    const f = fd
    fd = null
    open.delete(name)
    closeSync(f)
  }
  return {
    append(added, soFar) {
      if (failed) return
      try {
        if (fd === null) {
          mkdirSync(dir, { recursive: true })
          fd = openSync(path, 'wx') // never into a file that is already there
          open.add(name)
          writeSync(fd, soFar())
        } else writeSync(fd, encodeEvents(added))
      } catch (e) {
        failed = true
        letGo()
        throw e
      }
    },
    finish(all) {
      const whole = fd !== null && !failed
      letGo()
      if (!whole) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(path, all)
      }
      return path
    },
  }
}
