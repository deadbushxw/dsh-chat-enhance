/**
 * dsh-chat-enhance — browser half (DSH 0.4.x).
 *
 * Registers strictly on official DSH 0.4.x UI slots:
 *   - conversation.chat.user-actions      (Edit, Resend, Add Fake Reply, Branch, < x / n >)
 *   - conversation.chat.assistant-actions (Edit, Resend, < x / n >)
 *   - conversation.chat.turnTail          (Continue Generating pill + fallback Resend/< x / n > when no body)
 *   - conversation.input.right            (Send-Only controller -> Portal between mic & Send button)
 *   - conversation.input.overlay          (Double-Enter anti-accidental-send guard + non-blocking hint)
 *   - settings.general.group.interaction.item (Double-Enter & Continue-mode settings rows)
 *   - shell.overlay                       (Toast & missing-attachment confirmation dialog)
 *
 * @see lib/index.js for the Host half and RPC endpoints.
 */

window.__ModuleLoader__.load({
  id: 'dsh-chat-enhance',
  factory(require) {
    const React = require('react')
    const {
      createElement: h,
      Fragment,
      useCallback,
      useEffect,
      useLayoutEffect,
      useMemo,
      useRef,
      useState,
      useSyncExternalStore,
    } = React

    function tryRequire(...ids) {
      for (const id of ids) {
        try {
          const mod = require(id)
          if (mod) return mod
        } catch {
          /* try next */
        }
      }
      return null
    }

    const ReactDOM = tryRequire('react-dom')
    const Primitives = tryRequire(
      '@deepseek-ai/dsh-client-ui-primitives/client',
      '@deepseek-ai/dsh-client-ui-primitives',
    )

    const PACKAGE_NAME = 'dsh-chat-enhance'
    const NS = 'dsh-chat-enhance'
    const CHANNEL = '/chat-enhance'
    const PREFS_KEY = 'dsh-chat-enhance:prefs:v1'
    const STYLE_ID = 'dsh-chat-enhance-styles'
    const CONTINUABLE_REASONS = new Set(['aborted', 'max-tokens', 'error', 'interrupted'])

    // -----------------------------------------------------------------------
    // Localization (with inline zh/en fallback so labels never show raw keys)
    // -----------------------------------------------------------------------

    const zh = {
      edit: '修改',
      resend: '重新发送',
      addFakeReply: '增加假回复',
      branch: '分支',
      sendOnly: '仅发送（不触发回复）',
      sendOnlyEmpty: '输入内容或添加附件后可仅发送到历史',
      sendOnlyBusy: '正在提交中，请稍候',
      continueGeneration: '继续生成',
      continuing: '正在续写…',
      prevVersion: '上一个版本',
      nextVersion: '下一个版本',
      save: '保存',
      cancel: '取消',
      saving: '保存中…',
      editUserPlaceholder: '修改用户消息内容（Enter 保存，Shift+Enter 换行，Esc 取消）',
      editAssistantPlaceholder: '修改 AI 回复内容（Enter 保存，Shift+Enter 换行，Esc 取消）',
      fakeReplyPlaceholder: '输入假 AI 回复内容（Enter 保存，Shift+Enter 换行，Esc 取消）',
      editEmptyError: '内容不能为空',
      busyUnavailable: '当前会话正在生成中，完成后可用',
      noTriggerUser: '该回合没有对应的用户提问，无法重新发送',
      branchUnavailable: '请等待当前回合结束后再创建分支',
      hostUnavailable: '插件宿主服务暂未就绪',
      missingAttachmentsTitle: '部分原附件无法读取',
      missingAttachmentsBody: '以下附件已不可访问，是否仅重发文本内容？',
      resendTextOnly: '仅重发文本',
      doubleEnterHint: '再按一次 Enter 发送',
      settingsDoubleEnterTitle: '双击回车发送（防误触）',
      settingsDoubleEnterDesc:
        '在主输入框连续按两次 Enter 才发送消息，首次按下仅弹出提示且不阻碍继续输入（Shift+Enter 换行与 Ctrl/Cmd+Enter 不受影响）。',
      settingsContinueModeTitle: '「继续生成」续写模式',
      settingsContinueModeDesc:
        '中断回合续写方式：无痕优先（报错/无正文用空重试，半截回复用非气泡触发）或发送可见「继续」指令。',
      settingsContinueModeAuto: '无痕优先（推荐）',
      settingsContinueModeVisible: '可见指令（「继续」）',
    }

    const en = {
      edit: 'Edit',
      resend: 'Resend',
      addFakeReply: 'Add fake reply',
      branch: 'Branch',
      sendOnly: 'Send to history only (no AI reply)',
      sendOnlyEmpty: 'Type a message or attach a file to append without sending',
      sendOnlyBusy: 'Submission in progress',
      continueGeneration: 'Continue generating',
      continuing: 'Continuing…',
      prevVersion: 'Previous version',
      nextVersion: 'Next version',
      save: 'Save',
      cancel: 'Cancel',
      saving: 'Saving…',
      editUserPlaceholder: 'Edit user message (Enter to save, Shift+Enter for newline, Esc to cancel)',
      editAssistantPlaceholder: 'Edit AI reply (Enter to save, Shift+Enter for newline, Esc to cancel)',
      fakeReplyPlaceholder: 'Write a fake AI reply (Enter to save, Shift+Enter for newline, Esc to cancel)',
      editEmptyError: 'Content cannot be empty',
      busyUnavailable: 'Available after the current turn finishes',
      noTriggerUser: 'This turn has no user message to resend',
      branchUnavailable: 'Available after the current turn finishes',
      hostUnavailable: 'Plugin host service is not ready yet',
      missingAttachmentsTitle: 'Some attachments could not be read',
      missingAttachmentsBody: 'The following attachments are no longer accessible. Resend text only?',
      resendTextOnly: 'Resend text only',
      doubleEnterHint: 'Press Enter again to send',
      settingsDoubleEnterTitle: 'Double-Enter to send (anti-accidental)',
      settingsDoubleEnterDesc:
        'Require pressing Enter twice in the main composer to send. The first press shows a non-blocking hint without interrupting typing.',
      settingsContinueModeTitle: '"Continue generating" mode',
      settingsContinueModeDesc:
        'Choose seamless continuation (empty retry / non-bubble trigger) or sending a visible "Continue" message.',
      settingsContinueModeAuto: 'Seamless first (recommended)',
      settingsContinueModeVisible: 'Visible instruction ("Continue")',
    }

    function isZhLocale() {
      const pageLang = typeof document === 'undefined' ? '' : String(document.documentElement?.lang ?? '')
      const navLang = typeof navigator === 'undefined' ? '' : String(navigator.language ?? '')
      return /^zh\b/iu.test(pageLang) || /^zh\b/iu.test(navLang)
    }

    // -----------------------------------------------------------------------
    // Icons (verbatim SVGs from icons.md + crisp + & Send-Only glyphs)
    // -----------------------------------------------------------------------

    function IconRefresh() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M7.92136 0.349152C10.3744 0.349234 12.5564 1.5052 13.9557 3.29894L15.1281 2.12759C15.3303 1.92546 15.6767 2.06943 15.6767 2.35538V5.53923C15.6766 5.71626 15.5329 5.85976 15.3559 5.86002H12.171C11.8854 5.8597 11.7426 5.51465 11.9443 5.31249L12.9641 4.29056C11.8237 2.74305 9.98908 1.74106 7.92136 1.74097C4.46436 1.74097 1.66233 4.543 1.66233 8C1.66233 11.457 4.46436 14.259 7.92136 14.259C11.3782 14.2589 14.1804 11.4569 14.1804 8H15.5722C15.5722 12.2251 12.1465 15.6507 7.92136 15.6508C3.69614 15.6508 0.270508 12.2252 0.270508 8C0.270508 3.77478 3.69614 0.349152 7.92136 0.349152Z',
          fill: 'currentColor',
        }),
      )
    }

    function IconEdit() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z',
          fill: 'currentColor',
        }),
      )
    }

    function IconChevronLeft() {
      return h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M8.5 2.15137L8.07617 2.57617L5.34863 5.30273C5.09294 5.55843 4.86618 5.78438 4.70215 5.98828C4.53117 6.20088 4.38244 6.44405 4.33398 6.75C4.30778 6.91565 4.30778 7.08435 4.33398 7.25C4.38244 7.55595 4.53117 7.79912 4.70215 8.01172C4.86618 8.21561 5.09294 8.44157 5.34863 8.69727L8.07617 11.4238L8.5 11.8486L9.34863 11L8.92383 10.5762L6.19727 7.84863C5.92268 7.57405 5.75151 7.40124 5.6377 7.25977C5.53096 7.12709 5.52187 7.07728 5.51953 7.0625C5.51297 7.02105 5.51297 6.97895 5.51953 6.9375C5.52187 6.92272 5.53096 6.87291 5.6377 6.74023C5.75152 6.59876 5.92268 6.42595 6.19727 6.15137L8.92383 3.42383L9.34863 3L8.5 2.15137Z',
          fill: 'currentColor',
        }),
      )
    }

    function IconChevronRight() {
      return h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M5.5 2.15137L5.92383 2.57617L8.65137 5.30273C8.90706 5.55843 9.13382 5.78438 9.29785 5.98828C9.46883 6.20088 9.61756 6.44405 9.66602 6.75C9.69222 6.91565 9.69222 7.08435 9.66602 7.25C9.61756 7.55595 9.46883 7.79912 9.29785 8.01172C9.13382 8.21561 8.90706 8.44157 8.65137 8.69727L5.92383 11.4238L5.5 11.8486L4.65137 11L5.07617 10.5762L7.80273 7.84863C8.07732 7.57405 8.24849 7.40124 8.3623 7.25977C8.46904 7.12709 8.47813 7.07728 8.48047 7.0625C8.48703 7.02105 8.48703 6.97895 8.48047 6.9375C8.47813 6.92272 8.46904 6.87291 8.3623 6.74023C8.24848 6.59876 8.07732 6.42595 7.80273 6.15137L5.07617 3.42383L4.65137 3L5.5 2.15137Z',
          fill: 'currentColor',
        }),
      )
    }

    function IconBranch() {
      if (Primitives?.IconBranchOutlineRegular) {
        return h(Primitives.IconBranchOutlineRegular, null)
      }
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, strokeWidth: 1.2 },
        h('path', {
          d: 'M1.01503 8.0001L5.6964 8.0001C6.41913 8.0001 6.78049 8.0001 7.12115 7.91951C7.4232 7.84804 7.71233 7.73014 7.97821 7.57C8.27809 7.38939 8.5364 7.13669 9.05303 6.63129L11.3281 4.40564',
          stroke: 'currentColor',
        }),
        h('path', {
          d: 'M1.01221 7.9999L5.6964 7.9999C6.41913 7.9999 6.78049 7.9999 7.12115 8.08049C7.4232 8.15196 7.71233 8.26986 7.97821 8.43C8.27809 8.61061 8.5364 8.86331 9.05303 9.36871L11.3281 11.5944',
          stroke: 'currentColor',
        }),
        h('circle', { cx: 12.4502, cy: 3.3079, r: 1.56962, stroke: 'currentColor' }),
        h('circle', { cx: 12.4502, cy: 12.6921, r: 1.56962, stroke: 'currentColor' }),
      )
    }

    function IconPlus() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M8 2.5V13.5M2.5 8H13.5',
          stroke: 'currentColor',
          strokeWidth: 1.55,
          strokeLinecap: 'round',
        }),
      )
    }

    /** White upward arrow topped by a short horizontal bar (matching 仅发送.png). */
    function IconSendOnly() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M4 2.75H12',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M8 13.25V5.25M4.5 8.5L8 5L11.5 8.5',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function Tip({ label, side = 'bottom', portal = false, children }) {
      if (Primitives?.Tooltip) {
        return h(Primitives.Tooltip, { label, side, portal }, children)
      }
      return React.cloneElement(children, { title: label })
    }

    // -----------------------------------------------------------------------
    // Stylesheet injection (theme-token-aware, Light & Dark native parity)
    // -----------------------------------------------------------------------

    const CSS_TEXT = `
/* Hide redundant child breadcrumb / inherited divider on plugin-managed side branches */
html[data-dsh-chat-enhance-side="1"] nav[class*="crumbs"] > span[class*="crumbSeg"]:nth-child(n+2) {
  display: none !important;
}
html[data-dsh-chat-enhance-side="1"] div[class*="inheritedHistoryRow"][role="separator"] {
  display: none !important;
}

.dsh-ce-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.dsh-ce-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, currentColor);
  cursor: pointer;
  flex: none;
  transition: background-color 80ms ease, color 80ms ease;
}

.dsh-ce-btn svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
  flex: none;
}

@media (hover: hover) {
  .dsh-ce-btn:hover:not([data-unavailable]) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
    color: var(--dsw-alias-label-secondary, currentColor);
  }
}

.dsh-ce-btn[data-unavailable] {
  cursor: default;
  opacity: 0.4;
}

.dsh-ce-switcher {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  color: var(--dsw-alias-label-tertiary, currentColor);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 0.5px);
  font-variant-numeric: tabular-nums;
  user-select: none;
}

.dsh-ce-sw-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.dsh-ce-sw-btn:hover:not([data-unavailable]) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-primary, currentColor);
}

.dsh-ce-sw-btn[data-unavailable] {
  cursor: default;
  opacity: 0.35;
}

.dsh-ce-sw-label {
  padding: 0 2px;
  white-space: nowrap;
}

/* Turn-tail row: optional left fallback actions + right-aligned Continue Generating pill */
.dsh-ce-tail-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  margin-top: 4px;
}

.dsh-ce-tail-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: -6px;
}

.dsh-ce-continue-btn {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 14px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, currentColor);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 100ms ease, border-color 100ms ease, opacity 100ms ease;
}

.dsh-ce-continue-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
  border-color: var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.5));
}

.dsh-ce-continue-btn:disabled {
  opacity: 0.5;
  cursor: progress;
}

/* Send-Only button matching DSH's primary circular Send button */
.dsh-ce-sendonly-slot {
  display: inline-flex;
  align-items: center;
  flex: none;
}

.dsh-ce-sendonly-btn {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-button-info-fill, #4d6bfe);
  color: var(--dsw-alias-label-on-color, #ffffff);
  cursor: pointer;
  transition: background-color 100ms ease, opacity 100ms ease;
}

.dsh-ce-sendonly-btn:hover:not([data-unavailable]) {
  background: var(--dsw-alias-button-info-hover, #3b58e8);
}

.dsh-ce-sendonly-btn[data-unavailable] {
  opacity: 0.4;
  cursor: default;
}

/* Inline Editor card */
.dsh-ce-editor-host {
  width: 100%;
  margin-top: 8px;
  margin-bottom: 4px;
  user-select: text;
  -webkit-user-select: text;
}

.dsh-ce-editor-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  border-radius: var(--dsw-radius-panel, 14px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1, #fff));
  box-shadow: var(--dsw-elevation-soft, 0 4px 16px rgba(0, 0, 0, 0.08));
}

.dsh-ce-editor-textarea {
  width: 100%;
  min-height: 72px;
  max-height: 360px;
  box-sizing: border-box;
  resize: vertical;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.6;
  padding: 2px 0;
}

.dsh-ce-editor-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsh-ce-editor-hint {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
}

.dsh-ce-editor-error {
  font-size: 12px;
  color: var(--dsw-alias-state-error, #d93025);
}

.dsh-ce-editor-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.dsh-ce-pill-secondary,
.dsh-ce-pill-primary {
  height: 30px;
  padding: 0 14px;
  border-radius: 999px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.dsh-ce-pill-secondary {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
}

.dsh-ce-pill-secondary:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
}

.dsh-ce-pill-primary {
  border: none;
  background: var(--dsw-alias-button-info-fill, #4d6bfe);
  color: var(--dsw-alias-label-on-color, #fff);
}

.dsh-ce-pill-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-info-hover, #3b58e8);
}

.dsh-ce-pill-primary:disabled,
.dsh-ce-pill-secondary:disabled {
  opacity: 0.5;
  cursor: default;
}

/* Double-Enter non-blocking hint pill inside conversation.input.overlay (.overlayAnchor) */
.dsh-ce-enter-hint {
  position: absolute;
  bottom: 8px;
  right: 12px;
  z-index: 40;
  pointer-events: none;
  user-select: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-1, rgba(30, 30, 30, 0.92));
  color: var(--dsw-alias-label-primary, #fff);
  box-shadow: var(--dsw-elevation-soft, 0 4px 14px rgba(0, 0, 0, 0.14));
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  animation: dsh-ce-fade-in 120ms ease-out;
}

@keyframes dsh-ce-fade-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

/* Settings rows matching EnterBehaviorRow */
.dsh-ce-settings-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
}

.dsh-ce-settings-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 48px;
}

.dsh-ce-settings-title {
  font-size: 14px;
  font-weight: 400;
  line-height: 22px;
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-ce-settings-desc {
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #888);
}

.dsh-ce-settings-select {
  height: 36px;
  padding: 0 12px;
  border: none;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13.5px;
  cursor: pointer;
}

.dsh-ce-fallback-switch {
  width: 40px;
  height: 22px;
  border-radius: 999px;
  border: none;
  padding: 2px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  background: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.4));
  transition: background-color 140ms ease;
}

.dsh-ce-fallback-switch[aria-checked="true"] {
  background: var(--dsw-alias-button-info-fill, #4d6bfe);
}

.dsh-ce-fallback-thumb {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  transform: translateX(0);
  transition: transform 140ms ease;
}

.dsh-ce-fallback-switch[aria-checked="true"] .dsh-ce-fallback-thumb {
  transform: translateX(18px);
}

/* Global toast & modal overlays */
.dsh-ce-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  z-index: 2100;
  pointer-events: none;
  padding: 8px 16px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, #222);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  color: var(--dsw-alias-label-primary, #fff);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);
  font-size: 13px;
  max-width: min(520px, 90vw);
}

.dsh-ce-toast[data-level="error"] {
  border-color: var(--dsw-alias-state-error, #d93025);
  color: var(--dsw-alias-state-error, #ff6b6b);
}

.dsh-ce-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.42);
  pointer-events: auto;
  padding: 20px;
}

.dsh-ce-modal-card {
  width: min(460px, 92vw);
  background: var(--dsw-alias-bg-layer-1, #fff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  border-radius: 14px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.26);
  padding: 18px 20px;
  color: var(--dsw-alias-label-primary, inherit);
}
`

    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        document.head.appendChild(el)
      }
      el.textContent = CSS_TEXT
      return () => {
        if (el && el.parentNode) el.parentNode.removeChild(el)
      }
    }

    // -----------------------------------------------------------------------
    // Preferences & Reactive Client Store
    // -----------------------------------------------------------------------

    function loadPrefs() {
      const defaults = {
        doubleEnterToSend: true,
        doubleEnterWindowMs: 2000,
        continueMode: 'auto',
      }
      try {
        const raw = window.localStorage?.getItem(PREFS_KEY)
        if (!raw) return defaults
        const parsed = JSON.parse(raw)
        return {
          doubleEnterToSend: typeof parsed?.doubleEnterToSend === 'boolean' ? parsed.doubleEnterToSend : true,
          doubleEnterWindowMs:
            typeof parsed?.doubleEnterWindowMs === 'number' && parsed.doubleEnterWindowMs >= 400
              ? parsed.doubleEnterWindowMs
              : 2000,
          continueMode: parsed?.continueMode === 'visible' ? 'visible' : 'auto',
        }
      } catch {
        return defaults
      }
    }

    function savePrefs(prefs) {
      try {
        window.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs))
      } catch {
        /* ignore storage quota errors */
      }
    }

    function createStore() {
      let state = {
        sessions: {},
        editor: null,
        modal: null,
        toast: null,
        busyKeys: {},
        armedEnter: false,
        prefs: loadPrefs(),
      }
      const listeners = new Set()

      function emit() {
        for (const fn of listeners) {
          try {
            fn()
          } catch {
            /* isolate subscriber error */
          }
        }
      }

      return {
        getSnapshot: () => state,
        subscribe: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        update(patch) {
          state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }
          emit()
        },
        setPref(key, value) {
          const nextPrefs = { ...state.prefs, [key]: value }
          savePrefs(nextPrefs)
          state = { ...state, prefs: nextPrefs }
          emit()
        },
      }
    }

    async function fileToBase64(file) {
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let binary = ''
      const chunkSize = 0x8000
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize))
      }
      return btoa(binary)
    }

    // -----------------------------------------------------------------------
    // Main Plugin Entry
    // -----------------------------------------------------------------------

    function apply(ctx) {
      const store = createStore()
      const inflightLoads = new Map()
      const pendingRefreshTimers = new Map()
      const pendingRefreshAgain = new Set()
      let toastTimer = null

      // Register dictionaries with DSH locale service
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
      let boundTranslate = null
      if (locale && typeof locale.register === 'function') {
        ctx.effect(() => locale.register(NS, { zh, en }), `${PACKAGE_NAME}: dictionaries`)
        if (typeof locale.bind === 'function') {
          boundTranslate = locale.bind(NS)
        }
      }

      function tr(key) {
        if (boundTranslate) {
          try {
            const val = boundTranslate(key)
            if (typeof val === 'string' && val !== '' && val !== key) return val
          } catch {
            /* fallback */
          }
        }
        const dict = isZhLocale() ? zh : en
        return dict[key] ?? en[key] ?? key
      }

      ctx.effect(() => installStyles(), `${PACKAGE_NAME}: styles`)

      function service(name) {
        try {
          return typeof ctx.get === 'function' ? ctx.get(name) : undefined
        } catch {
          return undefined
        }
      }

      function showToast(text, level = 'info', durationMs = 3000) {
        if (toastTimer) clearTimeout(toastTimer)
        const id = Date.now() + Math.random()
        store.update({ toast: { id, text: String(text), level } })
        toastTimer = setTimeout(() => {
          store.update((s) => (s.toast?.id === id ? { ...s, toast: null } : s))
        }, durationMs)
      }

      async function callHost(endpoint, payload = {}) {
        const connection = service('connection')
        if (!connection || typeof connection.rpc?.call !== 'function') {
          const err = new Error(tr('hostUnavailable'))
          err.code = 'host-missing'
          throw err
        }
        const carried = await connection.rpc.call(CHANNEL, endpoint, payload)
        if (!carried || typeof carried !== 'object') {
          const err = new Error(tr('hostUnavailable'))
          err.code = 'host-missing'
          throw err
        }
        if (carried.ok !== true) {
          const err = new Error(carried.error?.message ?? carried.error?.code ?? 'failed')
          err.code = carried.error?.code ?? 'failed'
          err.details = carried.error?.details ?? {}
          throw err
        }
        return carried.value
      }

      function openSession(targetSessionId) {
        const uiWorkspace = service('uiWorkspace')
        if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
          uiWorkspace.openSession(targetSessionId)
          return true
        }
        return false
      }

      function setBusy(key, active) {
        store.update((s) => {
          const next = { ...s.busyKeys }
          if (active) next[key] = true
          else delete next[key]
          return { ...s, busyKeys: next }
        })
      }

      async function refreshSessionState(sessionId, { force = false } = {}) {
        if (!sessionId) return null
        if (inflightLoads.has(sessionId)) {
          if (force) pendingRefreshAgain.add(sessionId)
          return inflightLoads.get(sessionId)
        }
        const promise = (async () => {
          try {
            const data = await callHost('getSessionState', { sessionId })
            store.update((s) => ({
              ...s,
              sessions: { ...s.sessions, [sessionId]: { ...data, fetchedAt: Date.now() } },
            }))
            return data
          } catch {
            return null
          } finally {
            if (inflightLoads.get(sessionId) === promise) {
              inflightLoads.delete(sessionId)
            }
            if (pendingRefreshAgain.delete(sessionId)) {
              scheduleRefresh(sessionId, 60)
            }
          }
        })()
        inflightLoads.set(sessionId, promise)
        return promise
      }

      /** Coalesce refresh requests across all mounted message/turn slots into a single RPC per session. */
      function scheduleRefresh(sessionId, delayMs = 80) {
        if (!sessionId) return
        const prev = pendingRefreshTimers.get(sessionId)
        if (prev) clearTimeout(prev)
        const timer = setTimeout(() => {
          pendingRefreshTimers.delete(sessionId)
          void refreshSessionState(sessionId, { force: true })
        }, delayMs)
        pendingRefreshTimers.set(sessionId, timer)
      }

      ctx.effect(
        () => () => {
          for (const timer of pendingRefreshTimers.values()) clearTimeout(timer)
          pendingRefreshTimers.clear()
          if (toastTimer) clearTimeout(toastTimer)
        },
        `${PACKAGE_NAME}: timers`,
      )

      function usePluginState() {
        return useSyncExternalStore(store.subscribe, store.getSnapshot)
      }

      // Hook to keep session state fresh whenever sessionId or chat node count changes (coalesced)
      function useEnsureSessionState(sessionId, useChat, useSession) {
        const pluginState = usePluginState()
        const sessionState = sessionId ? pluginState.sessions[sessionId] ?? null : null
        const chatSig =
          typeof useChat === 'function'
            ? useChat((snap) => `${snap?.nodes?.size ?? 0}:${snap?.timeline?.turnOrder?.length ?? 0}`)
            : ''
        const running = typeof useSession === 'function' ? Boolean(useSession((s) => s?.running)) : false

        useEffect(() => {
          if (!sessionId) return
          scheduleRefresh(sessionId, 80)
        }, [sessionId, chatSig, running])

        return { sessionState, running, pluginState }
      }

      // ---------------------------------------------------------------------
      // High-level actions shared across slots
      // ---------------------------------------------------------------------

      async function handleSwitchVersion(sessionId, targetSessionId) {
        if (!targetSessionId || targetSessionId === sessionId) return
        const key = `switch:${sessionId}`
        setBusy(key, true)
        try {
          await callHost('switchVersion', { sessionId, targetSessionId })
          store.update({ editor: null })
          openSession(targetSessionId)
          setTimeout(() => void refreshSessionState(targetSessionId, { force: true }), 120)
        } catch (err) {
          showToast(err?.message ?? String(err), 'error')
        } finally {
          setBusy(key, false)
        }
      }

      async function handleResend({ sessionId, messageId, turnNumber, role, forceTextOnly = false }) {
        const key = `resend:${sessionId}:${messageId ?? turnNumber}`
        setBusy(key, true)
        try {
          const res = await callHost('resendMessage', {
            sessionId,
            messageId,
            turnNumber,
            role,
            forceTextOnly,
          })
          if (res?.needsConfirmation && res.reason === 'missing-attachments') {
            store.update({
              modal: {
                title: tr('missingAttachmentsTitle'),
                body: tr('missingAttachmentsBody'),
                items: (res.missingAttachments ?? []).map((a) => `${a.type}: ${a.name}`),
                confirmLabel: tr('resendTextOnly'),
                onCancel: () => store.update({ modal: null }),
                onConfirm: () => {
                  store.update({ modal: null })
                  void handleResend({ sessionId, messageId, turnNumber, role, forceTextOnly: true })
                },
              },
            })
            return
          }
          store.update({ editor: null })
          if (res?.sessionId) {
            openSession(res.sessionId)
            setTimeout(() => void refreshSessionState(res.sessionId, { force: true }), 150)
          }
        } catch (err) {
          showToast(err?.message ?? String(err), 'error')
        } finally {
          setBusy(key, false)
        }
      }

      async function handleBranchUser(sessionId, messageId) {
        const key = `branch:${sessionId}:${messageId}`
        setBusy(key, true)
        try {
          const res = await callHost('branchFromUserMessage', { sessionId, messageId })
          if (res?.sessionId) {
            openSession(res.sessionId)
          }
        } catch (err) {
          showToast(err?.message ?? String(err), 'error')
        } finally {
          setBusy(key, false)
        }
      }

      async function handleContinue(sessionId, turnNumber) {
        const key = `continue:${sessionId}:${turnNumber}`
        setBusy(key, true)
        try {
          const prefs = store.getSnapshot().prefs
          await callHost('continueGeneration', {
            sessionId,
            turnNumber,
            mode: prefs.continueMode,
          })
          setTimeout(() => void refreshSessionState(sessionId, { force: true }), 200)
        } catch (err) {
          showToast(err?.message ?? String(err), 'error')
        } finally {
          setBusy(key, false)
        }
      }

      function openInlineEditor({ sessionId, mode, messageId, initialText }) {
        const cur = store.getSnapshot().editor
        if (cur && !cur.saving && cur.sessionId === sessionId && cur.mode === mode && cur.messageId === messageId) {
          store.update({ editor: null })
          return
        }
        store.update({
          editor: {
            sessionId,
            mode,
            messageId,
            text: initialText ?? '',
            saving: false,
            error: null,
          },
        })
      }

      async function saveInlineEditor() {
        const ed = store.getSnapshot().editor
        if (!ed || ed.saving) return
        if (ed.mode !== 'edit-user' && ed.text.trim() === '') {
          store.update((s) => (s.editor ? { ...s, editor: { ...s.editor, error: tr('editEmptyError') } } : s))
          return
        }
        store.update((s) => (s.editor ? { ...s, editor: { ...s.editor, saving: true, error: null } } : s))
        try {
          const endpoint =
            ed.mode === 'edit-user'
              ? 'editUserMessage'
              : ed.mode === 'edit-assistant'
                ? 'editAssistantMessage'
                : 'addFakeReply'
          const res = await callHost(endpoint, {
            sessionId: ed.sessionId,
            messageId: ed.messageId,
            text: ed.text,
          })
          store.update({ editor: null })
          if (res?.sessionId) {
            openSession(res.sessionId)
            setTimeout(() => void refreshSessionState(res.sessionId, { force: true }), 120)
          }
        } catch (err) {
          store.update((s) =>
            s.editor ? { ...s, editor: { ...s.editor, saving: false, error: err?.message ?? String(err) } } : s,
          )
        }
      }

      // ---------------------------------------------------------------------
      // Shared Subcomponents: VersionSwitcher & InlineEditorPortal
      // ---------------------------------------------------------------------

      function VersionSwitcher({ sessionId, switcher, disabled }) {
        if (!switcher || switcher.total < 2) return null
        const prevDisabled = disabled || !switcher.prevSessionId
        const nextDisabled = disabled || !switcher.nextSessionId
        return h(
          'span',
          { className: 'dsh-ce-switcher', 'data-chat-enhance-switcher': `${switcher.index}/${switcher.total}` },
          h(
            Tip,
            { label: tr('prevVersion') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-sw-btn',
                'aria-label': tr('prevVersion'),
                'aria-disabled': prevDisabled || undefined,
                'data-unavailable': prevDisabled || undefined,
                onClick: prevDisabled ? undefined : () => void handleSwitchVersion(sessionId, switcher.prevSessionId),
              },
              h(IconChevronLeft, null),
            ),
          ),
          h('span', { className: 'dsh-ce-sw-label' }, `${switcher.index} / ${switcher.total}`),
          h(
            Tip,
            { label: tr('nextVersion') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-sw-btn',
                'aria-label': tr('nextVersion'),
                'aria-disabled': nextDisabled || undefined,
                'data-unavailable': nextDisabled || undefined,
                onClick: nextDisabled ? undefined : () => void handleSwitchVersion(sessionId, switcher.nextSessionId),
              },
              h(IconChevronRight, null),
            ),
          ),
        )
      }

      function InlineEditorPortal({ anchorRef, editor }) {
        const [hostEl, setHostEl] = useState(null)
        const textareaRef = useRef(null)
        const composingRef = useRef({ active: false, until: 0 })

        useLayoutEffect(() => {
          const anchor = anchorRef.current
          if (!anchor || typeof document === 'undefined' || !ReactDOM?.createPortal) {
            setHostEl(null)
            return
          }
          const actionsRow = anchor.closest('[data-clock]') ?? anchor.parentElement
          const parent = actionsRow?.parentElement
          if (!actionsRow || !parent) {
            setHostEl(null)
            return
          }
          const div = document.createElement('div')
          div.className = 'dsh-ce-editor-host'
          div.dataset.chatEnhanceEditor = '1'
          if (actionsRow.nextSibling) {
            parent.insertBefore(div, actionsRow.nextSibling)
          } else {
            parent.appendChild(div)
          }
          setHostEl(div)
          return () => {
            if (div.parentNode) div.parentNode.removeChild(div)
            setHostEl(null)
          }
        }, [anchorRef])

        useEffect(() => {
          const ta = textareaRef.current
          if (!ta) return
          ta.focus()
          ta.setSelectionRange(ta.value.length, ta.value.length)
          ta.style.height = 'auto'
          ta.style.height = `${Math.min(360, Math.max(72, ta.scrollHeight))}px`
        }, [hostEl])

        const placeholder =
          editor.mode === 'edit-user'
            ? tr('editUserPlaceholder')
            : editor.mode === 'edit-assistant'
              ? tr('editAssistantPlaceholder')
              : tr('fakeReplyPlaceholder')

        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (!editor.saving) store.update({ editor: null })
            return
          }
          if (e.key === 'Enter') {
            const isComposing =
              e.isComposing ||
              e.keyCode === 229 ||
              composingRef.current.active ||
              Date.now() < composingRef.current.until
            if (isComposing) return
            // User preference: Enter saves, Shift+Enter inserts newline.
            if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
              e.preventDefault()
              e.stopPropagation()
              void saveInlineEditor()
            }
          }
        }

        const card = h(
          'div',
          {
            className: 'dsh-ce-editor-card',
            onMouseDown: (e) => e.stopPropagation(),
          },
          h('textarea', {
            ref: textareaRef,
            className: 'dsh-ce-editor-textarea',
            value: editor.text,
            placeholder,
            disabled: editor.saving,
            onCompositionStart: () => {
              composingRef.current.active = true
            },
            onCompositionEnd: () => {
              composingRef.current.active = false
              composingRef.current.until = Date.now() + 25
            },
            onChange: (e) => {
              const val = e.target.value
              e.target.style.height = 'auto'
              e.target.style.height = `${Math.min(360, Math.max(72, e.target.scrollHeight))}px`
              store.update((s) => (s.editor ? { ...s, editor: { ...s.editor, text: val, error: null } } : s))
            },
            onKeyDown,
          }),
          h(
            'div',
            { className: 'dsh-ce-editor-footer' },
            editor.error
              ? h('span', { className: 'dsh-ce-editor-error' }, editor.error)
              : h('span', { className: 'dsh-ce-editor-hint' }, 'Enter 保存 · Shift+Enter 换行 · Esc 取消'),
            h(
              'div',
              { className: 'dsh-ce-editor-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ce-pill-secondary',
                  disabled: editor.saving,
                  onClick: () => store.update({ editor: null }),
                },
                tr('cancel'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ce-pill-primary',
                  disabled: editor.saving,
                  onClick: () => void saveInlineEditor(),
                },
                editor.saving ? tr('saving') : tr('save'),
              ),
            ),
          ),
        )

        if (hostEl && ReactDOM?.createPortal) {
          return ReactDOM.createPortal(card, hostEl)
        }
        return h('div', { className: 'dsh-ce-modal-backdrop' }, h('div', { className: 'dsh-ce-modal-card' }, card))
      }

      // ---------------------------------------------------------------------
      // Slot 1: conversation.chat.user-actions
      // ---------------------------------------------------------------------

      function UserActions({ sessionId, messageId, useSession, useChat }) {
        const anchorRef = useRef(null)
        const { sessionState, running, pluginState } = useEnsureSessionState(sessionId, useChat, useSession)
        const activeEditor =
          pluginState.editor &&
          pluginState.editor.sessionId === sessionId &&
          pluginState.editor.messageId === messageId &&
          (pluginState.editor.mode === 'edit-user' || pluginState.editor.mode === 'fake-reply')
            ? pluginState.editor
            : null

        const switcher = sessionState?.byMessageId?.[messageId] ?? null
        const busy = running || Object.keys(pluginState.busyKeys).length > 0
        const disabledTip = running ? tr('busyUnavailable') : undefined

        const onStartEdit = async () => {
          if (busy) return
          let initialText = sessionState?.editableTextByMessageId?.[messageId]
          if (typeof initialText !== 'string') {
            const fresh = await refreshSessionState(sessionId, { force: true })
            initialText = fresh?.editableTextByMessageId?.[messageId] ?? ''
          }
          openInlineEditor({ sessionId, mode: 'edit-user', messageId, initialText })
        }

        const onStartFakeReply = () => {
          if (busy) return
          openInlineEditor({ sessionId, mode: 'fake-reply', messageId, initialText: '' })
        }

        return h(
          'span',
          {
            ref: anchorRef,
            className: 'dsh-ce-group',
            'data-action-ongoing': activeEditor ? 'true' : undefined,
          },
          h(
            Tip,
            { label: disabledTip ?? tr('edit') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('edit'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : () => void onStartEdit(),
              },
              h(IconEdit, null),
            ),
          ),
          h(
            Tip,
            { label: disabledTip ?? tr('resend') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('resend'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : () => void handleResend({ sessionId, messageId, role: 'user' }),
              },
              h(IconRefresh, null),
            ),
          ),
          h(
            Tip,
            { label: disabledTip ?? tr('addFakeReply') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('addFakeReply'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : onStartFakeReply,
              },
              h(IconPlus, null),
            ),
          ),
          h(
            Tip,
            { label: running ? tr('branchUnavailable') : tr('branch') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('branch'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : () => void handleBranchUser(sessionId, messageId),
              },
              h(IconBranch, null),
            ),
          ),
          h(VersionSwitcher, { sessionId, switcher, disabled: busy }),
          activeEditor ? h(InlineEditorPortal, { anchorRef, editor: activeEditor }) : null,
        )
      }

      // ---------------------------------------------------------------------
      // Slot 2: conversation.chat.assistant-actions
      // ---------------------------------------------------------------------

      function AssistantActions({ sessionId, messageId, useSession, useChat }) {
        const anchorRef = useRef(null)
        const { sessionState, running, pluginState } = useEnsureSessionState(sessionId, useChat, useSession)
        const activeEditor =
          pluginState.editor &&
          pluginState.editor.sessionId === sessionId &&
          pluginState.editor.messageId === messageId &&
          pluginState.editor.mode === 'edit-assistant'
            ? pluginState.editor
            : null

        const switcher = sessionState?.byMessageId?.[messageId] ?? null
        const busy = running || Object.keys(pluginState.busyKeys).length > 0
        const disabledTip = running ? tr('busyUnavailable') : undefined

        const onStartEdit = async () => {
          if (busy) return
          let initialText = sessionState?.editableTextByMessageId?.[messageId]
          if (typeof initialText !== 'string') {
            const fresh = await refreshSessionState(sessionId, { force: true })
            initialText = fresh?.editableTextByMessageId?.[messageId] ?? ''
          }
          openInlineEditor({ sessionId, mode: 'edit-assistant', messageId, initialText })
        }

        return h(
          'span',
          {
            ref: anchorRef,
            className: 'dsh-ce-group',
            'data-action-ongoing': activeEditor ? 'true' : undefined,
          },
          h(
            Tip,
            { label: disabledTip ?? tr('edit') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('edit'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : () => void onStartEdit(),
              },
              h(IconEdit, null),
            ),
          ),
          h(
            Tip,
            { label: disabledTip ?? tr('resend') },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ce-btn',
                'aria-label': tr('resend'),
                'aria-disabled': busy || undefined,
                'data-unavailable': busy || undefined,
                onClick: busy ? undefined : () => void handleResend({ sessionId, messageId, role: 'assistant' }),
              },
              h(IconRefresh, null),
            ),
          ),
          h(VersionSwitcher, { sessionId, switcher, disabled: busy }),
          activeEditor ? h(InlineEditorPortal, { anchorRef, editor: activeEditor }) : null,
        )
      }

      // ---------------------------------------------------------------------
      // Slot 3: conversation.chat.turnTail
      //   - Far-right "继续生成" pill on interrupted/errored latest turn
      //   - Fallback left Resend + < x / n > on turns with no assistant body
      // ---------------------------------------------------------------------

      function TurnTailEnhance({ sessionId, turn, useSession, useChat }) {
        const { sessionState, running, pluginState } = useEnsureSessionState(sessionId, useChat, useSession)
        const turnNumber = typeof turn?.turn === 'number' ? turn.turn : null
        const endReasonKind = turn?.end?.data?.reason?.kind ?? null
        const isLatestFromChat =
          typeof useChat === 'function'
            ? useChat((snap) => snap?.timeline?.turnOrder?.at(-1) === turnNumber)
            : sessionState?.latestTurnNumber === turnNumber

        if (turnNumber === null) return null

        const turnMeta = sessionState?.triggerableTurns?.[String(turnNumber)] ?? null
        if (turnMeta?.isSystemPlaceholder) return null
        const switcher = sessionState?.byTurn?.[String(turnNumber)] ?? null
        const hasAbnormalEnd = typeof endReasonKind === 'string' && CONTINUABLE_REASONS.has(endReasonKind)
        const showFallbackActions =
          turnMeta !== null &&
          (!turnMeta.hasVisibleAssistant || !turnMeta.assistantMessageId) &&
          (turnMeta.hasTriggerUser || hasAbnormalEnd || (switcher !== null && switcher.total >= 2))
        const canContinue =
          !running &&
          isLatestFromChat &&
          hasAbnormalEnd &&
          (sessionState?.latestTurnContinuation?.eligible ?? true)

        if (!showFallbackActions && !canContinue) return null

        const continuing = Boolean(pluginState.busyKeys[`continue:${sessionId}:${turnNumber}`])
        const busy = running || Object.keys(pluginState.busyKeys).length > 0
        const canResendTurn = turnMeta?.hasTriggerUser !== false

        return h(
          'div',
          { className: 'dsh-ce-tail-row', 'data-chat-enhance-turn-tail': turnNumber },
          showFallbackActions
            ? h(
                'span',
                { className: 'dsh-ce-tail-left' },
                h(
                  Tip,
                  { label: !canResendTurn ? tr('noTriggerUser') : running ? tr('busyUnavailable') : tr('resend') },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ce-btn',
                      'aria-label': tr('resend'),
                      'aria-disabled': busy || !canResendTurn || undefined,
                      'data-unavailable': busy || !canResendTurn || undefined,
                      onClick:
                        busy || !canResendTurn
                          ? undefined
                          : () => void handleResend({ sessionId, turnNumber, role: 'assistant' }),
                    },
                    h(IconRefresh, null),
                  ),
                ),
                h(VersionSwitcher, { sessionId, switcher, disabled: busy }),
              )
            : h('span', null),
          canContinue
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ce-continue-btn',
                  disabled: continuing || busy,
                  onClick: () => void handleContinue(sessionId, turnNumber),
                },
                continuing ? tr('continuing') : tr('continueGeneration'),
              )
            : null,
        )
      }

      // ---------------------------------------------------------------------
      // Slot 4: conversation.input.right -> Send-Only button portaled between
      //         microphone (.activity) and primary Send button (.primary)
      // ---------------------------------------------------------------------

      function SendOnlyControl({ sessionId, useInput, inputActions, useSession }) {
        const anchorRef = useRef(null)
        const [portalHost, setPortalHost] = useState(null)
        const [activityExpanded, setActivityExpanded] = useState(false)
        const [sending, setSending] = useState(false)

        const inputState = typeof useInput === 'function' ? useInput((s) => s) : null
        const running = typeof useSession === 'function' ? Boolean(useSession((s) => s?.running)) : false

        const draft = inputState?.draft ?? ''
        const attachmentIds = Array.isArray(inputState?.attachmentIds) ? inputState.attachmentIds : []
        const phase = inputState?.phase ?? 'idle'
        const isEmpty = draft.trim() === '' && attachmentIds.length === 0
        const machineBusy = phase === 'adjudicating' || phase === 'submitting' || phase === 'sending'

        useLayoutEffect(() => {
          const anchor = anchorRef.current
          if (!anchor || typeof document === 'undefined' || !ReactDOM?.createPortal) {
            setPortalHost(null)
            return
          }
          const trailing = anchor.closest('[class*="trailing"]')
          if (!trailing) {
            setPortalHost(null)
            return
          }

          const syncActivity = () => {
            setActivityExpanded(trailing.className.includes('trailingActive'))
          }
          syncActivity()

          // Find the primary Send button (last button directly inside .trailing or wrapped in Tooltip)
          const findPrimaryAnchor = () => {
            const primaryBtn = trailing.querySelector('button[class*="primary"]')
            if (!primaryBtn) return null
            // Walk up to the direct child of .trailing so insertBefore succeeds reliably
            let child = primaryBtn
            while (child && child.parentElement !== trailing) {
              child = child.parentElement
            }
            return child
          }

          const slotEl = document.createElement('span')
          slotEl.className = 'dsh-ce-sendonly-slot'
          slotEl.dataset.chatEnhanceSendonly = '1'

          const attachSlot = () => {
            if (slotEl.parentElement === trailing) return
            const primaryChild = findPrimaryAnchor()
            if (primaryChild) {
              trailing.insertBefore(slotEl, primaryChild)
            } else {
              trailing.appendChild(slotEl)
            }
          }
          attachSlot()
          setPortalHost(slotEl)

          const observer = new MutationObserver(() => {
            syncActivity()
            attachSlot()
          })
          observer.observe(trailing, { attributes: true, attributeFilter: ['class'], childList: true })

          return () => {
            observer.disconnect()
            if (slotEl.parentNode) slotEl.parentNode.removeChild(slotEl)
            setPortalHost(null)
          }
        }, [sessionId])

        const unavailable = running || sending || machineBusy || isEmpty
        const tooltipLabel = running
          ? tr('busyUnavailable')
          : sending || machineBusy
            ? tr('sendOnlyBusy')
            : isEmpty
              ? tr('sendOnlyEmpty')
              : tr('sendOnly')

        const onSendOnly = async () => {
          if (unavailable || !sessionId) return
          setSending(true)
          try {
            const fileReceiptIds = []
            const encodedImages = []

            if (attachmentIds.length > 0) {
              const conv = service('conversation')
              const resolved =
                typeof conv?.resolveDraftAttachments === 'function' ? conv.resolveDraftAttachments(attachmentIds) : []
              const uploads = typeof conv?.fileUploads?.getSnapshot === 'function' ? conv.fileUploads.getSnapshot() : {}

              for (const att of resolved) {
                const up = uploads?.[att.id]
                if (att.kind === 'file') {
                  if (!up || up.status !== 'ready' || !up.receiptId) {
                    throw new Error('请等待文件上传完成后再仅发送')
                  }
                  fileReceiptIds.push(up.receiptId)
                } else if (att.kind === 'image') {
                  if (up?.status === 'ready' && up.receiptId) {
                    fileReceiptIds.push(up.receiptId)
                  } else if (att.file) {
                    const b64 = await fileToBase64(att.file)
                    encodedImages.push({
                      data: b64,
                      mediaType: att.file.type || 'image/png',
                      name: att.file.name || undefined,
                    })
                  }
                }
              }
            }

            const res = await callHost('appendUserOnly', {
              sessionId,
              text: draft,
              fileReceiptIds,
              encodedImages,
            })

            // Clear draft & attachments ONLY after Host confirmed durable append.
            if (typeof inputActions?.setDraft === 'function') {
              inputActions.setDraft('')
            }
            if (attachmentIds.length > 0 && typeof inputActions?.removeAttachment === 'function') {
              for (const id of attachmentIds) {
                try {
                  inputActions.removeAttachment(id)
                } catch {
                  /* ignore */
                }
              }
            }
            if (res?.sessionId && res.sessionId !== sessionId) {
              openSession(res.sessionId)
              setTimeout(() => scheduleRefresh(res.sessionId, 80), 100)
            } else {
              scheduleRefresh(sessionId, 100)
            }
          } catch (err) {
            showToast(err?.message ?? String(err), 'error')
          } finally {
            setSending(false)
          }
        }

        const buttonEl = activityExpanded
          ? null
          : h(
              Tip,
              { label: tooltipLabel, side: 'top', portal: true },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ce-sendonly-btn',
                  'aria-label': tr('sendOnly'),
                  'aria-disabled': unavailable || undefined,
                  'data-unavailable': unavailable || undefined,
                  onMouseDown: (e) => e.preventDefault(), // keep composer focus
                  onClick: unavailable ? undefined : () => void onSendOnly(),
                },
                h(IconSendOnly, null),
              ),
            )

        if (portalHost && ReactDOM?.createPortal) {
          return h(Fragment, null, h('span', { ref: anchorRef, style: { display: 'none' } }), ReactDOM.createPortal(buttonEl, portalHost))
        }
        return h('span', { ref: anchorRef, style: { display: 'inline-flex', alignItems: 'center' } }, buttonEl)
      }

      // ---------------------------------------------------------------------
      // Global Double-Enter Anti-Accidental-Send Controller
      //
      // Registered SYNCHRONOUSLY in apply(ctx) on `window` capture phase so it
      // runs BEFORE any session-level plugin capture listener (such as
      // `dsh-wish-specializer`'s `window.addEventListener('keydown', onKey, true)`).
      // ---------------------------------------------------------------------

      const enterGuard = {
        armedCard: null,
        timer: null,
        composing: false,
        composingUntil: 0,
        /** Map<HTMLElement (card), { getInputState: () => any }> */
        cards: new Map(),
      }

      function disarmEnterGuard() {
        if (enterGuard.timer) {
          clearTimeout(enterGuard.timer)
          enterGuard.timer = null
        }
        if (enterGuard.armedCard !== null) {
          enterGuard.armedCard = null
          store.update((s) => (s.armedEnter ? { ...s, armedEnter: false } : s))
        }
      }

      if (typeof window !== 'undefined') {
        const onWinCompositionStart = () => {
          enterGuard.composing = true
          disarmEnterGuard()
        }
        const onWinCompositionEnd = () => {
          enterGuard.composing = false
          enterGuard.composingUntil = Date.now() + 25
        }
        const onWinDisarmInput = (e) => {
          const target = e.target
          if (target && typeof target.closest === 'function' && target.closest('[data-composer-card]')) {
            disarmEnterGuard()
          }
        }
        const onWinButtonClick = (e) => {
          const target = e.target
          if (target && typeof target.closest === 'function' && target.closest('[data-composer-card] button')) {
            disarmEnterGuard()
          }
        }
        const onWinKeyDownCapture = (e) => {
          const { prefs } = store.getSnapshot()
          if (!prefs.doubleEnterToSend) return

          const target = e.target
          if (!target || typeof target.closest !== 'function') return
          const inputEl = target.closest('[data-composer-input]')
          if (!inputEl || inputEl.getAttribute('contenteditable') !== 'true') return
          const card = inputEl.closest('[data-composer-card]')
          if (!card) return

          // Any non-Enter key immediately disarms without interrupting typing!
          if (e.key !== 'Enter') {
            disarmEnterGuard()
            return
          }

          // Modifiers (Shift+Enter newline, Ctrl/Cmd+Enter accelerated submit, Alt+Enter): always pass through.
          if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.getModifierState?.('AltGraph')) {
            disarmEnterGuard()
            return
          }

          // IME composition (including Safari/legacy keyCode 229 & post-compositionend grace): always pass through.
          if (
            e.isComposing ||
            e.keyCode === 229 ||
            inputEl.hasAttribute('data-composer-composing') ||
            enterGuard.composing ||
            Date.now() < enterGuard.composingUntil
          ) {
            disarmEnterGuard()
            return
          }

          // Open slash/mention trigger menu with a highlighted option: let Enter pick the menu item.
          if (card.querySelector('[data-trigger-menu] [role="option"][aria-selected="true"]')) {
            disarmEnterGuard()
            return
          }

          // If dsh-wish-specializer is actively holding/optimizing/reviewing a prompt, pass Enter through
          // so its own "double-Enter to skip optimization" works seamlessly!
          if (document.querySelector('[data-po06="intercept"][data-po06-closing="0"]')) {
            disarmEnterGuard()
            return
          }

          const cardEntry = enterGuard.cards.get(card)
          const inp = cardEntry?.getInputState?.() ?? null
          const hasDraftText =
            (typeof inp?.draft === 'string' ? inp.draft.trim() !== '' : false) ||
            (inputEl.textContent ?? '').trim() !== ''
          const hasAttachments = Array.isArray(inp?.attachmentIds) && inp.attachmentIds.length > 0
          const hasQuotes = Array.isArray(inp?.quotes) && inp.quotes.length > 0
          const phase = inp?.phase ?? 'idle'
          if (
            (!hasDraftText && !hasAttachments && !hasQuotes) ||
            phase === 'adjudicating' ||
            phase === 'submitting' ||
            phase === 'sending'
          ) {
            disarmEnterGuard()
            return
          }

          // Held-down Enter repeat must never count as a second press.
          if (e.repeat) {
            e.preventDefault()
            e.stopPropagation()
            e.stopImmediatePropagation()
            return
          }

          if (enterGuard.armedCard !== card) {
            // 1st Enter: absorb cleanly BEFORE dsh-wish-specializer and Lexical see it;
            // show non-blocking hint and keep focus & caret completely untouched!
            e.preventDefault()
            e.stopPropagation()
            e.stopImmediatePropagation()
            enterGuard.armedCard = card
            store.update({ armedEnter: true })
            if (enterGuard.timer) clearTimeout(enterGuard.timer)
            enterGuard.timer = setTimeout(() => {
              enterGuard.armedCard = null
              enterGuard.timer = null
              store.update((s) => (s.armedEnter ? { ...s, armedEnter: false } : s))
            }, prefs.doubleEnterWindowMs)
            return
          }

          // 2nd Enter within window: disarm and let native event flow to dsh-wish-specializer / Lexical!
          disarmEnterGuard()
        }

        window.addEventListener('keydown', onWinKeyDownCapture, true)
        window.addEventListener('compositionstart', onWinCompositionStart, true)
        window.addEventListener('compositionend', onWinCompositionEnd, true)
        window.addEventListener('beforeinput', onWinDisarmInput, true)
        window.addEventListener('input', onWinDisarmInput, true)
        window.addEventListener('paste', onWinDisarmInput, true)
        window.addEventListener('focusout', onWinDisarmInput, true)
        window.addEventListener('click', onWinButtonClick, true)

        ctx.effect(
          () => () => {
            window.removeEventListener('keydown', onWinKeyDownCapture, true)
            window.removeEventListener('compositionstart', onWinCompositionStart, true)
            window.removeEventListener('compositionend', onWinCompositionEnd, true)
            window.removeEventListener('beforeinput', onWinDisarmInput, true)
            window.removeEventListener('input', onWinDisarmInput, true)
            window.removeEventListener('paste', onWinDisarmInput, true)
            window.removeEventListener('focusout', onWinDisarmInput, true)
            window.removeEventListener('click', onWinButtonClick, true)
            disarmEnterGuard()
          },
          `${PACKAGE_NAME}: global double-enter listener`,
        )
      }

      // ---------------------------------------------------------------------
      // Slot 5: conversation.input.overlay
      //   - Binds composer card + InputState to the global Double-Enter guard
      //   - Renders the non-blocking floating pill right above the composer card
      //   - Syncs `data-dsh-chat-enhance-side` attribute for tidy side-branch header
      // ---------------------------------------------------------------------

      function DoubleEnterOverlay({ sessionId, useInput }) {
        const anchorRef = useRef(null)
        const cardRef = useRef(null)
        const pluginState = usePluginState()
        const inputState = typeof useInput === 'function' ? useInput((s) => s) : null
        const inputStateRef = useRef(inputState)
        inputStateRef.current = inputState

        // Keep root document attribute synced for clean side-branch header chrome
        const isManagedSide = Boolean(sessionId && pluginState.sessions[sessionId]?.isManagedSide)
        useEffect(() => {
          if (typeof document === 'undefined') return
          if (isManagedSide) {
            document.documentElement.dataset.dshChatEnhanceSide = '1'
          } else {
            delete document.documentElement.dataset.dshChatEnhanceSide
          }
          return () => {
            delete document.documentElement.dataset.dshChatEnhanceSide
          }
        }, [isManagedSide])

        useEffect(() => {
          if (sessionId) scheduleRefresh(sessionId, 60)
          disarmEnterGuard()
        }, [sessionId])

        useLayoutEffect(() => {
          const anchor = anchorRef.current
          if (!anchor) return
          const card = anchor.closest('[data-composer-card]') ?? anchor.parentElement?.parentElement
          if (!card) return
          cardRef.current = card
          enterGuard.cards.set(card, { getInputState: () => inputStateRef.current })
          return () => {
            if (enterGuard.armedCard === card) disarmEnterGuard()
            enterGuard.cards.delete(card)
            cardRef.current = null
          }
        }, [sessionId])

        const showHint = Boolean(pluginState.armedEnter && cardRef.current && enterGuard.armedCard === cardRef.current)

        return h(
          Fragment,
          null,
          h('span', { ref: anchorRef, style: { display: 'none' } }),
          showHint
            ? h('div', { className: 'dsh-ce-enter-hint', role: 'status', 'aria-live': 'polite' }, tr('doubleEnterHint'))
            : null,
        )
      }

      // ---------------------------------------------------------------------
      // Slot 6: settings.general.group.interaction.item
      // ---------------------------------------------------------------------

      function InteractionSettingsRows() {
        const { prefs } = usePluginState()
        const SwitchComp = Primitives?.Switch

        const renderSwitch = (checked, onChange, label) => {
          if (SwitchComp) {
            return h(SwitchComp, { checked, onChange, label })
          }
          return h(
            'button',
            {
              type: 'button',
              role: 'switch',
              'aria-checked': checked,
              'aria-label': label,
              className: 'dsh-ce-fallback-switch',
              onClick: () => onChange(!checked),
            },
            h('span', { className: 'dsh-ce-fallback-thumb' }),
          )
        }

        return h(
          Fragment,
          null,
          h(
            'div',
            { className: 'dsh-ce-settings-row' },
            h(
              'div',
              { className: 'dsh-ce-settings-text' },
              h('div', { className: 'dsh-ce-settings-title' }, tr('settingsDoubleEnterTitle')),
              h('div', { className: 'dsh-ce-settings-desc' }, tr('settingsDoubleEnterDesc')),
            ),
            renderSwitch(
              prefs.doubleEnterToSend,
              (next) => store.setPref('doubleEnterToSend', next),
              tr('settingsDoubleEnterTitle'),
            ),
          ),
          h(
            'div',
            { className: 'dsh-ce-settings-row' },
            h(
              'div',
              { className: 'dsh-ce-settings-text' },
              h('div', { className: 'dsh-ce-settings-title' }, tr('settingsContinueModeTitle')),
              h('div', { className: 'dsh-ce-settings-desc' }, tr('settingsContinueModeDesc')),
            ),
            h(
              'select',
              {
                className: 'dsh-ce-settings-select',
                value: prefs.continueMode,
                'aria-label': tr('settingsContinueModeTitle'),
                onChange: (e) => store.setPref('continueMode', e.target.value === 'visible' ? 'visible' : 'auto'),
              },
              h('option', { value: 'auto' }, tr('settingsContinueModeAuto')),
              h('option', { value: 'visible' }, tr('settingsContinueModeVisible')),
            ),
          ),
        )
      }

      // ---------------------------------------------------------------------
      // Slot 7: shell.overlay (Toast + Missing-Attachments Modal)
      // ---------------------------------------------------------------------

      function GlobalOverlays() {
        const { toast, modal } = usePluginState()
        return h(
          Fragment,
          null,
          toast ? h('div', { className: 'dsh-ce-toast', role: 'status', 'data-level': toast.level }, toast.text) : null,
          modal
            ? h(
                'div',
                { className: 'dsh-ce-modal-backdrop', role: 'dialog', 'aria-modal': 'true' },
                h(
                  'div',
                  { className: 'dsh-ce-modal-card' },
                  h('h3', { style: { margin: '0 0 8px', fontSize: '15px', fontWeight: 600 } }, modal.title),
                  h(
                    'p',
                    { style: { margin: '0 0 10px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, #888)' } },
                    modal.body,
                  ),
                  Array.isArray(modal.items) && modal.items.length > 0
                    ? h(
                        'ul',
                        { style: { margin: '0 0 14px', paddingLeft: '18px', fontSize: '12.5px' } },
                        modal.items.map((item, idx) => h('li', { key: idx }, item)),
                      )
                    : null,
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                    h('button', { type: 'button', className: 'dsh-ce-pill-secondary', onClick: modal.onCancel }, tr('cancel')),
                    h('button', { type: 'button', className: 'dsh-ce-pill-primary', onClick: modal.onConfirm }, modal.confirmLabel),
                  ),
                ),
              )
            : null,
        )
      }

      // ---------------------------------------------------------------------
      // Register all official DSH 0.4.x UI slots
      // ---------------------------------------------------------------------

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.user-actions', () =>
            ctx.slots.register(
              { name: 'conversation.chat.user-actions', id: `${PACKAGE_NAME}.user`, order: 10, locale: NS },
              UserActions,
            ),
          ),
        `${PACKAGE_NAME}: user-actions`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.assistant-actions', () =>
            ctx.slots.register(
              { name: 'conversation.chat.assistant-actions', id: `${PACKAGE_NAME}.assistant`, order: 10, locale: NS },
              AssistantActions,
            ),
          ),
        `${PACKAGE_NAME}: assistant-actions`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.turnTail', () =>
            ctx.slots.register(
              { name: 'conversation.chat.turnTail', id: `${PACKAGE_NAME}.turnTail`, order: 90, locale: NS },
              TurnTailEnhance,
            ),
          ),
        `${PACKAGE_NAME}: turnTail`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register(
              { name: 'conversation.input.right', id: `${PACKAGE_NAME}.sendOnly`, order: 90, locale: NS },
              SendOnlyControl,
            ),
          ),
        `${PACKAGE_NAME}: sendOnly`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.overlay', () =>
            ctx.slots.register(
              { name: 'conversation.input.overlay', id: `${PACKAGE_NAME}.doubleEnter`, order: 90, locale: NS },
              DoubleEnterOverlay,
            ),
          ),
        `${PACKAGE_NAME}: doubleEnter`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('settings.general.group.interaction.item', () =>
            ctx.slots.register(
              { name: 'settings.general.group.interaction.item', id: `${PACKAGE_NAME}.settings`, order: 25, locale: NS },
              InteractionSettingsRows,
            ),
          ),
        `${PACKAGE_NAME}: interaction settings`,
      )

      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: `${PACKAGE_NAME}.overlays`, order: 850, locale: NS },
              GlobalOverlays,
            ),
          ),
        `${PACKAGE_NAME}: overlays`,
      )

      // Lightweight diagnostic handle for DevTools live verification
      if (typeof window !== 'undefined') {
        window.__DSH_CHAT_ENHANCE__ = {
          version: '0.2.0',
          ping: () => callHost('ping'),
          refresh: (sessionId) => refreshSessionState(sessionId, { force: true }),
          getSnapshot: () => store.getSnapshot(),
          setPref: (k, v) => store.setPref(k, v),
        }
        ctx.effect(
          () => () => {
            if (window.__DSH_CHAT_ENHANCE__) delete window.__DSH_CHAT_ENHANCE__
          },
          `${PACKAGE_NAME}: debug handle`,
        )
      }
    }

    return { inject: ['slots'], apply }
  },
})
