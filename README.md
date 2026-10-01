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

Every button is an icon with a tooltip, in the same 16px `currentColor` style as
the transcript's own controls.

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
| **Edit** | Rewrite the answer. Forks from before the turn, rebuilds the turn in the new branch from the original user message plus your rewritten answer, and **never asks the model**. |
| **Resend** | Same as above, using the user message that started the turn. |
| **Continue** | Only after a truncated (`max-tokens`) or stopped (`aborted`) answer: sends a visible `Continue` instruction so the model keeps writing. Never shown for a finished turn. |
| **Version switch** | As above. |

Beside the composer's send button:

| Action | What happens |
|---|---|
| **Send only** | Writes the composer text into the history as a user message **without asking the model**, then clears the composer. |

The transcript's own copy, branch, and like/dislike controls are untouched.

---

## The sidebar keeps one entry per fork

Forking normally adds a row to the sidebar, and a conversation you edit five
times becomes six rows. This plugin hides its own forks instead: **the session
you are in stays visible, and its siblings are archived** — DSH's own mechanism,
the one its "Archive session" menu item uses, so nothing here touches the
sidebar's rendering and its virtualised list never sees a row vanish underneath
it.

Switching versions moves which sibling is visible. The **family root is
deliberately never hidden**: it is your own session rather than a fork this
plugin made, and keeping it visible means every hidden child stays reachable from
the version switcher.

Two things follow:

* The hidden sessions are also gone from search and from the workspace grouping,
  because that is what archiving means in DSH.
* **Removing or reloading the plugin unarchives everything it hid**, so
  uninstalling gives the rows back rather than stranding them.

If you would rather see the root hidden too, that is one constant —
`HIDE_ROOT` in `lib/client.js` — and the trade-off is real: with the root hidden
too, a family with every sibling archived would have no visible entry at all.

---

## Icon provenance

The action bar uses two kinds of glyph, and they are not in the same legal
position:

| Glyph | Source |
|---|---|
| Edit, resend, chevrons | The SVG paths DeepSeek's own chat page renders. Copied verbatim into `lib/client.js` so the bar reads as part of the product rather than as a bolt-on. |
| Branch | **DSH's own** `IconBranchOutline16`, imported at runtime from `@deepseek-ai/dsh-client-ui-primitives` — the same component the transcript's built-in branch button draws, so it cannot drift from it. |
| Plus, send-only, continue | Drawn for this repository, because the official set has no equivalent. Round-capped strokes at the same 1.5 weight, so the two idioms look alike at 16px. |

**If you fork this repository, read this paragraph.** The two official glyphs are
reproduced here on the understanding that they are simple UI icons from a
publicly served interface, and this plugin is an unofficial companion to that
product rather than a redistribution of it. No licence text ships with them. If
that is not a footing you are comfortable with, delete the four `filled(...)`
constants and use DSH's own `IconEditOutline16` / `IconRefreshOutline16` /
`IconChevronLeftOutline14` / `IconChevronRightOutline14` instead — every call
site already takes a component, so it is a four-line change and the hand-drawn
glyphs stay as they are.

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
| `tools/sync-profile.mjs` | Copies the working tree into a profile's installed copy, and fails if the two still differ. See [Working on this plugin](#working-on-this-plugin). |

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

## Working on this plugin

`plugin_manager install_bundle` installs a directory dependency as a tree of
**hard links**. A hard link shares an inode, so a plain in-place edit of the
source reaches the installed copy — but nearly every tool that writes a file (an
editor, a formatter, a script doing write-temp-then-rename) **replaces the
inode**. From that moment the two copies are unrelated: the source moves on, the
profile keeps serving the old build, and nothing anywhere reports a problem. The
symptom is not an error — it is the UI quietly not changing.

So after editing, put the working tree back in step:

```bash
node tools/sync-profile.mjs "$DSH_HOME/profiles/<profile>"
```

It copies exactly the paths `package.json` lists under `files`, re-reads them
afterwards, and fails if anything still differs. Then:

* the **browser half** is picked up by DSH's own client HMR about half a second
  after the installed file's mtime changes — no restart, no page refresh;
* the **Host half** needs a DSH restart, because Node caches ES modules by
  resolved URL and the loader never re-evaluates one it has already imported. A
  module first loaded during a *failed* activation stays cached as that failure,
  which is why fixing the Host half always costs one restart.

---

## Compatibility

Verified against DSH `0.2.0-rc.2` on Windows 11, profile `desktop`.

The plugin depends on DSH internals that are public but not frozen:

| Depended on | Risk if it changes |
|---|---|
| `conversation.chat.assistant-actions`, `conversation.input.dock`, `conversation.input.right` slots | The assistant strip and the send-only button disappear; the rest keeps working. |
| `data-chat-anchor-key` / `data-chat-flow-kind` on transcript rows | The user-row action bar stops appearing. **It hides itself rather than misbehaving** — this is the one place the plugin touches the DOM, and it never guesses which message a row is. |
| `Session#append`, `ctx.sessions.get/flush/list`, `ctx.webServer.register` | The Host half goes quiet; a capability probe then disables the two Host-backed buttons and says so on hover. |
| `ctx.connection.rpc.handle` | **Not used, and must not be.** It registers its channel on the Connection service's own context, which cannot resolve `webServer`, so it throws `cannot get property "webServer" without inject` even from inside a correctly scoped `ctx.inject` — verified against a live desktop runtime, where a direct `webServer.register` from that same scope succeeded. `lib/channel.js` registers the route itself and speaks the same wire contract. |
| `sessions.fork({ atSeq })` cutting at the *first `turn/end` at or after* the anchor | The fork anchor rule. This is why the plugin anchors on the **previous** turn's end, not on the message's own sequence — see the comment in `lib/client.js`. |
| `workspaces.archiveSession` / `unarchiveSession`, and the sidebar's exclusion of archived sessions | Forked siblings stop being hidden, and the sidebar fills up with them again. Nothing breaks; the plugin's own lifetime still restores anything it archived. |

Everything that can fail is designed to fail *quietly and partially*: a missing
capability removes a button, never the transcript.

---

## Known limitations

* **Hiding relies on DSH's archive set**, which is global and durable — so a
  session hidden this way is also absent from search and from workspace
  grouping. The plugin restores everything it hid when it unloads. If DSH is
  killed while a fork is hidden, that row stays archived until the plugin is next
  loaded **and you visit the family**: the visible root then re-hides its
  siblings and unarchives the one you are in. Nothing is unreachable in the
  meantime, because the family root is never hidden.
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
| A forked session vanished from the sidebar and you want it back | It was archived by this plugin's hiding. Visit the family's root session: its version switcher moves you into any sibling, and doing so unarchives it. Removing the plugin also restores every session it hid. |
| "Send only" is greyed out | The Host half did not answer its capability probe. Open Settings → Plugins and check that `dsh-chat-enhance` activated without an error; the message on hover says the same thing. |
| I edited the code and the UI did not change | The profile's installed copy is stale — see [Working on this plugin](#working-on-this-plugin). Run `node tools/sync-profile.mjs <profile>`, then restart DSH if it was the Host half. |

---

## Licence

MIT. See [LICENSE](LICENSE). The two official icon glyphs are the exception
discussed under [Icon provenance](#icon-provenance).
