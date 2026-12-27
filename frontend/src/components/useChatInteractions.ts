import { useCallback, type Dispatch, type KeyboardEvent, type MutableRefObject, type SetStateAction } from 'react'

interface UseChatInteractionsParams {
  input: string
  inputRef: MutableRefObject<HTMLTextAreaElement | null>
  handleSubmit: () => void | Promise<void>
  setInput: Dispatch<SetStateAction<string>>
  setShowCommands: Dispatch<SetStateAction<boolean>>
  setShowModelPicker: Dispatch<SetStateAction<boolean>>
}

export function useChatInteractions({
  input,
  inputRef,
  handleSubmit,
  setInput,
  setShowCommands,
  setShowModelPicker,
}: UseChatInteractionsParams) {
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      handleSubmit()
    }
    if (event.key === '/' && !input) {
      setShowCommands(true)
    }
    if (event.key === 'Escape') {
      setShowCommands(false)
    }
  }, [handleSubmit, input, setShowCommands])

  const selectCommand = useCallback((command: { command: string }) => {
    setShowCommands(false)
    setInput(command.command + ' ')
    inputRef.current?.focus()
  }, [inputRef, setInput, setShowCommands])

  const handleInputChange = useCallback((value: string) => {
    setInput(value)
    setShowCommands(value.startsWith('/') && !/\s/.test(value))
  }, [setInput, setShowCommands])

  const handleToggleModelPicker = useCallback(() => {
    setShowModelPicker((prev) => !prev)
  }, [setShowModelPicker])

  return {
    handleKeyDown,
    selectCommand,
    handleInputChange,
    handleToggleModelPicker,
  }
}
