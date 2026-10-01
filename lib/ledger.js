/**
 * The version ledger's durable home.
 *
 * The ledger itself — which sessions are versions of the same message — is pure
 * data with pure rules, and lives in `versions.js`. This module is the thin,
 * injection-friendly edge around it: where the file goes, how it is read back,
 * and how a write is made atomic. Keeping the two apart is what lets the rules
 * be tested without touching a filesystem, and this file be tested without
 * knowing anything about sessions.
 *
 * The file is a cache, never the source of truth. Every entry is a session id
 * that DSH itself can enumerate, so a lost, truncated, or hand-edited file
 * degrades the version switcher and nothing else; no conversation is stored
 * here.
 *
 * @module dsh-chat-enhance/ledger
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { emptyLedger, normalizeLedger, recordFork } from './versions.js';

/** Package id, used for the data directory name. */
const PLUGIN_ID = 'dsh-chat-enhance';

/**
 * Resolve the DSH home directory without importing any DSH package.
 *
 * `DSH_HOME` is authoritative when set. `DSH_PROFILE_DIR` is the documented
 * `<home>/profiles/<profile>` layout, so its grandparent is the home. Falling
 * back to `~/.dsh` matches DSH's own default and keeps this plugin working in a
 * deployment that exports neither variable.
 *
 * @param env - environment to inspect
 * @returns an absolute directory
 */
export function resolveDshHome(env = process.env) {
  if (typeof env['DSH_HOME'] === 'string' && env['DSH_HOME'] !== '') return env['DSH_HOME'];
  if (typeof env['DSH_PROFILE_DIR'] === 'string' && env['DSH_PROFILE_DIR'] !== '') {
    return dirname(dirname(env['DSH_PROFILE_DIR']));
  }
  return join(homedir(), '.dsh');
}

/**
 * The ledger file this plugin owns.
 *
 * Derived from the DSH home rather than from the package directory: the package
 * may be read-only, shared between profiles, or replaced on upgrade, and runtime
 * state does not belong inside it.
 *
 * @param env - environment to inspect
 * @returns an absolute file path
 */
export function ledgerFilePath(env = process.env) {
  const override = env['DSH_CHAT_ENHANCE_LEDGER'];
  if (typeof override === 'string' && override !== '') return override;
  return join(resolveDshHome(env), 'plugin-data', PLUGIN_ID, 'versions.json');
}

/**
 * A ledger held in memory and mirrored to one JSON file.
 *
 * Writes are serialized through a single promise chain and land via a temporary
 * file plus a rename, so a crash mid-write leaves either the previous file or the
 * new one — never a half-written document that would fail to parse on the next
 * start. A failed write is reported and dropped rather than retried forever: the
 * ledger is a cache, and losing a write costs a version-switcher entry, not data.
 */
export class LedgerStore {
  /** Absolute path of the JSON file. */
  path;

  /** Current ledger value; always a normalized ledger. */
  value = emptyLedger();

  /** Tail of the write chain, so writes never interleave. */
  tail = Promise.resolve();

  /** Whether a load has completed, so a concurrent record cannot be lost. */
  loaded = false;

  /**
   * @param options - store configuration
   * @param options.path - file to read and write
   * @param options.log - optional logger
   */
  constructor({ path, log }) {
    this.path = path;
    this.log = log;
  }

  /**
   * Read the file into memory.
   *
   * A missing file is a normal first run. A corrupt one is reported and replaced
   * with an empty ledger rather than left in place, because continuing with the
   * unreadable file would make every later write fail too.
   *
   * @returns the loaded ledger
   */
  async load() {
    try {
      const text = await readFile(this.path, 'utf8');
      this.value = normalizeLedger(JSON.parse(text));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log?.warn?.(`dsh-chat-enhance: ignoring an unreadable version ledger at ${this.path}: ${error?.message ?? error}`);
      }
      this.value = emptyLedger();
    }
    this.loaded = true;
    return this.value;
  }

  /**
   * Record one fork and persist the result.
   *
   * @param fork - the fork that happened
   * @param fork.familyRoot - root session id of the family
   * @param fork.anchorSeq - sequence the fork was cut at
   * @param fork.childId - the new session id
   * @returns the updated ledger
   */
  async record(fork) {
    this.value = recordFork(this.value, fork);
    await this.flush();
    return this.value;
  }

  /**
   * Replace the in-memory ledger and persist it.
   *
   * @param value - candidate ledger
   * @returns the normalized value that was stored
   */
  async replace(value) {
    this.value = normalizeLedger(value);
    await this.flush();
    return this.value;
  }

  /**
   * Wait for the current write chain to settle.
   *
   * @returns when the last scheduled write has finished
   */
  async flush() {
    const snapshot = this.value;
    const write = this.tail.then(() => this.write(snapshot));
    this.tail = write.then(
      () => undefined,
      () => undefined,
    );
    await write;
  }

  /**
   * Write one ledger document atomically.
   *
   * @param value - ledger document to serialize
   */
  async write(value) {
    const temporary = `${this.path}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await rename(temporary, this.path);
    } catch (error) {
      this.log?.warn?.(`dsh-chat-enhance: could not persist the version ledger: ${error?.message ?? error}`);
    }
  }
}
