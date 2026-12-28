import { appendHandoff, nativeShare } from './handoff-context.ts'
import { MachineHandoffLauncher } from './machine-handoff-launcher.tsx'
import type { NativeConversationBridge } from './conversation-bridge.ts'
import { consumeCreativeConversation } from './creative-handoff.ts'
import { consumeSkillConversation } from './skill-conversation.ts'
import { Notice } from './surface-shell.tsx'
import { TaskSourceConfirmation } from './task-source-confirmation.tsx'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

// The bridge only reads the draft; submission state and admission belong to
// the upstream input actions. Derive the consumed field from the slot contract.
type ConversationInputState = Pick<ComposerDockProps['input'], 'draft'>

interface ConversationInputActions {
  setDraft(text: string): void
  submit(): void
}

type ComposerDockProps = PropsRuntime<'conversation.input.dock'>

let nativeConversationBridge: NativeConversationBridge | null = null
const nativeConversationBridges = new Set<NativeConversationBridge>()
const nativeConversationListeners = new Set<() => void>()

function publishNativeConversationBridge(next: NativeConversationBridge | null): void {
  nativeConversationBridge = next
  nativeConversationListeners.forEach(listener => listener())
}

export function useNativeConversationBridge(): NativeConversationBridge | null {
  return useSyncExternalStore(
    listener => { nativeConversationListeners.add(listener); return () => { nativeConversationListeners.delete(listener) } },
    () => nativeConversationBridge,
    () => null,
  )
}

function NativeConversationBridgeMount({ input, inputActions, sessionId }: { sessionId?: string | undefined; input: ConversationInputState | undefined; inputActions: ConversationInputActions | undefined }) {
  const [handoffError, setHandoffError] = useState('')
  const draft = useRef('')
  draft.current = input?.draft ?? ''
  useEffect(() => {
    if (inputActions === undefined) return
    const bridge: NativeConversationBridge = { sessionId, getDraft: () => draft.current, setDraft: text => inputActions.setDraft(text), submit: () => inputActions.submit() }
    consumeSkillConversation(bridge)
    void consumeCreativeConversation(bridge).catch(error => setHandoffError(error instanceof Error ? error.message : String(error)))
    nativeConversationBridges.add(bridge)
    publishNativeConversationBridge(bridge)
    return () => {
      nativeConversationBridges.delete(bridge)
      if (nativeConversationBridge === bridge) publishNativeConversationBridge([...nativeConversationBridges].at(-1) ?? null)
    }
  }, [inputActions, sessionId])
  return handoffError ? <Notice error>{handoffError}</Notice> : null
}

export function isActiveConversation(bridge: NativeConversationBridge): boolean {
  return nativeConversationBridge === bridge
}

export function OpenDesignDock(props: ComposerDockProps) {
  return <>
    <NativeConversationBridgeMount input={props.input} inputActions={props.inputActions} sessionId={props.sessionId} />
    {props.sessionId && props.inputActions && <MachineHandoffLauncher key={props.sessionId}
      share={() => nativeShare(props.sessionId!, !!props.session?.hasMore)}
      onContinue={text => props.inputActions!.setDraft(appendHandoff(props.input?.draft ?? '', text))} />}
    {props.sessionId && props.session?.running && <TaskSourceConfirmation channel="platform" sessionIds={[props.sessionId]} />}
  </>
}
