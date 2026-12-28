# dsh-chat-enhance

[简体中文](./README.md) | English

A Host + Client chat enhancement plugin for **DeepSeek Harness (DSH) `0.4.0-rc.1+`**, built on official DSH UI slots and session APIs.

## Features

1. **Edit Messages (User & AI)**: Inline editor (`Enter` saves, `Shift+Enter` inserts newline, `Esc` cancels). Saving never auto-sends and creates a hidden non-destructive variant branch while preserving attachments and tool steps.
2. **Resend (User & AI, Multimodal)**: Replays the target user message (or the triggering user message of an AI turn, excluding the AI reply) with images and files preserved.
3. **Version Tree Switching (`< x / n >`)**: Multi-level nested branch switching with `origin: 'side'` variants completely hidden from the sidebar and cascade-deleted with their root session.
4. **Continue Generating**: Right-aligned pill button on the latest interrupted turn (`error`, `aborted`, `max-tokens`, `interrupted`), using seamless empty-retry or non-bubble trigger continuation (with optional visible `"Continue"` mode in Settings).
5. **Add Fake AI Reply (`+` on User messages)**: Insert a fabricated assistant turn directly beneath any tail or mid-history user message.
6. **Send to History Only**: Circular button between the microphone and Send controls that appends draft text/attachments as a user bubble without triggering the model.
7. **User-Area Branch**: Creates a normal visible independent session at any user message.
8. **Double-Enter Anti-Accidental-Send**: Requires two consecutive plain `Enter` presses in DSH's main composer to send; the first press shows a non-blocking hint without interrupting typing (`Shift+Enter`, `Ctrl/Cmd+Enter`, IME, and `/` / `@` menus pass through). Toggleable under **Settings → General → Interaction**.

## Tests

```bash
npm test
```

## Legacy Archive

The legacy DSH `0.2.0-rc.2` implementation is preserved on branch `archive/v1-dsh-0.2` (tag `v1-dsh-0.2-archive`).
