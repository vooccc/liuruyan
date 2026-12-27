// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { setApiToken } from '../api/base'
import { getAgentReferenceUrl } from '../api/tts'
import { getUploadedFileUrl } from './userAttachmentFooter'

afterEach(() => {
  setApiToken(null)
})

describe('media direct URLs attach session auth token', () => {
  it('getUploadedFileUrl includes token query param when API token is configured', () => {
    setApiToken('tok_abc_123')
    const url = getUploadedFileUrl('~\\.liuruyan-dev\\uploads\\1798216456893_image.png')
    expect(url).toContain('/chat/upload/file?path=')
    expect(url).toContain('1798216456893_image.png')
    expect(url).toContain('&token=tok_abc_123')
  })

  it('getUploadedFileUrl omits token param when no API token is set', () => {
    setApiToken(null)
    const url = getUploadedFileUrl('/tmp/pic.png')
    expect(url).toContain('/chat/upload/file?path=%2Ftmp%2Fpic.png')
    expect(url).not.toContain('token=')
  })

  it('getAgentReferenceUrl includes token query param when API token is configured', () => {
    setApiToken('tok_tts_456')
    const url = getAgentReferenceUrl('agent_1', 'ref clip.wav')
    expect(url).toContain('/tts/agents/agent_1/reference/ref%20clip.wav')
    expect(url).toContain('?token=tok_tts_456')
  })
})
