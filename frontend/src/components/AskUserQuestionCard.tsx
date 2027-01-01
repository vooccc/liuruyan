import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Clock,
  Loader2,
  Minus,
  PenLine,
} from 'lucide-react'
import { renderChatMarkdown } from './chatMarkdown'
import { t as translate, useI18n, type Locale } from '../i18n'

// 与后端 ask_user_question_tool.py 的返回形状对齐
export interface AskUserQuestionOption {
  label: string
  description: string
  preview?: string | null
}

export interface AskUserQuestionItem {
  question: string
  header: string
  options: AskUserQuestionOption[]
  multiSelect: boolean
}

export interface AskUserQuestionPayload {
  status: 'awaiting_user_choice' | 'answered_user_choice' | 'ask_user_cancelled' | 'ask_user_timeout'
  ask_id: string
  questions: AskUserQuestionItem[]
  note?: string
  reason?: string | null
  // 后端阻塞等待终态回写（tool_result_update / 刷新后持久化段）：非空表示
  // 用户已作答，卡片直接渲染"已回答"态（不再可提交）。
  resolvedAnswers?: AskUserAnswer[] | null
}

export type AskExecutionState = 'draft' | 'submitting' | 'submitted' | 'failed' | 'cancelled' | 'timeout'

export interface AskUserAnswer {
  question: string
  answer: string // 多选时逗号连接
}

interface AskUserQuestionCardProps {
  payload: AskUserQuestionPayload
  toolUseId?: string
  executionState?: AskExecutionState
  executionError?: string | null
  cancelReason?: string | null
  onSubmit?: (askId: string, toolUseId: string | undefined, answers: AskUserAnswer[]) => void
}

const OTHER_SENTINEL = '__other__'

function answerString(
  question: AskUserQuestionItem,
  selected: Set<string>,
  otherText: string,
  locale?: Locale,
): string {
  const labels: string[] = []
  for (const opt of question.options) {
    if (selected.has(opt.label)) labels.push(opt.label)
  }
  if (selected.has(OTHER_SENTINEL)) {
    const txt = otherText.trim()
    labels.push(txt ? txt : translate('chatx.ask.otherParen', undefined, locale))
  }
  return labels.join(', ')
}

/**
 * 从持久化 resolvedAnswers 恢复每题的选中集合与自定义文本。
 * 同时兼容预设选项（单选 / 多选）以及自由填写的「其他」自定义文本。
 */
function restoreFromResolvedAnswers(
  questions: AskUserQuestionItem[],
  resolvedAnswers?: AskUserAnswer[] | null,
): {
  selectedByQ: Record<number, Set<string>>
  otherTextByQ: Record<number, string>
} {
  const selectedByQ: Record<number, Set<string>> = {}
  const otherTextByQ: Record<number, string> = {}

  questions.forEach((q, i) => {
    const sel = new Set<string>()
    let customText = ''
    const rawAnswer = resolvedAnswers?.find(a => a.question === q.question)?.answer?.trim()

    if (rawAnswer) {
      if (!q.multiSelect) {
        const exact = q.options.find(opt => opt.label === rawAnswer)
        if (exact) {
          sel.add(exact.label)
        } else {
          sel.add(OTHER_SENTINEL)
          customText = rawAnswer === '(其他)' || rawAnswer === '(Other)' ? '' : rawAnswer
        }
      } else {
        // 多选按 ", " 连接：先移除匹配到的预设选项，余下视为自定义文本
        let remaining = rawAnswer
        const matchedLabels: string[] = []
        // 按长度降序匹配，避免短 label 误吃长 label 的前缀
        const sortedOpts = [...q.options].sort((a, b) => b.label.length - a.label.length)
        for (const opt of sortedOpts) {
          if (remaining.includes(opt.label)) {
            matchedLabels.push(opt.label)
            remaining = remaining.replace(opt.label, '')
          }
        }
        for (const opt of q.options) {
          if (matchedLabels.includes(opt.label)) sel.add(opt.label)
        }
        const leftover = remaining
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
          .join(', ')
        if (leftover) {
          sel.add(OTHER_SENTINEL)
          customText = leftover === '(其他)' || leftover === '(Other)' ? '' : leftover
        }
      }
    }

    selectedByQ[i] = sel
    otherTextByQ[i] = customText
  })

  return { selectedByQ, otherTextByQ }
}

export default function AskUserQuestionCard({
  payload,
  toolUseId,
  executionState = 'draft',
  executionError,
  cancelReason,
  onSubmit,
}: AskUserQuestionCardProps) {
  const { t, locale } = useI18n()
  const { ask_id, questions } = payload
  const isMultiQuestion = questions.length > 1
  const isSubmitted = executionState === 'submitted' || payload.status === 'answered_user_choice'
  const isCancelled = !isSubmitted && (executionState === 'cancelled' || payload.status === 'ask_user_cancelled')
  const isTimeout = !isSubmitted && !isCancelled && (executionState === 'timeout' || payload.status === 'ask_user_timeout')
  const isClosed = isSubmitted || isCancelled || isTimeout
  const isLocked = executionState === 'submitting' || isClosed
  const effectiveCancelReason = cancelReason ?? payload.reason ?? null

  const restored = useMemo(
    () => restoreFromResolvedAnswers(questions, payload.resolvedAnswers),
    [questions, payload.resolvedAnswers],
  )

  // 每个问题独立的选中集合 + Other 自由文本
  const [selectedByQ, setSelectedByQ] = useState<Record<number, Set<string>>>(
    () => restored.selectedByQ,
  )
  const [otherTextByQ, setOtherTextByQ] = useState<Record<number, string>>(
    () => restored.otherTextByQ,
  )
  // 多题步进当前题索引
  const [activeQIdx, setActiveQIdx] = useState(0)
  // 已回答态：是否展开查看原始选项
  const [showSubmittedDetails, setShowSubmittedDetails] = useState(false)
  // 每题当前聚焦/悬停的选项（用于渲染 preview 侧边栏）
  const [focusedByQ, setFocusedByQ] = useState<Record<number, string | null>>(() =>
    Object.fromEntries(questions.map((_, i) => [i, null])),
  )

  const otherInputRef = useRef<HTMLInputElement | null>(null)

  // 若 resolvedAnswers 在组件挂载后经 tool_result_update 到达，同步恢复选中态
  useEffect(() => {
    if (!payload.resolvedAnswers?.length) return
    setSelectedByQ(restored.selectedByQ)
    setOtherTextByQ(restored.otherTextByQ)
  }, [payload.resolvedAnswers, restored])

  const safeActiveIdx = Math.min(activeQIdx, Math.max(0, questions.length - 1))

  const isQuestionAnswered = (qIdx: number): boolean => {
    const sel = selectedByQ[qIdx]
    if (!sel || sel.size === 0) return false
    if (sel.has(OTHER_SENTINEL) && !(otherTextByQ[qIdx] ?? '').trim()) return false
    return true
  }

  const answeredCount = useMemo(
    () => questions.reduce((acc, _q, i) => acc + (isQuestionAnswered(i) ? 1 : 0), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [questions, selectedByQ, otherTextByQ],
  )
  const allAnswered = questions.length > 0 && answeredCount === questions.length

  const toggleOption = (qIdx: number, label: string) => {
    if (isLocked) return
    const q = questions[qIdx]
    if (!q) return
    setSelectedByQ(prev => {
      const curr = new Set(prev[qIdx] ?? [])
      if (q.multiSelect) {
        if (curr.has(label)) curr.delete(label)
        else curr.add(label)
      } else {
        if (curr.has(label)) curr.clear()
        else {
          curr.clear()
          curr.add(label)
        }
      }
      return { ...prev, [qIdx]: curr }
    })
    setFocusedByQ(prev => ({ ...prev, [qIdx]: label }))
  }

  const activateOther = (qIdx: number) => {
    if (isLocked) return
    const q = questions[qIdx]
    if (!q) return
    setSelectedByQ(prev => {
      const curr = new Set(prev[qIdx] ?? [])
      if (q.multiSelect) {
        curr.add(OTHER_SENTINEL)
      } else {
        curr.clear()
        curr.add(OTHER_SENTINEL)
      }
      return { ...prev, [qIdx]: curr }
    })
    setFocusedByQ(prev => ({ ...prev, [qIdx]: OTHER_SENTINEL }))
  }

  const handleOtherTextChange = (qIdx: number, text: string) => {
    if (isLocked) return
    const q = questions[qIdx]
    if (!q) return
    setOtherTextByQ(prev => ({ ...prev, [qIdx]: text }))
    setSelectedByQ(prev => {
      const curr = new Set(prev[qIdx] ?? [])
      if (text.trim()) {
        if (!q.multiSelect) curr.clear()
        curr.add(OTHER_SENTINEL)
      } else if (q.multiSelect) {
        curr.delete(OTHER_SENTINEL)
      }
      return { ...prev, [qIdx]: curr }
    })
  }

  const handleSubmit = () => {
    if (!onSubmit || !allAnswered || isLocked) return
    const answers: AskUserAnswer[] = questions.map((q, i) => ({
      question: q.question,
      answer: answerString(q, selectedByQ[i] ?? new Set(), otherTextByQ[i] ?? '', locale),
    }))
    onSubmit(ask_id, toolUseId, answers)
  }

  const jumpToFirstUnanswered = () => {
    const idx = questions.findIndex((_q, i) => !isQuestionAnswered(i))
    if (idx !== -1) setActiveQIdx(idx)
  }

  const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isLocked) return
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
    const q = questions[safeActiveIdx]
    if (!q) return
    if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1
      if (idx >= 0 && idx < q.options.length) {
        e.preventDefault()
        toggleOption(safeActiveIdx, q.options[idx].label)
      }
    }
  }

  // 已回答态：优先取 resolvedAnswers，退回本地状态，保证提交瞬间与刷新后都精准展示
  const submittedSummaries = useMemo(() => {
    return questions.map((q, i) => {
      const fromResolved = payload.resolvedAnswers?.find(a => a.question === q.question)?.answer
      const fromLocal = answerString(q, selectedByQ[i] ?? new Set(), otherTextByQ[i] ?? '', locale)
      return {
        header: q.header,
        question: q.question,
        answer: (fromResolved && fromResolved.trim()) || fromLocal || t('chatx.ask.submittedFallback'),
      }
    })
  }, [questions, payload.resolvedAnswers, selectedByQ, otherTextByQ, locale, t])

  const activeQuestion = questions[safeActiveIdx]
  const activeSel = selectedByQ[safeActiveIdx] ?? new Set<string>()
  const hasAnyPreview = Boolean(activeQuestion?.options.some(o => Boolean(o.preview)))
  const focusedLabel = focusedByQ[safeActiveIdx]

  // Preview 面板稳定布局：只要本题有任意选项带 preview，就保持稳定的双栏结构不跳动
  const previewOpt = useMemo(() => {
    if (!activeQuestion || !hasAnyPreview) return undefined
    if (focusedLabel && focusedLabel !== OTHER_SENTINEL) {
      const hovered = activeQuestion.options.find(o => o.label === focusedLabel && o.preview)
      if (hovered) return hovered
    }
    const firstSelectedWithPreview = activeQuestion.options.find(
      o => activeSel.has(o.label) && o.preview,
    )
    if (firstSelectedWithPreview) return firstSelectedWithPreview
    return activeQuestion.options.find(o => Boolean(o.preview))
  }, [activeQuestion, hasAnyPreview, focusedLabel, activeSel])

  // ── 已跳过 / 已中断 / 已超时终态：安静紧凑的归档卡，不再误导为可点击提问 ──
  if (isCancelled || isTimeout) {
    const closedLabel = isTimeout
      ? t('chatx.ask.timeout')
      : effectiveCancelReason === 'superseded'
      ? t('chatx.ask.superseded')
      : effectiveCancelReason === 'interrupted'
      ? t('chatx.ask.interrupted')
      : t('chatx.ask.skipped')
    return (
      <div className={`ask-user-card is-submitted is-closed ${isTimeout ? 'is-timeout' : 'is-cancelled'}`}>
        <div className="ask-user-summary-bar">
          <div className="ask-user-summary-meta">
            <span className="ask-user-done-dot is-muted" aria-hidden="true">
              {isTimeout ? <Clock size={11} strokeWidth={2.4} /> : <Minus size={11} strokeWidth={2.6} />}
            </span>
            <span className="ask-user-summary-title">
              {isMultiQuestion ? closedLabel : questions[0]?.header || closedLabel}
            </span>
            {!isMultiQuestion && (
              <>
                <span className="ask-user-eyebrow-sep" aria-hidden="true">·</span>
                <span className="ask-user-summary-state">{closedLabel}</span>
              </>
            )}
          </div>
          {questions.length > 0 && (
            <button
              type="button"
              className="ask-user-toggle-details-btn"
              onClick={() => setShowSubmittedDetails(prev => !prev)}
              aria-expanded={showSubmittedDetails}
            >
              <span>{showSubmittedDetails ? t('chatx.ask.hideOptions') : t('chatx.ask.viewOptions')}</span>
              {showSubmittedDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
        </div>

        <div className="ask-user-summary-rows">
          {questions.map((q, idx) => (
            <div key={idx} className="ask-user-summary-row">
              <div className="ask-user-summary-q">
                {isMultiQuestion && q.header && (
                  <span className="ask-user-summary-chip">{q.header}</span>
                )}
                <span>{q.question}</span>
              </div>
            </div>
          ))}
        </div>

        {showSubmittedDetails && (
          <div className="ask-user-submitted-details">
            {questions.map((q, qIdx) => (
              <div key={qIdx} className="ask-user-detail-block">
                {isMultiQuestion && (
                  <div className="ask-user-detail-heading">
                    <span className="ask-user-eyebrow">{q.header}</span>
                    <span className="ask-user-detail-qtext">{q.question}</span>
                  </div>
                )}
                <div className="ask-user-options is-readonly">
                  {q.options.map((opt, optIdx) => (
                    <div key={opt.label} className="ask-user-option is-locked">
                      <div className="ask-user-option-static">
                        <span
                          className={`ask-user-indicator ${q.multiSelect ? 'is-check' : 'is-radio'}`}
                          aria-hidden="true"
                        >
                          {q.multiSelect ? null : optIdx + 1}
                        </span>
                        <span className="ask-user-option-body">
                          <span className="ask-user-option-label">{opt.label}</span>
                          {opt.description && (
                            <span className="ask-user-option-desc">{opt.description}</span>
                          )}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  if (!activeQuestion) return null

  // ── 已回答终态：安静紧凑的摘要卡，可按需展开回看原选项 ──
  if (isSubmitted) {
    return (
      <div className="ask-user-card is-submitted">
        <div className="ask-user-summary-bar">
          <div className="ask-user-summary-meta">
            <span className="ask-user-done-dot" aria-hidden="true">
              <Check size={11} strokeWidth={2.8} />
            </span>
            <span className="ask-user-summary-title">
              {isMultiQuestion ? t('chatx.ask.answered') : submittedSummaries[0]?.header || t('chatx.ask.answered')}
            </span>
            {!isMultiQuestion && (
              <>
                <span className="ask-user-eyebrow-sep" aria-hidden="true">·</span>
                <span className="ask-user-summary-state">{t('chatx.ask.answered')}</span>
              </>
            )}
          </div>
          <button
            type="button"
            className="ask-user-toggle-details-btn"
            onClick={() => setShowSubmittedDetails(prev => !prev)}
            aria-expanded={showSubmittedDetails}
          >
            <span>{showSubmittedDetails ? t('chatx.ask.hideOptions') : t('chatx.ask.viewOptions')}</span>
            {showSubmittedDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
        </div>

        <div className="ask-user-summary-rows">
          {submittedSummaries.map((item, idx) => (
            <div key={idx} className="ask-user-summary-row">
              <div className="ask-user-summary-q">
                {isMultiQuestion && item.header && (
                  <span className="ask-user-summary-chip">{item.header}</span>
                )}
                <span>{item.question}</span>
              </div>
              <div className="ask-user-summary-a">{item.answer}</div>
            </div>
          ))}
        </div>

        {showSubmittedDetails && (
          <div className="ask-user-submitted-details">
            {questions.map((q, qIdx) => {
              const sel = selectedByQ[qIdx] ?? new Set<string>()
              const customVal = (otherTextByQ[qIdx] ?? '').trim()
              return (
                <div key={qIdx} className="ask-user-detail-block">
                  {isMultiQuestion && (
                    <div className="ask-user-detail-heading">
                      <span className="ask-user-eyebrow">{q.header}</span>
                      <span className="ask-user-detail-qtext">{q.question}</span>
                    </div>
                  )}
                  <div className="ask-user-options is-readonly">
                    {q.options.map((opt, optIdx) => {
                      const isSel = sel.has(opt.label)
                      return (
                        <div
                          key={opt.label}
                          className={`ask-user-option is-locked ${isSel ? 'is-selected' : ''}`}
                        >
                          <div className="ask-user-option-static">
                            <span
                              className={`ask-user-indicator ${
                                q.multiSelect ? 'is-check' : 'is-radio'
                              } ${isSel ? 'is-checked' : ''}`}
                              aria-hidden="true"
                            >
                              {isSel ? (
                                <Check size={11} strokeWidth={2.8} />
                              ) : q.multiSelect ? null : (
                                optIdx + 1
                              )}
                            </span>
                            <span className="ask-user-option-body">
                              <span className="ask-user-option-label">{opt.label}</span>
                              {opt.description && (
                                <span className="ask-user-option-desc">{opt.description}</span>
                              )}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                    {sel.has(OTHER_SENTINEL) && (
                      <div className="ask-user-option is-locked is-selected">
                        <div className="ask-user-option-static">
                          <span
                            className={`ask-user-indicator ${
                              q.multiSelect ? 'is-check' : 'is-radio'
                            } is-checked`}
                            aria-hidden="true"
                          >
                            <Check size={11} strokeWidth={2.8} />
                          </span>
                          <span className="ask-user-option-body">
                            <span className="ask-user-option-label">
                              {customVal || t('chatx.ask.other')}
                            </span>
                            <span className="ask-user-option-desc">{t('chatx.ask.customAnswer')}</span>
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  // ── 交互作答态：单层精工卡片 + 多题步进标签 ──
  const sel = activeSel
  const otherSelected = sel.has(OTHER_SENTINEL)
  const otherValue = otherTextByQ[safeActiveIdx] ?? ''
  const otherHasText = otherValue.trim().length > 0

  const unansweredCount = questions.length - answeredCount
  const isLastStep = safeActiveIdx >= questions.length - 1
  const currentAnswered = isQuestionAnswered(safeActiveIdx)

  return (
    <div
      className={`ask-user-card ${executionState === 'submitting' ? 'is-submitting' : ''} ${
        executionState === 'failed' ? 'is-failed' : ''
      }`}
      onKeyDown={handleCardKeyDown}
    >
      {/* 多题步进顶栏（仅 2–4 题时呈现） */}
      {isMultiQuestion && (
        <div className="ask-user-stepper" role="tablist" aria-label={t('chatx.ask.stepperAria')}>
          <div className="ask-user-step-tabs">
            {questions.map((q, idx) => {
              const done = isQuestionAnswered(idx)
              const active = idx === safeActiveIdx
              return (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`ask-user-step-tab ${active ? 'is-active' : ''} ${
                    done ? 'is-done' : ''
                  }`}
                  onClick={() => setActiveQIdx(idx)}
                  disabled={isLocked}
                >
                  <span className="ask-user-step-dot" aria-hidden="true">
                    {done ? <Check size={10} strokeWidth={3} /> : idx + 1}
                  </span>
                  <span className="ask-user-step-label">{q.header}</span>
                </button>
              )
            })}
          </div>
          <span className="ask-user-step-counter">
            {safeActiveIdx + 1} / {questions.length}
          </span>
        </div>
      )}

      {/* 问题主体区 */}
      <div className="ask-user-body">
        <div className="ask-user-header">
          {(!isMultiQuestion ||
            activeQuestion.multiSelect ||
            executionState === 'submitting' ||
            executionState === 'failed') && (
            <div className="ask-user-eyebrow-row">
              <div className="ask-user-eyebrow-left">
                {!isMultiQuestion && (
                  <span className="ask-user-eyebrow">{activeQuestion.header}</span>
                )}
                {!isMultiQuestion && activeQuestion.multiSelect && (
                  <span className="ask-user-eyebrow-sep" aria-hidden="true">·</span>
                )}
                {activeQuestion.multiSelect && (
                  <span className="ask-user-eyebrow-meta">{t('chatx.ask.multiSelect')}</span>
                )}
              </div>
              {executionState === 'submitting' && (
                <span className="ask-user-inline-status is-submitting">
                  <Loader2 size={12} className="spin" />
                  <span>{t('chatx.ask.submitting')}</span>
                </span>
              )}
              {executionState === 'failed' && (
                <span className="ask-user-inline-status is-failed">
                  <AlertCircle size={12} />
                  <span>{t('chatx.ask.submitFailed')}</span>
                </span>
              )}
            </div>
          )}
          <div className="ask-user-question-text">{activeQuestion.question}</div>
        </div>

        <div
          className={
            hasAnyPreview && previewOpt?.preview
              ? 'ask-user-options-grid has-preview'
              : 'ask-user-options-grid'
          }
        >
          <div
            className="ask-user-options"
            role={activeQuestion.multiSelect ? 'group' : 'radiogroup'}
            aria-label={activeQuestion.question}
          >
            {activeQuestion.options.map((opt, optIdx) => {
              const isSel = sel.has(opt.label)
              return (
                <button
                  key={opt.label}
                  type="button"
                  role={activeQuestion.multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={isSel}
                  className={`ask-user-option-btn ${isSel ? 'is-selected' : ''} ${
                    isLocked ? 'is-locked' : ''
                  }`}
                  onClick={() => toggleOption(safeActiveIdx, opt.label)}
                  onMouseEnter={() =>
                    setFocusedByQ(prev => ({ ...prev, [safeActiveIdx]: opt.label }))
                  }
                  disabled={isLocked}
                >
                  <span
                    className={`ask-user-indicator ${
                      activeQuestion.multiSelect ? 'is-check' : 'is-radio'
                    } ${isSel ? 'is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {isSel ? (
                      <Check size={12} strokeWidth={2.75} />
                    ) : activeQuestion.multiSelect ? null : (
                      optIdx + 1
                    )}
                  </span>
                  <span className="ask-user-option-body">
                    <span className="ask-user-option-label">{opt.label}</span>
                    {opt.description && (
                      <span className="ask-user-option-desc">{opt.description}</span>
                    )}
                  </span>
                </button>
              )
            })}

            {/* 内联「其他」自定义输入行 —— 点击或直接键入即选中 */}
            <div className="ask-user-other-divider" aria-hidden="true" />
            <div
              className={`ask-user-other-row ${otherSelected ? 'is-selected' : ''} ${
                isLocked ? 'is-locked' : ''
              }`}
              onClick={() => {
                if (isLocked) return
                activateOther(safeActiveIdx)
                otherInputRef.current?.focus()
              }}
              onMouseEnter={() =>
                setFocusedByQ(prev => ({ ...prev, [safeActiveIdx]: OTHER_SENTINEL }))
              }
            >
              <button
                type="button"
                className="ask-user-other-toggle"
                role={activeQuestion.multiSelect ? 'checkbox' : 'radio'}
                aria-checked={otherSelected}
                aria-label={t('chatx.ask.otherAria')}
                tabIndex={-1}
                disabled={isLocked}
                onClick={e => {
                  e.stopPropagation()
                  if (isLocked) return
                  if (activeQuestion.multiSelect) {
                    toggleOption(safeActiveIdx, OTHER_SENTINEL)
                    if (!otherSelected) otherInputRef.current?.focus()
                  } else {
                    activateOther(safeActiveIdx)
                    otherInputRef.current?.focus()
                  }
                }}
              >
                <span
                  className={`ask-user-indicator ${
                    activeQuestion.multiSelect ? 'is-check' : 'is-radio'
                  } ${otherSelected ? 'is-checked' : ''}`}
                  aria-hidden="true"
                >
                  {otherSelected ? (
                    otherHasText ? (
                      <Check size={12} strokeWidth={2.75} />
                    ) : (
                      <PenLine size={11} strokeWidth={2.3} />
                    )
                  ) : activeQuestion.multiSelect ? null : (
                    <PenLine size={11} strokeWidth={2.1} />
                  )}
                </span>
              </button>
              <input
                ref={otherInputRef}
                type="text"
                className="ask-user-other-input"
                value={otherValue}
                onFocus={() => activateOther(safeActiveIdx)}
                onChange={e => handleOtherTextChange(safeActiveIdx, e.target.value)}
                onClick={e => e.stopPropagation()}
                onKeyDown={e => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  if (isMultiQuestion && !isLastStep && !allAnswered) {
                    setActiveQIdx(safeActiveIdx + 1)
                  } else if (allAnswered) {
                    handleSubmit()
                  }
                }}
                placeholder={t('chatx.ask.otherPlaceholder')}
                aria-label={t('chatx.ask.otherInputAria')}
                disabled={isLocked}
              />
            </div>
          </div>

          {hasAnyPreview && previewOpt?.preview && (
            <div className="ask-user-preview-pane">
              <div className="ask-user-preview-head">{previewOpt.label}</div>
              <div
                className="ask-user-preview"
                dangerouslySetInnerHTML={{
                  __html: renderChatMarkdown(previewOpt.preview),
                }}
              />
            </div>
          )}
        </div>
      </div>

      {executionError && (
        <div className="ask-user-error" role="alert">
          <AlertCircle size={13} />
          <span>{executionError}</span>
        </div>
      )}

      {/* 底部克制操作栏 */}
      <div className="ask-user-footer">
        <div className="ask-user-footer-left">
          {isMultiQuestion && safeActiveIdx > 0 && (
            <button
              type="button"
              className="ask-user-nav-btn"
              onClick={() => setActiveQIdx(safeActiveIdx - 1)}
              disabled={isLocked}
            >
              <ChevronLeft size={14} />
              <span>{t('chatx.ask.prevQuestion')}</span>
            </button>
          )}
          {!isMultiQuestion && activeQuestion.multiSelect && sel.size > 0 && (
            <span className="ask-user-footer-hint">{t('chatx.ask.selectedCount', { count: sel.size })}</span>
          )}
          {isMultiQuestion && isLastStep && unansweredCount > 0 && (
            <button
              type="button"
              className="ask-user-footer-hint is-clickable"
              onClick={jumpToFirstUnanswered}
              disabled={isLocked}
            >
              {t('chatx.ask.unansweredCount', { count: unansweredCount })}
            </button>
          )}
        </div>

        <div className="ask-user-footer-right">
          {isMultiQuestion && !isLastStep && !allAnswered && (
            <button
              type="button"
              className={`ask-user-next-btn ${currentAnswered ? 'is-ready' : ''}`}
              onClick={() => setActiveQIdx(safeActiveIdx + 1)}
              disabled={isLocked}
            >
              <span>{t('chatx.ask.nextQuestion')}</span>
              <ArrowRight size={13} />
            </button>
          )}

          {(!isMultiQuestion || isLastStep || allAnswered) && (
            <button
              type="button"
              className="ask-user-submit-btn"
              onClick={handleSubmit}
              disabled={!allAnswered || isLocked}
            >
              {executionState === 'submitting' && (
                <Loader2 size={13} className="spin" />
              )}
              <span>
                {executionState === 'submitting'
                  ? t('chatx.ask.submittingEllipsis')
                  : executionState === 'failed'
                  ? t('chatx.ask.resubmit')
                  : t('chatx.ask.submitAnswer')}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
