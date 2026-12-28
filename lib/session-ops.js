/**
 * DSH 0.4.x Host session operations for dsh-chat-enhance.
 *
 * Coordinates `sessionQuery`, `sessionData`, `sessionController`, `sessions`,
 * `agents`, `workspaceRegistry`, `attachments`, `fileUploads`, and `llm`
 * without importing any internal `@deepseek-ai/*` npm packages.
 *
 * @module dsh-chat-enhance/session-ops
 */

import { randomUUID } from 'node:crypto'
import {
  analyzeTimeline,
  buildStandaloneUserSeedEvents,
  buildSyntheticAssistantTurnSeedEvents,
  cloneJson,
  computeBranchPointKey,
  cutIndexBeforeUser,
  DEFAULT_CONTINUE_PROMPT,
  extractBranchSlots,
  extractEditableText,
  inferLastModelFromEvents,
  remapSeedEvents,
  replaceAssistantText,
  replaceUserTextPreserveAttachments,
  resolveContinuationPlan,
  stripEmptyPlaceholderTurnsIfOnlyTurns,
} from './content.js'
import { fail, ok } from './channel.js'

const FALLBACK_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash' }

function makeError(code, message, details = {}) {
  const err = new Error(message)
  err.code = code
  err.details = details
  return err
}

/**
 * Create the set of Host RPC handlers backed by DSH services and {@link VersionTreeStore}.
 */
export function createSessionOps({ ctx, versions, log }) {
  /**
   * Read the header and full stored/live event log for `sessionId`.
   */
  async function readSession(sessionId) {
    const liveSession = ctx.sessions?.get?.(sessionId)
    if (liveSession) {
      const events = typeof liveSession.snapshotEvents === 'function' ? [...liveSession.snapshotEvents(0)] : []
      return {
        header: liveSession.header,
        events,
        live: true,
        agent: ctx.agents?.get?.(sessionId) ?? null,
      }
    }

    if (typeof ctx.sessionQuery?.observeSession !== 'function') {
      throw makeError('host-unavailable', 'sessionQuery service is unavailable')
    }

    const observed = await ctx.sessionQuery.observeSession(sessionId)
    try {
      const count =
        typeof observed.persistedEventCount === 'number'
          ? observed.persistedEventCount
          : typeof observed.cursor === 'number'
            ? observed.cursor + 1
            : undefined
      let events
      if (typeof observed.data?.readEvents === 'function' && typeof count === 'number') {
        events = [...(await observed.data.readEvents(0, count))]
      } else if (Array.isArray(observed.events)) {
        events = [...observed.events]
      } else {
        events = []
      }
      return {
        header: observed.header,
        events,
        live: false,
        agent: ctx.agents?.get?.(sessionId) ?? null,
      }
    } finally {
      try {
        observed[Symbol.dispose]?.()
      } catch {
        /* ignore observation dispose error */
      }
    }
  }

  /**
   * Resolve the workspace that owns `header` (walking ancestors for side children).
   */
  async function resolveWorkspace(header) {
    const workspaces = ctx.workspaceRegistry?.list?.() ?? []
    const direct = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(header.id))
    if (direct) return direct

    const rootId = versions.getRootSessionId(header.id)
    if (rootId !== header.id) {
      const byRoot = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(rootId))
      if (byRoot) return byRoot
    }

    if (header.parentSession) {
      const byParent = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(header.parentSession))
      if (byParent) return byParent
    }

    if (typeof ctx.sessionQuery?.traceSession === 'function') {
      try {
        const lineage = await ctx.sessionQuery.traceSession(header.id)
        for (const ancestor of lineage?.ancestors ?? []) {
          const found = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(ancestor?.header?.id))
          if (found) return found
        }
      } catch {
        /* fallback below */
      }
    }
    return undefined
  }

  /**
   * Resolve `{ provider, model, reasoningEffort? }` to use for synthetic messages and child sessions.
   */
  function resolveModelSelection(agent, events) {
    try {
      const current = agent?.model?.current?.()
      if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
        return current
      }
    } catch {
      /* fallback */
    }
    return inferLastModelFromEvents(events) ?? FALLBACK_MODEL
  }

  /**
   * Resolve or resume the live Agent for `sessionId` via the official SessionController API.
   */
  async function resolveLiveAgent(sessionId) {
    const result = await ctx.sessionController.resolveAgent(sessionId)
    if (result && 'error' in result && result.error) {
      throw makeError(result.error.code ?? 'agent-unavailable', result.error.message ?? String(result.error))
    }
    if (!result?.agent) {
      throw makeError('agent-unavailable', `Unable to resolve agent for session "${sessionId}"`)
    }
    return result.agent
  }

  /**
   * Persist a brand-new seeded session (`isSeeded: false` so no inherited-history
   * divider is drawn), attach it to the source workspace, resume it via
   * `sessionController.resolveAgent` so its official preset & model are mounted
   * and `api-session/added` is published, and mirror model selection if needed.
   */
  async function createAndActivateSeededSession({
    sourceHeader,
    rootSessionId,
    workspace,
    events,
    isSide,
    modelSelection,
  }) {
    const childId = `session-${randomUUID()}`
    const meta = {
      ...(sourceHeader.cwd !== undefined ? { cwd: sourceHeader.cwd } : {}),
      ...(sourceHeader.agentPreset !== undefined ? { agentPreset: sourceHeader.agentPreset } : {}),
      isSeeded: false,
      ...(isSide ? { origin: 'side', parentSession: rootSessionId } : {}),
    }

    const data = await ctx.sessionData.create(childId, meta, { seed: events })
    try {
      await data.flush()
    } finally {
      await data.close()
    }

    if (workspace && typeof workspace.attachSession === 'function') {
      await workspace.attachSession(childId)
    }

    const childAgent = await resolveLiveAgent(childId)

    // Preserve model selection from source session when different from default.
    if (modelSelection && typeof childAgent?.model?.select === 'function') {
      try {
        const cur = childAgent.model.current?.()
        if (
          !cur ||
          cur.provider !== modelSelection.provider ||
          cur.model !== modelSelection.model ||
          cur.reasoningEffort !== modelSelection.reasoningEffort
        ) {
          await childAgent.model.select(modelSelection)
        }
      } catch (err) {
        log?.warn?.(`dsh-chat-enhance: failed to mirror model selection on ${childId}: ${err?.message ?? err}`)
      }
    }

    return { sessionId: childId, agent: childAgent }
  }

  /**
   * Reconcile version tree against currently known workspace sessions.
   */
  function reconcileNow() {
    try {
      const workspaces = ctx.workspaceRegistry?.list?.() ?? []
      const existing = new Set()
      for (const ws of workspaces) {
        for (const id of ws.sessionIds ?? []) existing.add(id)
      }
      if (existing.size === 0) return false
      return versions.reconcile(existing)
    } catch {
      return false
    }
  }

  /**
   * Verify attachments in a user message before resending.
   * Returns `{ ok: true, content }` or `{ ok: false, missing }`.
   */
  async function validateAttachmentsForResend(content, agent) {
    const attachmentsSvc = ctx.get?.('attachments')
    const llmSvc = ctx.get?.('llm')
    const missing = []
    let hasImage = false

    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'image') {
        hasImage = true
        if (block.attachment && typeof attachmentsSvc?.readImage === 'function') {
          try {
            await attachmentsSvc.readImage(block.attachment)
          } catch {
            missing.push({
              type: 'image',
              name: block.attachment?.name ?? block.attachment?.id ?? 'image',
            })
          }
        }
      } else if (block.type === 'file') {
        if (block.attachment && typeof attachmentsSvc?.readFile === 'function') {
          try {
            await attachmentsSvc.readFile(block.attachment)
          } catch {
            missing.push({
              type: 'file',
              name: block.attachment?.name ?? block.attachment?.id ?? 'file',
            })
          }
        }
      }
    }

    if (hasImage && typeof llmSvc?.resolveModelInfo === 'function') {
      try {
        const cur = agent?.model?.current?.()
        if (cur?.provider && cur?.model) {
          const info = await llmSvc.resolveModelInfo(cur.provider, cur.model)
          if (Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
            throw makeError(
              'model-no-images',
              `当前模型 "${cur.model}" 不支持图片输入，请切换支持图片的模型后再重发。`,
              { model: cur.model },
            )
          }
        }
      } catch (err) {
        if (err?.code === 'model-no-images') throw err
      }
    }

    return { ok: missing.length === 0, missing }
  }

  function assertNotRunning(agent) {
    if (agent && agent.status === 'running') {
      throw makeError('session-busy', '当前会话正在生成中，请等待完成或停止后再操作。')
    }
  }

  /**
   * Determine if `userEntry` is the tail user message with no assistant reply after it.
   */
  function isTailStandaloneUser(events, userEntry) {
    if (userEntry.turnNumber !== null) return false
    for (let i = userEntry.index + 1; i < events.length; i++) {
      const ev = events[i]
      if (ev?.surfaceOp !== undefined) return false
    }
    return true
  }

  return {
    reconcileNow,

    async ping() {
      return ok({
        plugin: 'dsh-chat-enhance',
        version: '0.2.0',
        pid: process.pid,
        services: {
          sessionController: Boolean(ctx.sessionController),
          sessionQuery: Boolean(ctx.sessionQuery),
          sessionData: Boolean(ctx.sessionData),
          sessions: Boolean(ctx.sessions),
          agents: Boolean(ctx.agents),
          workspaceRegistry: Boolean(ctx.workspaceRegistry),
          attachments: Boolean(ctx.get?.('attachments')),
          fileUploads: Boolean(ctx.get?.('fileUploads')),
        },
      })
    },

    async getSessionState(payload) {
      const sessionId = payload?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return fail('bad-request', 'sessionId is required')
      }
      versions.markActive(sessionId)
      const { header, events, agent } = await readSession(sessionId)
      const { slots, editableTextByMessageId } = extractBranchSlots(events)
      const tree = versions.resolveSwitchers(sessionId, slots)
      const timeline = analyzeTimeline(events)
      const latestTurn = timeline.turns.length > 0 ? timeline.turns[timeline.turns.length - 1] : null
      const latestTurnContinuation =
        latestTurn !== null ? resolveContinuationPlan(events, latestTurn.turnNumber, 'auto') : { eligible: false }

      const triggerableTurns = {}
      for (const turn of timeline.turns) {
        triggerableTurns[String(turn.turnNumber)] = {
          hasTriggerUser: turn.triggerUserEvent !== null,
          triggerUserMessageId: turn.triggerUserEvent ? String(turn.triggerUserEvent.data.id) : null,
          endReasonKind: turn.endReason?.kind ?? null,
          hasVisibleAssistant: turn.hasVisibleAssistant,
          isSystemPlaceholder: turn.isSystemPlaceholder === true,
          assistantMessageId: turn.lastAssistantEvent?.data?.message?.id
            ? String(turn.lastAssistantEvent.data.message.id)
            : null,
        }
      }

      return ok({
        sessionId,
        origin: header?.origin ?? null,
        parentSession: header?.parentSession ?? null,
        running: agent?.status === 'running',
        ...tree,
        editableTextByMessageId,
        triggerableTurns,
        latestTurnNumber: latestTurn?.turnNumber ?? null,
        latestTurnContinuation,
      })
    },

    async editUserMessage(payload) {
      const { sessionId, messageId, text } = payload ?? {}
      if (typeof sessionId !== 'string' || typeof messageId !== 'string' || typeof text !== 'string') {
        return fail('bad-request', 'sessionId, messageId and text are required')
      }

      const { header, events, agent } = await readSession(sessionId)
      assertNotRunning(agent)

      const timeline = analyzeTimeline(events)
      const userEntry = timeline.userMessages.find((u) => u.messageId === messageId)
      if (!userEntry) {
        return fail('message-not-found', `User message "${messageId}" not found in session "${sessionId}"`)
      }

      const nextContent = replaceUserTextPreserveAttachments(userEntry.event.data.content, text)
      const hasContent = nextContent.some((b) => b.type !== 'text' || (typeof b.text === 'string' && b.text.trim() !== ''))
      if (!hasContent) {
        return fail('empty-content', '消息内容不能为空')
      }

      const cutIdx = cutIndexBeforeUser(events, userEntry)
      const rawPrefix = events.slice(0, cutIdx)
      const branchPointKey = computeBranchPointKey(events, cutIdx)
      const workspace = await resolveWorkspace(header)
      const modelSelection = resolveModelSelection(agent, events)
      const rootSessionId = versions.getRootSessionId(sessionId)

      const { events: seedEvents, messageId: newMessageId } = buildStandaloneUserSeedEvents(rawPrefix, {
        content: nextContent,
      })

      const created = await createAndActivateSeededSession({
        sourceHeader: header,
        rootSessionId,
        workspace,
        events: seedEvents,
        isSide: true,
        modelSelection,
      })

      versions.registerVariant({
        sourceSessionId: sessionId,
        newSessionId: created.sessionId,
        branchPointKey,
        pendingUserMessageId: newMessageId,
      })

      return ok({
        sessionId: created.sessionId,
        messageId: newMessageId,
        rootSessionId,
      })
    },

    async editAssistantMessage(payload) {
      const { sessionId, messageId, text } = payload ?? {}
      if (typeof sessionId !== 'string' || typeof messageId !== 'string' || typeof text !== 'string') {
        return fail('bad-request', 'sessionId, messageId and text are required')
      }
      if (text.trim() === '') {
        return fail('empty-content', 'AI 回复内容不能为空')
      }

      const { header, events, agent } = await readSession(sessionId)
      assertNotRunning(agent)

      const timeline = analyzeTimeline(events)
      const assistantEntry = timeline.assistantMessages.find((a) => a.messageId === messageId)
      if (!assistantEntry) {
        return fail('message-not-found', `Assistant message "${messageId}" not found in session "${sessionId}"`)
      }

      const turn = assistantEntry.turnNumber !== null ? timeline.turnByNumber.get(assistantEntry.turnNumber) : null
      if (!turn) {
        return fail('turn-not-found', `Enclosing turn for assistant message "${messageId}" not found`)
      }

      const cutIdx = turn.startIdx >= 0 ? turn.startIdx : assistantEntry.index
      const rawPrefix = events.slice(0, cutIdx)
      const branchPointKey = computeBranchPointKey(events, cutIdx)
      const workspace = await resolveWorkspace(header)
      const modelSelection = resolveModelSelection(agent, events)
      const rootSessionId = versions.getRootSessionId(sessionId)

      const origSource = assistantEntry.event.data?.message?.source
      const provider = origSource?.kind === 'model' && origSource.provider ? origSource.provider : modelSelection.provider
      const model = origSource?.kind === 'model' && origSource.model ? origSource.model : modelSelection.model
      const nextAssistantContent = replaceAssistantText(assistantEntry.event.data.message.content, text)

      // Check whether this turn had earlier tool steps before this assistant message.
      const turnSliceBeforeAssistant = events.slice(cutIdx, assistantEntry.index)
      const hasMultiStepTools = turnSliceBeforeAssistant.some((ev) => ev?.type === 'tool/call' || ev?.type === 'tool/result')

      // Preserve the actual waking message (human OR continuation trigger like chat-enhance-continue / retry)
      // so editing a continued truncated reply never fabricates a blank user bubble!
      const wakingEvent = turn.triggerUserEvent ?? turn.wakingUserEvent
      const wakingContent = wakingEvent?.data?.content ?? []
      const wakingSource = wakingEvent?.data?.source ?? null

      const built = hasMultiStepTools
        ? buildSyntheticAssistantTurnSeedEvents(rawPrefix, {
            userContent: wakingContent,
            userSource: wakingSource,
            userMessageId: wakingEvent ? String(wakingEvent.data.id) : randomUUID(),
            assistantContent: nextAssistantContent,
            provider,
            model,
            preservedTurnPrefixEvents: turnSliceBeforeAssistant,
          })
        : buildSyntheticAssistantTurnSeedEvents(rawPrefix, {
            userContent: wakingContent,
            userSource: wakingSource,
            assistantContent: nextAssistantContent,
            provider,
            model,
          })

      const created = await createAndActivateSeededSession({
        sourceHeader: header,
        rootSessionId,
        workspace,
        events: built.events,
        isSide: true,
        modelSelection,
      })

      versions.registerVariant({
        sourceSessionId: sessionId,
        newSessionId: created.sessionId,
        branchPointKey,
      })

      return ok({
        sessionId: created.sessionId,
        messageId: built.assistantMessageId,
        rootSessionId,
      })
    },

    async resendMessage(payload) {
      const { sessionId, messageId, turnNumber, role = 'user', forceTextOnly = false } = payload ?? {}
      if (typeof sessionId !== 'string' || sessionId === '') {
        return fail('bad-request', 'sessionId is required')
      }

      const { header, events, agent } = await readSession(sessionId)
      assertNotRunning(agent)

      const timeline = analyzeTimeline(events)
      let userEntry = null

      if (role === 'user' && typeof messageId === 'string') {
        userEntry = timeline.userMessages.find((u) => u.messageId === messageId) ?? null
      } else {
        let turn = null
        if (typeof messageId === 'string' && messageId !== '') {
          const assistantEntry = timeline.assistantMessages.find((a) => a.messageId === messageId)
          if (assistantEntry && assistantEntry.turnNumber !== null) {
            turn = timeline.turnByNumber.get(assistantEntry.turnNumber) ?? null
          }
        }
        if (!turn && typeof turnNumber === 'number') {
          turn = timeline.turnByNumber.get(turnNumber) ?? null
        }
        if (!turn || turn.triggerUserIdx === -1) {
          return fail('no-trigger-user', '该回合没有对应的用户提问，无法重新发送')
        }
        userEntry = timeline.userMessages.find((u) => u.index === turn.triggerUserIdx) ?? null
      }

      if (!userEntry) {
        return fail('message-not-found', '未找到可重新发送的用户消息')
      }

      const originalContent = cloneJson(userEntry.event.data.content)
      let sendContent = originalContent

      const attCheck = await validateAttachmentsForResend(originalContent, agent)
      if (!attCheck.ok) {
        if (!forceTextOnly) {
          return ok({
            needsConfirmation: true,
            reason: 'missing-attachments',
            missingAttachments: attCheck.missing,
          })
        }
        const textOnly = extractEditableText(originalContent)
        if (textOnly.trim() === '') {
          return fail('empty-content', '原消息没有可重发的文本内容')
        }
        sendContent = [{ type: 'text', text: textOnly }]
      }

      const cutIdx = cutIndexBeforeUser(events, userEntry)
      const rawPrefix = stripEmptyPlaceholderTurnsIfOnlyTurns(events.slice(0, cutIdx))
      const seedPrefix = remapSeedEvents(rawPrefix)
      const branchPointKey = computeBranchPointKey(events, cutIdx)
      const workspace = await resolveWorkspace(header)
      const modelSelection = resolveModelSelection(agent, events)
      const rootSessionId = versions.getRootSessionId(sessionId)

      // If this session is a non-root pending edited user message at tail, replace its slot in VersionTree
      // so resending the edited prompt does NOT leave behind an empty unsent slot!
      const pendingId = versions.getPendingEditedMessageId(sessionId)
      const replaceSlot = pendingId === userEntry.messageId && isTailStandaloneUser(events, userEntry)

      const created = await createAndActivateSeededSession({
        sourceHeader: header,
        rootSessionId,
        workspace,
        events: seedPrefix,
        isSide: true,
        modelSelection,
      })

      versions.registerVariant({
        sourceSessionId: sessionId,
        newSessionId: created.sessionId,
        branchPointKey,
        replaceSourceSlot: replaceSlot,
      })

      // Dispatch the user message cleanly through the live child Agent (preserving attachments!).
      const rpcId = randomUUID()
      const userMsg = {
        id: randomUUID(),
        role: 'user',
        content: sendContent,
        source: { kind: 'user', rpcId },
      }
      created.agent.followup(userMsg)

      return ok({
        sessionId: created.sessionId,
        messageId: userMsg.id,
        rootSessionId,
        reusedPendingSlot: replaceSlot,
      })
    },

    async addFakeReply(payload) {
      const { sessionId, messageId, text } = payload ?? {}
      if (typeof sessionId !== 'string' || typeof messageId !== 'string' || typeof text !== 'string') {
        return fail('bad-request', 'sessionId, messageId and text are required')
      }
      if (text.trim() === '') {
        return fail('empty-content', '假回复内容不能为空')
      }

      const { header, events, agent } = await readSession(sessionId)
      assertNotRunning(agent)

      const timeline = analyzeTimeline(events)
      const userEntry = timeline.userMessages.find((u) => u.messageId === messageId)
      if (!userEntry) {
        return fail('message-not-found', `User message "${messageId}" not found in session "${sessionId}"`)
      }

      const cutIdx = cutIndexBeforeUser(events, userEntry)
      const rawPrefix = events.slice(0, cutIdx)
      const workspace = await resolveWorkspace(header)
      const modelSelection = resolveModelSelection(agent, events)
      const rootSessionId = versions.getRootSessionId(sessionId)

      const built = buildSyntheticAssistantTurnSeedEvents(rawPrefix, {
        userContent: userEntry.event.data.content,
        assistantContent: [{ type: 'text', text }],
        provider: modelSelection.provider,
        model: modelSelection.model,
      })

      const created = await createAndActivateSeededSession({
        sourceHeader: header,
        rootSessionId,
        workspace,
        events: built.events,
        isSide: true,
        modelSelection,
      })

      const tailStandalone = isTailStandaloneUser(events, userEntry)
      const pendingId = versions.getPendingEditedMessageId(sessionId)
      const replaceSlot = tailStandalone && versions.isManagedSide(sessionId) && pendingId === userEntry.messageId

      // Always anchor a branchPointKey when creating a new non-replaced branch so
      // no side session can ever become unreachable if the user clicks root in the sidebar.
      const branchPointKey = replaceSlot ? null : computeBranchPointKey(events, cutIdx)

      versions.registerVariant({
        sourceSessionId: sessionId,
        newSessionId: created.sessionId,
        branchPointKey,
        replaceSourceSlot: replaceSlot,
      })

      return ok({
        sessionId: created.sessionId,
        userMessageId: built.userMessageId,
        assistantMessageId: built.assistantMessageId,
        rootSessionId,
      })
    },

    async appendUserOnly(payload) {
      const { sessionId, text = '', fileReceiptIds = [], encodedImages = [] } = payload ?? {}
      if (typeof sessionId !== 'string' || sessionId === '') {
        return fail('bad-request', 'sessionId is required')
      }

      const agent = await resolveLiveAgent(sessionId)
      assertNotRunning(agent)

      const admissionParts = []
      const fileUploads = ctx.get?.('fileUploads')
      const attachmentsSvc = ctx.get?.('attachments')

      if (Array.isArray(fileReceiptIds) && fileReceiptIds.length > 0) {
        if (typeof fileUploads?.resolve !== 'function') {
          return fail('attachments-unavailable', '文件上传服务暂不可用')
        }
        for (const receiptId of fileReceiptIds) {
          const staged = fileUploads.resolve(agent, receiptId)
          if (!staged) {
            return fail('file-not-staged', '附件尚未就绪，请等待上传完成或重新添加附件')
          }
          admissionParts.push(staged)
        }
      }

      if (Array.isArray(encodedImages) && encodedImages.length > 0) {
        for (const img of encodedImages) {
          if (img && typeof img.data === 'string' && typeof img.mediaType === 'string') {
            admissionParts.push({
              type: 'image',
              data: img.data,
              mediaType: img.mediaType,
              ...(img.name ? { name: img.name } : {}),
            })
          }
        }
      }

      if (typeof text === 'string' && text.length > 0) {
        admissionParts.push({ type: 'text', text })
      }

      const hasMeaningful = admissionParts.some(
        (p) => p.type !== 'text' || (typeof p.text === 'string' && p.text.trim() !== ''),
      )
      if (!hasMeaningful) {
        return fail('empty-content', '请输入内容或添加附件')
      }

      let admittedContent = admissionParts
      const needsAdmission = admissionParts.some((p) => p.type === 'image' || p.type === 'file')
      if (needsAdmission && typeof attachmentsSvc?.admitPromptContent === 'function') {
        admittedContent = await attachmentsSvc.admitPromptContent(admissionParts)
      }

      const session = agent.session
      const surfaceNodes = session.surface?.nodes ?? []

      // Blank-session path (no surface nodes yet): DSH V4 requires the protected
      // system/message head to carry positive turn>=1, step>=1 inside an open turn/step.
      // Rather than writing turn 1 onto an already-live blank agent (whose cached lastTurn=0
      // would later collide), create a clean V4-valid visible root session seeded with a
      // minimal closed placeholder Turn 1 + standalone user/message, then navigate to it!
      if (surfaceNodes.length === 0) {
        const { header, events } = await readSession(sessionId)
        const workspace = await resolveWorkspace(header)
        const modelSelection = resolveModelSelection(agent, events)
        const { events: seedEvents, messageId } = buildStandaloneUserSeedEvents(events, {
          content: admittedContent,
        })
        const created = await createAndActivateSeededSession({
          sourceHeader: header,
          rootSessionId: header.id,
          workspace,
          events: seedEvents,
          isSide: false,
          modelSelection,
        })
        return ok({ sessionId: created.sessionId, messageId, navigated: true })
      }

      const messageId = randomUUID()
      session.append(
        'user/message',
        {
          id: messageId,
          role: 'user',
          content: admittedContent,
          source: { kind: 'user', rpcId: randomUUID() },
        },
        { surfaceOp: 'append' },
      )

      try {
        await ctx.sessions?.flush?.(session)
      } catch (err) {
        log?.warn?.(`dsh-chat-enhance: flush after appendUserOnly failed: ${err?.message ?? err}`)
      }

      return ok({ sessionId, messageId, navigated: false })
    },

    async continueGeneration(payload) {
      const {
        sessionId,
        turnNumber,
        mode = 'auto',
        continuePrompt = DEFAULT_CONTINUE_PROMPT,
      } = payload ?? {}
      if (typeof sessionId !== 'string' || typeof turnNumber !== 'number') {
        return fail('bad-request', 'sessionId and numeric turnNumber are required')
      }

      const { events } = await readSession(sessionId)
      const plan = resolveContinuationPlan(events, turnNumber, mode === 'visible' ? 'visible' : 'auto')
      if (!plan.eligible) {
        return fail('not-continuable', `当前回合不可续写（${plan.reason}）`, { reason: plan.reason })
      }

      const agent = await resolveLiveAgent(sessionId)
      assertNotRunning(agent)

      const rpcId = randomUUID()
      const textPrompt =
        typeof continuePrompt === 'string' && continuePrompt.trim() !== ''
          ? continuePrompt.trim()
          : DEFAULT_CONTINUE_PROMPT

      let message
      if (plan.strategy === 'empty-retry') {
        message = {
          id: randomUUID(),
          role: 'user',
          content: [],
          source: { kind: 'retry', rpcId },
        }
      } else if (plan.strategy === 'plugin-trigger') {
        message = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: textPrompt }],
          source: { kind: 'chat-enhance-continue', rpcId },
        }
      } else {
        message = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: '继续' }],
          source: { kind: 'user', rpcId },
        }
      }

      if (typeof agent.runMaintenance === 'function') {
        await agent.runMaintenance(() => {
          agent.followup(message)
          return Promise.resolve()
        })
      } else {
        agent.followup(message)
      }

      return ok({
        sessionId,
        turnNumber,
        strategy: plan.strategy,
        messageId: message.id,
      })
    },

    async branchFromUserMessage(payload) {
      const { sessionId, messageId } = payload ?? {}
      if (typeof sessionId !== 'string' || typeof messageId !== 'string') {
        return fail('bad-request', 'sessionId and messageId are required')
      }

      const { header, events, agent } = await readSession(sessionId)
      assertNotRunning(agent)

      const timeline = analyzeTimeline(events)
      const userEntry = timeline.userMessages.find((u) => u.messageId === messageId)
      if (!userEntry) {
        return fail('message-not-found', `User message "${messageId}" not found in session "${sessionId}"`)
      }

      const cutIdx = cutIndexBeforeUser(events, userEntry)
      const rawPrefix = events.slice(0, cutIdx)
      const workspace = await resolveWorkspace(header)
      const modelSelection = resolveModelSelection(agent, events)

      const { events: seedEvents, messageId: newMessageId } = buildStandaloneUserSeedEvents(rawPrefix, {
        content: userEntry.event.data.content,
      })

      // Manual「分支」creates a normal visible independent session (NOT origin: 'side').
      const created = await createAndActivateSeededSession({
        sourceHeader: header,
        rootSessionId: header.id,
        workspace,
        events: seedEvents,
        isSide: false,
        modelSelection,
      })

      return ok({
        sessionId: created.sessionId,
        messageId: newMessageId,
      })
    },

    async switchVersion(payload) {
      const { targetSessionId } = payload ?? {}
      if (typeof targetSessionId !== 'string' || targetSessionId === '') {
        return fail('bad-request', 'targetSessionId is required')
      }
      versions.markActive(targetSessionId)
      // Ensure the target session exists and is readable before the client navigates to it.
      await readSession(targetSessionId)
      return ok({ sessionId: targetSessionId })
    },
  }
}
