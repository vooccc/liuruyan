import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGameSmoothStream, formatGameThinkingMarkdown, type GameStreamChunk } from './gameSmoothStream'

afterEach(() => {
  vi.useRealTimers()
})

describe('createGameSmoothStream', () => {
  it('emits thinking in paced sentence chunks and force-flushes remaining thinking before speech text starts', () => {
    vi.useFakeTimers()
    const emitted: GameStreamChunk[] = []
    const stream = createGameSmoothStream((chunk) => emitted.push(chunk))

    const base = {
      playerId: 'a3',
      playerName: '韩清雪',
      seatIndex: 4,
      actionKind: 'day_speech',
    }

    // 一次涌入多句思考：首拍只切出一小句，剩余按节拍吐出
    stream.push({
      ...base,
      kind: 'thinking',
      text: '先盘1号和3号对跳预言家的视角。1号提到了3号吃刀被救，这是女巫才知道的隐秘信息。所以1号大概率是狼，今天出1号。',
    })

    expect(emitted).toHaveLength(1)
    expect(emitted[0].kind).toBe('thinking')
    expect(emitted[0].text.length).toBeLessThan(40)

    // 推进一个节拍后吐出下一句
    vi.advanceTimersByTime(130)
    expect(emitted.length).toBeGreaterThanOrEqual(2)

    // 此时正文开始到达：必须先同步排空所有剩余思考，再输出正文，保证顺序不乱
    stream.push({
      ...base,
      kind: 'text',
      text: '我站3号真预言家，今天出1号。',
    })

    const firstTextIdx = emitted.findIndex((c) => c.kind === 'text')
    expect(firstTextIdx).toBeGreaterThan(0)
    const thinkingBeforeText = emitted
      .slice(0, firstTextIdx)
      .filter((c) => c.kind === 'thinking')
      .map((c) => c.text)
      .join('')
    expect(thinkingBeforeText).toBe(
      '先盘1号和3号对跳预言家的视角。1号提到了3号吃刀被救，这是女巫才知道的隐秘信息。所以1号大概率是狼，今天出1号。',
    )
    expect(emitted[firstTextIdx].text).toContain('我站3号真预言家')

    stream.dispose()
  })

  it('resets buffers cleanly when a new turn starts', () => {
    vi.useFakeTimers()
    const emitted: GameStreamChunk[] = []
    const stream = createGameSmoothStream((chunk) => emitted.push(chunk))

    stream.push({
      kind: 'thinking',
      playerId: 'a1',
      playerName: '克劳德',
      seatIndex: 0,
      actionKind: 'day_speech',
      text: '还没凑够节拍的短思考',
    })
    expect(emitted).toHaveLength(0)

    stream.reset()
    vi.advanceTimersByTime(500)
    expect(emitted).toHaveLength(0)
    stream.dispose()
  })
})

describe('formatGameThinkingMarkdown', () => {
  it('preserves existing markdown paragraphs and bullet lists untouched', () => {
    const md = [
      '**局势判断**',
      '',
      '- 1号疑似悍跳狼',
      '- 3号查验4号金水逻辑更顺',
    ].join('\n')

    expect(formatGameThinkingMarkdown(md)).toBe(md)
  })

  it('monotonically splits unbroken dense reasoning walls into readable paragraphs without breaking decimals', () => {
    const dense =
      'Usually fake seer may give false check to confuse. But saying 2 is wolf teammate would be bad. Better not say 2 wolf teammate. '
      + 'Score is 1.5 for seat 3. Wolf坑: 1 and 6? Since 4 suggested 1,6; if I follow maybe 1 and 4? Need own狼坑. '
      + 'If 1 is wolf, other wolf could be 3? Because 3 counter-claims seer maybe wolf踩狼.'

    const formatted = formatGameThinkingMarkdown(dense)
    expect(formatted).toContain('\n\n')
    expect(formatted).toContain('1.5')

    // 验证单调性：继续追加新句不会改变前面已经形成的段落边界
    const extended = `${dense} However 3 gave 4 water and 4 supports 3.`
    const formattedExtended = formatGameThinkingMarkdown(extended)
    const firstPara = formatted.split('\n\n')[0]
    expect(formattedExtended.startsWith(`${firstPara}\n\n`)).toBe(true)
  })
})
