/**
 * 麦克风 PCM 采集 AudioWorkletProcessor（同源静态资产）。
 *
 * 独立放在 public/ 下通过 '/voice-pcm-worklet.js' 加载，避免使用 Blob URL
 * 被 Tauri 生产包 CSP `script-src 'self'` 拦截。
 *
 * 将设备原生采样率线性插值重采样到 16kHz 单声道 PCM16，
 * 每 100ms（1600 样本 / 3200 字节）回传一帧及本帧 RMS 电平（0..1）。
 */

const TARGET_RATE = 16000
const CHUNK_SAMPLES = TARGET_RATE / 10 // 100ms

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this._ratio = sampleRate / TARGET_RATE
    this._phase = 0 // 重采样游标（相对本帧 buf[0]，取值 [0, ratio)）
    this._prevTail = 0 // 上一帧最后一个样本（跨帧插值用）
    this._out = [] // 待打包的 16k 输出样本
    this._stopped = false
    this.port.onmessage = ({ data }) => {
      if (!data || data.type !== 'stop') return
      this._stopped = true
      this._flush(true)
      this.port.postMessage({ type: 'stopped' })
    }
  }

  process(inputs) {
    if (this._stopped) return false
    const input = inputs[0]
    if (!input || input.length === 0 || !input[0]) return true
    const ch = input[0]
    if (ch.length === 0) return true

    // buf = [上帧尾样本, ...本帧样本]，线性插值可跨帧边界
    const buf = new Float32Array(ch.length + 1)
    buf[0] = this._prevTail
    for (let i = 0; i < ch.length; i++) buf[i + 1] = ch[i]
    this._prevTail = ch[ch.length - 1]

    const last = buf.length - 1
    let t = this._phase
    while (t < last) {
      const i = Math.floor(t)
      const frac = t - i
      const s = buf[i] + (buf[i + 1] - buf[i]) * frac
      this._emit(s)
      t += this._ratio
    }
    // 游标折到下帧坐标：下帧 buf'[0] == 本帧 buf[last]
    this._phase = t - last

    this._flush()
    return true
  }

  _emit(s) {
    this._out.push(s)
  }

  _flush(final = false) {
    const count = final ? this._out.length : CHUNK_SAMPLES
    if (!count || this._out.length < count) return
    let sumSq = 0
    const pcm = new Int16Array(count)
    for (let i = 0; i < count; i++) {
      let s = this._out[i]
      if (s > 1) s = 1
      else if (s < -1) s = -1
      sumSq += s * s
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
    }
    this._out = this._out.slice(count)
    const rms = Math.sqrt(sumSq / count)
    this.port.postMessage({ pcm: pcm, level: rms }, [pcm.buffer])
  }
}

registerProcessor('voice-pcm-capture', PcmCaptureProcessor)
