/**
 * SpectrumSlider — 情绪反应光谱（Schema v2 7 维，范围 0.0 ~ 1.0）
 *
 * 与后端唯一事实源对齐：
 * - backend/agent_config.py::_REQUIRED_SPECTRUM_DIMS
 * - backend/emotion_updater.py::SPECTRUM_EMOTION_MAP
 * - agents/templates/SCHEMA.md
 */
import { RotateCcw } from 'lucide-react'

interface SpectrumDimension {
  key: string
  label: string
  left: string    // 0.0 端标签
  right: string   // 1.0 端标签
}

/** Schema v2 固定 7 维情绪反应光谱 */
export const SPECTRUM_DIMENSIONS: SpectrumDimension[] = [
  { key: 'warmth',         label: '温度', left: '疏离', right: '温热' },
  { key: 'intelligence',   label: '智慧', left: '直率', right: '深谋' },
  { key: 'loyalty',        label: '忠诚', left: '随性', right: '笃定' },
  { key: 'charm',          label: '魅力', left: '素朴', right: '摄魄' },
  { key: 'independence',   label: '独立', left: '依恋', right: '自立' },
  { key: 'vulnerability',  label: '脆弱', left: '坚硬', right: '柔软' },
  { key: 'expressiveness', label: '表达', left: '含蓄', right: '直白' },
]

export const DEFAULT_SPECTRUM: Record<string, number> = {
  warmth: 0.65,
  intelligence: 0.75,
  loyalty: 0.75,
  charm: 0.75,
  independence: 0.65,
  vulnerability: 0.50,
  expressiveness: 0.60,
}

interface TemperamentPreset {
  id: string
  label: string
  values: Record<string, number>
}

const TEMPERAMENT_PRESETS: TemperamentPreset[] = [
  {
    id: 'gentle',
    label: '温婉克制',
    values: { warmth: 0.78, intelligence: 0.85, loyalty: 0.80, charm: 0.90, independence: 0.75, vulnerability: 0.65, expressiveness: 0.50 },
  },
  {
    id: 'tsundere',
    label: '冷傲锋芒',
    values: { warmth: 0.45, intelligence: 0.90, loyalty: 0.85, charm: 0.85, independence: 0.92, vulnerability: 0.50, expressiveness: 0.35 },
  },
  {
    id: 'lively',
    label: '灵动直率',
    values: { warmth: 0.88, intelligence: 0.72, loyalty: 0.78, charm: 0.82, independence: 0.62, vulnerability: 0.70, expressiveness: 0.88 },
  },
  {
    id: 'steady',
    label: '沉稳守望',
    values: { warmth: 0.70, intelligence: 0.86, loyalty: 0.95, charm: 0.74, independence: 0.82, vulnerability: 0.38, expressiveness: 0.40 },
  },
]

/** 根据后端 SPECTRUM_EMOTION_MAP 实时翻译为一句可读的情绪引擎倾向说明 */
function summarizeEmotionTendency(values: Record<string, number>): string {
  const get = (k: string) => (k in values ? values[k] : 0.5)
  const boosts: string[] = []
  const toneParts: string[] = []

  if (get('warmth') >= 0.72) {
    boosts.push('开心/感动')
    toneParts.push('亲和温润')
  } else if (get('warmth') <= 0.4) {
    toneParts.push('外冷疏离')
  }

  if (get('independence') >= 0.78) {
    boosts.push('专注/傲娇')
    toneParts.push('主见较强')
  }

  if (get('loyalty') >= 0.8) {
    boosts.push('牵挂/感动')
  }

  if (get('vulnerability') >= 0.68) {
    boosts.push('思念/担忧')
    toneParts.push('内心敏感柔软')
  } else if (get('vulnerability') <= 0.35) {
    toneParts.push('情绪抗压极稳')
  }

  if (get('intelligence') >= 0.82 && !boosts.includes('专注/傲娇')) {
    boosts.push('专注')
  }

  const expr = get('expressiveness')
  const exprText = expr >= 0.75
    ? '情绪外露直白、起伏更明显'
    : expr <= 0.45
      ? '情绪表达偏含蓄克制、重留白'
      : '情绪表达收放适度'

  const toneStr = toneParts.length > 0 ? toneParts.slice(0, 2).join('、') : '均衡平和'
  const boostStr = boosts.length > 0 ? `，更容易触发${boosts.slice(0, 3).join('、')}` : ''
  return `当前倾向：${toneStr}${boostStr}；${exprText}。`
}

interface SpectrumSliderProps {
  values: Record<string, number>
  onChange?: (key: string, value: number) => void
  onBatchChange?: (next: Record<string, number>) => void
  onResetDefault?: () => void
  disabled?: boolean
}

export default function SpectrumSlider({
  values,
  onChange,
  onBatchChange,
  onResetDefault,
  disabled = false,
}: SpectrumSliderProps) {
  const summary = summarizeEmotionTendency(values)

  function applyPreset(presetValues: Record<string, number>) {
    if (disabled) return
    if (onBatchChange) {
      onBatchChange({ ...presetValues })
    } else if (onChange) {
      for (const [k, v] of Object.entries(presetValues)) {
        onChange(k, v)
      }
    }
  }

  return (
    <div className="spectrum-sliders">
      <div className="spectrum-header">
        <div className="spectrum-header-title-group">
          <span className="spectrum-title">情绪反应光谱</span>
          <span className="spectrum-hint">唯一数据源 · 驱动情绪引擎权重 [0.0 – 1.0]</span>
        </div>
        {!disabled && onResetDefault && (
          <button
            className="charm-reset-btn"
            onClick={onResetDefault}
            type="button"
            title="重置 7 维光谱为默认平衡值"
          >
            <RotateCcw size={12} /> 恢复平衡
          </button>
        )}
      </div>

      {!disabled && (
        <div className="spectrum-presets">
          <span className="spectrum-presets-label">气质预设</span>
          {TEMPERAMENT_PRESETS.map(p => (
            <button
              key={p.id}
              type="button"
              className="spectrum-preset-pill"
              onClick={() => applyPreset(p.values)}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}

      <div className="spectrum-list">
        {SPECTRUM_DIMENSIONS.map(dim => {
          const val = dim.key in values ? values[dim.key] : 0.5
          const displayVal = Math.round(val * 100) / 100

          return (
            <div key={dim.key} className="spectrum-item">
              <div className="spectrum-label-row">
                <span className="spectrum-dim-label">{dim.label}</span>
                <span className={`spectrum-value ${disabled ? 'readonly' : ''}`}>
                  {displayVal.toFixed(2)}
                </span>
              </div>
              <div className="spectrum-slider-row">
                <span className="spectrum-end-label">{dim.left}</span>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={val}
                  onChange={e => onChange?.(dim.key, parseFloat(e.target.value))}
                  disabled={disabled}
                  className="spectrum-range"
                />
                <span className="spectrum-end-label">{dim.right}</span>
              </div>
              <div className="spectrum-ticks">
                <span className="tick">0.0</span>
                <span className="tick">0.25</span>
                <span className="tick">0.5</span>
                <span className="tick">0.75</span>
                <span className="tick">1.0</span>
              </div>
            </div>
          )
        })}
      </div>

      <p className="spectrum-summary">{summary}</p>
    </div>
  )
}
