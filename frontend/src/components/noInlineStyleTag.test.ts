import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

function collectSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry)
    const stat = statSync(fullPath)
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(fullPath))
      continue
    }
    if (/\.(ts|tsx|js|jsx)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
      results.push(fullPath)
    }
  }
  return results
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const part of csp.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [directive, ...sources] = trimmed.split(/\s+/)
    map.set(directive.toLowerCase(), sources)
  }
  return map
}

describe('Tauri CSP regression guards', () => {
  const frontendRoot = resolve(__dirname, '../..')
  const srcRoot = resolve(__dirname, '..')

  it('frontend/src contains no runtime <style>, createElement("style"/"script"), or setAttribute("style") blocked by CSP', () => {
    const offenders: Array<{ file: string; rule: string }> = []
    const rules: Array<[string, RegExp]> = [
      ['runtime <style> tag', /<style[\s>]/i],
      ['document.createElement("style")', /createElement\s*\(\s*['"]style['"]\s*\)/i],
      ['document.createElement("script")', /createElement\s*\(\s*['"]script['"]\s*\)/i],
      ['setAttribute("style", ...)', /setAttribute\s*\(\s*['"]style['"]/i],
    ]
    for (const file of collectSourceFiles(srcRoot)) {
      const content = readFileSync(file, 'utf-8')
      for (const [rule, regex] of rules) {
        if (regex.test(content)) {
          offenders.push({ file, rule })
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('extracted component stylesheets exist and preserve critical layout rules', () => {
    const expected: Array<[string, string[]]> = [
      ['CollabLauncher.css', ['.cl-trigger-primary', '.cl-overlay']],
      ['CronJobsPanel.css', ['.cron-panel']],
      ['MentionDropdown.css', ['.mention-dropdown']],
      ['TasksPanel.css', ['.tool-stats-panel']],
      ['ToastSystem.css', ['.toast-container']],
    ]
    for (const [cssFile, selectors] of expected) {
      const css = readFileSync(resolve(__dirname, cssFile), 'utf-8')
      for (const selector of selectors) {
        expect(css).toContain(selector)
      }
    }
  })

  it('AudioWorklet uses same-origin static public asset instead of Blob URL blocked by script-src self', () => {
    const pcmCapture = readFileSync(resolve(srcRoot, 'voice/pcmCapture.ts'), 'utf-8')
    expect(pcmCapture).not.toMatch(/createObjectURL|new\s+Blob\s*\(/)
    expect(pcmCapture).toContain('voice-pcm-worklet.js')

    const workletPath = resolve(frontendRoot, 'public/voice-pcm-worklet.js')
    expect(existsSync(workletPath)).toBe(true)
    const workletContent = readFileSync(workletPath, 'utf-8')
    expect(workletContent).toContain("registerProcessor('voice-pcm-capture'")
  })

  it('index.html has no inline style="..." attributes (including boot error fallback HTML)', () => {
    const html = readFileSync(resolve(frontendRoot, 'index.html'), 'utf-8')
    // 剔除 HTML / CSS 注释后再检测行内 style="..." 属性
    const withoutComments = html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    expect(withoutComments).not.toMatch(/\bstyle\s*=\s*["']/i)
    for (const cls of [
      '.boot-err-overlay',
      '.boot-err-title',
      '.boot-err-label',
      '.boot-err-pre',
      '.boot-err-meta',
    ]) {
      expect(html).toContain(cls)
    }
  })

  it('tauri.conf.json CSP explicitly permits BrowserPreviewCard frame-src while preserving strict hardening', () => {
    const tauriConf = JSON.parse(
      readFileSync(resolve(frontendRoot, 'src-tauri/tauri.conf.json'), 'utf-8'),
    ) as { app?: { security?: { csp?: string; devCsp?: string } } }

    const prodCsp = tauriConf.app?.security?.csp ?? ''
    const devCsp = tauriConf.app?.security?.devCsp ?? ''
    expect(prodCsp).toBeTruthy()
    expect(devCsp).toBeTruthy()

    const prodMap = parseCspDirectives(prodCsp)
    const devMap = parseCspDirectives(devCsp)

    // 严格安全基线保持不变
    expect(prodMap.get('script-src')).toEqual(["'self'"])
    expect(prodMap.get('object-src')).toEqual(["'none'"])
    expect(prodMap.get('frame-ancestors')).toEqual(["'none'"])
    expect(prodMap.get('form-action')).toEqual(["'self'"])

    // 显式放开 BrowserPreviewCard 所需的 frame-src（本机 dev server + 外部 http/https）
    for (const map of [prodMap, devMap]) {
      const frameSrc = map.get('frame-src') ?? []
      expect(frameSrc).toContain('http://127.0.0.1:*')
      expect(frameSrc).toContain('http://localhost:*')
      expect(frameSrc).toContain('https:')
      expect(frameSrc).toContain('http:')
      expect(frameSrc).not.toContain('javascript:')
      expect(frameSrc).not.toContain('file:')
    }
  })
})
