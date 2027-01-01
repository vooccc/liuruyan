import './ReleaseNotes.css'
import { useI18n } from '../i18n'

function inlineText(text: string) {
  return text.split(/(\*\*.*?\*\*|`[^`]+`)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index} className="upd-md-strong">{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={index} className="upd-md-code">{part.slice(1, -1)}</code>
    }
    return part
  })
}

export function ReleaseNotes({ notes }: { notes: string }) {
  const { t } = useI18n()
  if (!notes.trim()) return <p className="upd-notes-empty">{t('update.notesEmpty')}</p>
  return (
    <div className="upd-notes-content">
      {notes.trim().split('\n').map((line, index) => {
        const text = line.trim()
        if (!text) return <div key={index} className="upd-notes-spacer" />
        if (text.startsWith('#')) {
          return <h4 key={index} className="upd-notes-heading">{inlineText(text.replace(/^#+\s*/, ''))}</h4>
        }
        if (text.startsWith('- ') || text.startsWith('* ')) {
          return (
            <div key={index} className="upd-notes-bullet">
              <span className="upd-notes-dot" />
              <span>{inlineText(text.slice(2).trimStart())}</span>
            </div>
          )
        }
        return <p key={index} className="upd-notes-line">{inlineText(text)}</p>
      })}
    </div>
  )
}
