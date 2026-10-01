#!/usr/bin/env node
/**
 * Copy this working tree into a DSH profile's installed copy of the package.
 *
 * Why this exists
 * ---------------
 * `plugin_manager install_bundle` runs `pnpm add <file:...>`, and pnpm installs a
 * directory dependency as a tree of **hard links** into the profile's
 * `node_modules`. A hard link shares an inode, so a plain in-place edit of the
 * source reaches the installed file — but almost nothing writes in place. An
 * editor, a formatter, or a script that writes a temporary file and renames it
 * over the original **replaces the inode**, and from that moment the two copies
 * are unrelated: the source moves on, the profile keeps serving the old build,
 * and nothing anywhere reports a problem.
 *
 * The symptom is not an error. It is the UI quietly not changing.
 *
 * So after editing this plugin, run this script — or reinstall the bundle — and
 * only then expect the profile to reflect the source.
 *
 * What it does not do
 * -------------------
 * It does not reload anything. The browser half is picked up by DSH's own client
 * HMR within about half a second of the file's mtime changing; the Host half is
 * loaded through Node's ES module cache, which is keyed by resolved URL, so a
 * changed file on disk is still the *old* module until DSH restarts. This script
 * prints that distinction rather than pretending a restart is unnecessary.
 *
 * Usage:
 *   node tools/sync-profile.mjs <profile-directory> [--dry-run] [--quiet]
 *
 * Example:
 *   node tools/sync-profile.mjs "$DSH_HOME/profiles/desktop"
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package name, which is also the directory name under the profile. */
const PACKAGE_NAME = 'dsh-chat-enhance';

/**
 * @param message - what to tell the operator
 */
function fail(message) {
  console.error(`sync-profile: ${message}`);
  process.exitCode = 1;
}

/**
 * @param path - file to digest
 * @returns its SHA-256, hex
 */
function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Copy one file or directory tree.
 *
 * @param from - source path
 * @param to - destination path
 * @param dryRun - report without writing
 * @returns the files copied, as paths relative to the package root
 */
function copy(from, to, dryRun) {
  if (statSync(from).isDirectory()) {
    let copied = [];
    for (const entry of readdirSync(from)) copied = copied.concat(copy(join(from, entry), join(to, entry), dryRun));
    return copied;
  }
  if (!dryRun) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  return [to];
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const quiet = args.includes('--quiet');
  const positional = args.filter((argument) => !argument.startsWith('--'));
  if (positional.length !== 1) {
    fail('expected exactly one argument: the profile directory (for example <DSH_HOME>/profiles/desktop)');
    return;
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const profile = resolve(positional[0]);
  const target = join(profile, 'node_modules', PACKAGE_NAME);
  if (!existsSync(join(profile, 'package.json'))) {
    fail(`${profile} does not look like a profile directory (no package.json)`);
    return;
  }
  if (!existsSync(target)) {
    fail(`${PACKAGE_NAME} is not installed in ${profile} — install it first with plugin_manager install_bundle`);
    return;
  }

  // Copy exactly what `install_bundle` would pack, so the two agree. Reading the
  // list from package.json rather than hard-coding it is what keeps that true
  // when the file list changes.
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const entries = Array.isArray(manifest.files) ? manifest.files : ['lib'];
  const written = [];
  for (const entry of entries) {
    const from = join(root, entry);
    if (!existsSync(from)) continue;
    written.push(...copy(from, join(target, entry), dryRun));
  }

  // Compare rather than assume: the whole point of this script is that a silent
  // divergence is the failure mode, so it reports one instead of trusting itself.
  // Every copied path is checked, not just `lib`, because "the installed copy
  // matches" is the claim being made.
  const packageFiles = [];
  const collect = (directory) => {
    if (!existsSync(directory)) return;
    if (!statSync(directory).isDirectory()) {
      packageFiles.push(directory);
      return;
    }
    for (const entry of readdirSync(directory)) collect(join(directory, entry));
  };
  for (const entry of entries) collect(join(target, entry));

  const differing = [];
  for (const installed of packageFiles) {
    const relative = installed.slice(target.length + 1);
    const source = join(root, relative);
    if (!existsSync(source)) continue;
    if (digest(installed) !== digest(source)) differing.push(relative);
  }

  if (!quiet) {
    console.log(`sync-profile: ${dryRun ? 'would copy' : 'copied'} ${written.length} path(s) into ${target}`);
    if (differing.length > 0) {
      console.error(`sync-profile: ${differing.length} file(s) still differ after the copy:`);
      for (const relative of differing) console.error(`  ${relative}`);
      process.exitCode = 1;
      return;
    }
    console.log('sync-profile: the installed copy now matches the working tree.');
    console.log('  browser half: reloads on its own, no action needed');
    console.log('  Host half:    needs a DSH restart — Node caches ES modules by resolved URL');
  }
}

main();
