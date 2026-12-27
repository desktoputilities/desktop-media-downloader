import { describe, expect, it } from 'vitest'
import { releaseCoversPlatform } from './app-updates'

describe('releaseCoversPlatform', () => {
  it('offers an update only to platforms whose files are published', () => {
    const windowsOnly = [{ name: 'Desktop-Media-Downloader-Windows-1.1.1-Setup.exe' }, { name: 'latest.yml' }]
    expect(releaseCoversPlatform(windowsOnly, 'win32')).toBe(true)
    expect(releaseCoversPlatform(windowsOnly, 'linux')).toBe(false)
    expect(releaseCoversPlatform(windowsOnly, 'darwin')).toBe(false)
    expect(releaseCoversPlatform([...windowsOnly, { name: 'a.dmg' }], 'darwin')).toBe(true)
    expect(releaseCoversPlatform(undefined, 'win32')).toBe(false)
  })
})
