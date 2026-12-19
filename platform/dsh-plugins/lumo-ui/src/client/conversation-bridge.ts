
export interface NativeConversationBridge {
  sessionId?: string | undefined
  getDraft(): string
  setDraft(text: string): void
  submit(): void
}
