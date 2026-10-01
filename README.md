# dsh-chat-enhance

English | [中文](README.zh.md)

A [DSH](https://github.com/deepseek-ai/deepseek-harness) plugin that puts
**edit / resend / branch / version-switch / continue / send-without-sending**
on every message in the transcript — and keeps every edit as a **real forked
session** instead of overwriting the log.

> **Status: 0.1.0, early.** The plugin is complete and unit-tested, but it has
> been exercised end to end on exactly one deployment (DSH 0.2.0-rc.2, Windows,
> the `desktop` profile). See [Compatibility](#compatibility) and
> [Known limitations](#known-limitations).

---

## What it does

Under every **user message**:

| Action | What happens |
|---|---|
| **Edit** | Rewrite the message in place. Confirming forks a session from just before it and opens the new branch with your text in the composer — **nothing is sent** until you press send. |
| **Resend** | Fork from just before this message, reopen it as a fresh user turn, and send it. Attached images are re-attached. |
| **Branch** | Fork at this message, inclusive, and open the new session. |
| **Add a reply** | Insert an assistant message that the model never wrote, then edit it. See the [warning](#the-fake-reply-warning). |
| **Version switch** `‹2/3›` | Move between the real sessions forked from the same point. Appears only when a fork point has more than one. |

On every **answered turn**:

| Action | What happens |
|---|---|
| **Resend** | Same as above, using the user message that started the turn. |
| **Continue** | Only after a truncated (`max-tokens`) or stopped (`aborted`) answer: sends a visible `Continue` instruction so the model keeps writing. Never shown for a finished turn. |
| **Version switch** | As above. |

Beside the composer's send button:

| Action | What happens |
|---|---|
| **Send only** | Writes the composer text into the history as a user message **without asking the model**, then clears the composer. |

The transcript's own copy, branch, and like/dislike controls are untouched.

---

## The one guarantee

**This plugin never modifies, replaces, or deletes existing history.**

Every operation that changes the conversation goes through DSH's own
`sessions.fork()`, which produces a *new, real session* and leaves the old one
byte-for-byte intact. The version switcher is how you move between them, and
because it switches the session you are actually looking at, the next request
really does use the other branch's context. Nothing here writes
`surfaceOp: "replace"`, so no message is ever shadowed or hidden.

Consequences worth knowing:

* Branching is cheap but not free: each fork is a session, and sessions appear in
  the sidebar. The plugin does not (yet) collapse siblings — see
  [Known limitations](#known-limitations).
* The version ledger (`<DSH_HOME>/plugin-data/dsh-chat-enhance/versions.json`)
  only remembers forks **this plugin** made. Lose it and `‹x/n›` degrades to
  "1 of 1"; nothing else changes, and no conversation is stored in it.

---

## Install

Requires DSH 0.2.x. Install it as a profile bundle so it can be toggled from
**Settings → Plugins**:

```
plugin_manager install_bundle  <this directory or a git URL>
```

or, from the command line, `dsh plugin add <spec>` in your profile.

To uninstall: remove the dependency and the entry from the profile's
`dsh.profile.bundles`, then delete
`<DSH_HOME>/plugin-data/dsh-chat-enhance/`. That is the whole state this plugin
owns.

### What is in the box

| Path | Role |
|---|---|
| `lib/index.js` | Host half: the private `/chat-enhance` RPC channel, and the two appends. |
| `lib/client.js` | Browser half: slots, the user-row action bar, the version control. |
| `lib/events.js` | Pure builders for the two events this plugin appends. |
| `lib/versions.js` | Pure rules for the version ledger (family / anchor / sibling). |
| `lib/ledger.js` | Where the ledger file lives, and how it is read and written. |
| `cordis.patch.yml` | The one Loader row this bundle contributes. |
| `test/` | 51 unit and integration tests. **All fixtures are synthetic.** |
| `tools/verify-repo-boundary.mjs` | The check described below. |

```bash
npm test                 # node --test test/*.test.mjs
npm run verify-boundary  # what would this repository publish?
```

---

## Repository boundary

This repository is meant to be public, so what is **not** in it is as deliberate
as what is. `.gitignore` states the rules with reasons; this is the summary.

**Published:** source, tests, the boundary checker, the two READMEs, the licence.

**Kept local, and why:**

| Kept out | Reason |
|---|---|
| `DESIGN.md`, `docs/` | Written on one machine, so they quote its directory layout and real session ids. |
| Session logs (`*.jsonl`, `*.jsonl.zstd`, `sessions/`, `fixtures/`, `samples/`) | **A DSH session log is a private transcript.** It contains whatever the user typed and pasted, and image attachments are their files by content hash. None of it is ours to publish. |
| `test/fixtures/real/` | The place a transcript would be copied to. The whole directory pattern is blocked so a well-meant "small sample" cannot slip in. |
| `<DSH_HOME>/plugin-data/dsh-chat-enhance/`, `versions.json` | Runtime state. Rebuildable from the session list, and it names the author's sessions. |
| `node_modules/`, lockfiles, `dist/`, `coverage/` | Reproducible from `package.json`; noise in a diff. |
| A second lockfile | DSH installs bundles with pnpm. An npm-authored lockfile here would only describe a different resolver. |
| `.credentials*`, `.env*`, `*.pem`, `*.key` | Never, under any circumstance. DSH's own credentials file is at `<DSH_HOME>/.credentials.yaml`; the pattern is blocked even if a clone ever lands beside it. |
| `*.bak-*`, `cordis.patch.yml.bak-*` | Profile backups produced while installing. They quote local absolute paths. |

Every fixture under `test/` was written by hand for this repository. If you add
one, keep it synthetic.

### The checker

`npm run verify-boundary` reads **the tracked set** — not the working tree — and
fails on:

1. machine-specific absolute paths (a drive-rooted user profile directory, the
   author's user name, a DSH installation directory);
2. credential-shaped text;
3. anything that looks like a session transcript (a real event envelope, a
   `session-<uuid>` id, a `sha256:` attachment id) — the rule this repository
   cares about most;
4. runtime state and build output that should never be committed;
5. files larger than 2 MiB.

Run it before every push. A green run is the evidence that `.gitignore` is
complete; a red one names the file and the line.

---

## The fake reply warning

**"Add a reply" writes a message the model did not produce into the session log,
attributed to the model.**

This is deliberate — it is the only way to repair a wrong answer without
discarding the conversation, and it is exactly what the feature is for. Be clear
about what it means:

* The message is stored with `source.kind: "model"` and the session's own
  provider/model, because that is the only shape DSH will load back. It is not
  marked as a forgery anywhere in the log.
* **The model will treat it as its own past words** on every later turn in that
  branch, exactly as if it had said it. That is the point, and it is also the
  risk.
* The provider/model pair is read from the session's last `request/header`, never
  invented. A session that has not sent a request yet refuses, with a reason.

If what you want is to *correct* an answer rather than plant one, use **Edit** or
**Resend** instead: those fork and let the model speak for itself.

**"Send only"** has a milder version of the same caveat: it writes a
`source.kind: "user"` message, so it renders as *your* bubble and the model reads
it as something you said as soon as the next turn runs. It is not sent at the
moment you click.

---

## Compatibility

Verified against DSH `0.2.0-rc.2` on Windows 11, profile `desktop`.

The plugin depends on DSH internals that are public but not frozen:

| Depended on | Risk if it changes |
|---|---|
| `conversation.chat.assistant-actions`, `conversation.input.dock`, `conversation.input.right` slots | The assistant strip and the send-only button disappear; the rest keeps working. |
| `data-chat-anchor-key` / `data-chat-flow-kind` on transcript rows | The user-row action bar stops appearing. **It hides itself rather than misbehaving** — this is the one place the plugin touches the DOM, and it never guesses which message a row is. |
| `Session#append`, `ctx.sessions.get/flush/list`, `ctx.connection.rpc.handle` | The Host half goes quiet; a capability probe then removes the two Host-backed buttons. |
| `sessions.fork({ atSeq })` cutting at the *first `turn/end` at or after* the anchor | The fork anchor rule. This is why the plugin anchors on the **previous** turn's end, not on the message's own sequence — see the comment in `lib/client.js`. |

Everything that can fail is designed to fail *quietly and partially*: a missing
capability removes a button, never the transcript.

---

## Known limitations

* **Siblings are not collapsed in the sidebar.** DSH deliberately does not
  project session lineage into the sidebar, and hiding rows inside its
  virtualised list risks scroll and keyboard behaviour. The design note proposes
  a collapse control; it is not implemented.
* **The first message of a session cannot be resent or edited**, because there is
  no completed turn before it to fork from. The plugin says so instead of doing
  something surprising.
* **A turn not started by a user message cannot be resent** (a goal round, a pure
  tool continuation). Resend is disabled with a reason.
* **Steering messages are not replayed.** If a turn was steered mid-flight,
  resending replays only its triggering user message; the steering stays in the
  original branch.
* **Only text, and already-staged files, can be appended by "send only".** An
  image cannot: a stored image block must reference an attachment the admission
  path created, and hand-building one would reference an attachment that does not
  exist. Resending an existing message *does* re-attach its images.
* **The version ledger is a cache.** Delete it and `‹x/n›` forgets; the sessions
  themselves are unaffected.
* **No settings page.** The plugin has no configuration; its only tunables are
  the two safety bounds in `lib/events.js`.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| No buttons under user messages | The transcript row could not be matched to a message. Check the browser console for `dsh-chat-enhance`; the plugin hides the bar rather than acting on the wrong row. |
| "Host half is not ready" | The `/chat-enhance` channel is not registered — reinstall the bundle, or check that another plugin has not failed and taken the composition down with it. |
| `‹x/n›` never appears | The ledger is empty for that fork point: either no fork has been made from it, or `versions.json` was deleted. |
| Version switch shows `1/1` after manual forking | Forks made outside this plugin (the transcript's own branch button, `dsh-message-rewind`, …) are not recorded, so they are not counted. |
| Session fails to load after an append | Should be impossible: every payload is validated against DSH's load-time rules before it is written (`lib/events.js`), and the tests cover the shapes. If it happens, the ledger can be deleted and the affected event found by its `dsh-chat-enhance-` id prefix. |

---

## Licence

MIT. See [LICENSE](LICENSE).
