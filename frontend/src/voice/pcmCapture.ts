/**
 * 麦克风 PCM 采集：AudioContext（设备原生采样率）→ 线性插值重采样到 16k 单声道 PCM16，
 * 每 100ms 回调一帧（1600 样本 / 3200 字节），附 RMS 电平（0..1，驱动波形动画）。
 *
 * AudioWorklet 代码位于 public/voice-pcm-worklet.js，以同源静态路径加载，
 * 严格兼容 Tauri 生产包 CSP `script-src 'self'`（不使用会被拦截的 Blob URL）。
 * 兼容 WebView2 / Chrome / Edge / Safari 14.1+。
 */

export interface PcmChunk {
  /** 16k 单声道 little-endian PCM16，一帧 100ms。 */
  pcm: Int16Array
  /** 本帧 RMS 电平（0..1）。 */
  level: number
}

export interface PcmStream {
  /** 每帧回调（100ms 一次）。 */
  onChunk: (chunk: PcmChunk) => void
  /** 停止采集并释放麦克风 + AudioContext（先发送不足 100ms 的尾帧）。 */
  stop: () => Promise<void>
}

const BASE_URL = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '')

/** 同源静态 AudioWorklet 模块路径（满足 CSP script-src 'self'）。 */
export const PCM_CAPTURE_WORKLET_URL = `${BASE_URL}/voice-pcm-worklet.js`

const _workletLoadedCtxs = new WeakSet<AudioContext>()

async function ensureWorklet(ctx: AudioContext): Promise<void> {
  if (_workletLoadedCtxs.has(ctx)) return
  await ctx.audioWorklet.addModule(PCM_CAPTURE_WORKLET_URL)
  _workletLoadedCtxs.add(ctx)
}

/** 打开麦克风并开始 PCM 采集。拒绝权限时抛 NotAllowedError（调用方提示用户）。 */
export async function startPcmCapture(
  onChunk: (chunk: PcmChunk) => void,
): Promise<PcmStream> {
  const media = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  })

  let ctx: AudioContext | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let node: AudioWorkletNode | undefined
  const cleanup = async () => {
    const errors: unknown[] = []
    for (const track of media.getTracks()) {
      try { track.stop() } catch (error) { errors.push(error) }
    }
    if (node) node.port.onmessage = null
    try { node?.disconnect() } catch (error) { errors.push(error) }
    try { source?.disconnect() } catch (error) { errors.push(error) }
    try {
      if (ctx && ctx.state !== 'closed') await ctx.close()
    } catch (error) { errors.push(error) }
    if (errors.length) throw errors[0]
  }

  try {
    ctx = new AudioContext()
    await ensureWorklet(ctx)
    await ctx.resume()
    source = ctx.createMediaStreamSource(media)
    const captureNode = new AudioWorkletNode(ctx, 'voice-pcm-capture')
    node = captureNode
    let acknowledgeStop: (() => void) | undefined
    captureNode.port.onmessage = (ev: MessageEvent<PcmChunk | { type: 'stopped' }>) => {
      if ('type' in ev.data) acknowledgeStop?.()
      else onChunk(ev.data)
    }
    source.connect(captureNode)

    let stopPromise: Promise<void> | undefined
    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise
      stopPromise = (async () => {
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('语音尾帧收取超时')), 1000)
            acknowledgeStop = () => {
              clearTimeout(timer)
              resolve()
            }
            try {
              captureNode.port.postMessage({ type: 'stop' })
            } catch (error) {
              clearTimeout(timer)
              reject(error)
            }
          })
        } finally {
          await cleanup()
        }
      })()
      return stopPromise
    }
    return { onChunk, stop }
  } catch (error) {
    await cleanup().catch((cleanupError) => console.warn('voice capture cleanup failed', cleanupError))
    throw error
  }
}
