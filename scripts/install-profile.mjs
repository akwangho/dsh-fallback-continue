#!/usr/bin/env node
// Install / update dsh-plugin-fallback-continue inside a DSH profile.
//
// Why this exists: a `github:` dependency is pinned to an exact commit in the
// profile's pnpm-lock.yaml. Once a profile has installed an old commit, every
// later `pnpm install` keeps restoring that same old copy — even after the
// repository's main branch (and its bug fixes) moved on. Hand-copying files
// into node_modules looks fixed until the next install overwrites it.
//
// This script updates the lockfile AND verifies the installed copy carries the
// session-format-v4 producer source, so a stale/broken install is loud instead
// of silently failing the next time the retry loop fires.
//
// Usage:
//   node scripts/install-profile.mjs [profile]          # update + verify
//   node scripts/install-profile.mjs [profile] --check  # verify only
//
// `DSH_HOME` overrides ~/.dsh; `PNPM` overrides the pnpm executable.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const profile = args.find((a) => !a.startsWith('-')) || 'desktop'

const dshHome = process.env.DSH_HOME || path.join(homedir(), '.dsh')
const profileDir = path.join(dshHome, 'profiles', profile)
const pkgDir = path.join(profileDir, 'node_modules', 'dsh-plugin-fallback-continue')
const pkgJsonPath = path.join(pkgDir, 'package.json')
const controllerPath = path.join(pkgDir, 'lib', 'controller.js')
const purePath = path.join(pkgDir, 'lib', 'pure.js')

function fail(message) {
  console.error('✖ ' + message)
  process.exit(1)
}

if (!existsSync(path.join(profileDir, 'package.json'))) {
  fail(`DSH profile not found: ${profileDir}`)
}

if (!checkOnly) {
  const pnpm = process.env.PNPM || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
  console.log(`→ pnpm update dsh-plugin-fallback-continue (${profileDir})`)
  const result = spawnSync(pnpm, ['update', 'dsh-plugin-fallback-continue'], {
    cwd: profileDir,
    stdio: 'inherit',
  })
  if (result.error) fail(`could not run ${pnpm}: ${result.error.message}`)
  if (result.status !== 0) fail(`${pnpm} update failed with exit code ${result.status}`)
}

if (!existsSync(pkgJsonPath)) {
  fail(`plugin is not installed under ${pkgDir}`)
}

const installed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
console.log(`installed ${installed.name}@${installed.version}`)

// The exact admission rule DSH's format-v4 codec applies to message sources:
// a nonempty string kind that is not the retired v3 wrapper `{ kind: 'plugin' }`.
const pure = await import(pathToFileURL(purePath).href + '?v=' + Date.now())
const kind = pure.PLUGIN_SOURCE_KIND
if (typeof kind !== 'string' || kind.length === 0 || kind === 'plugin') {
  fail(`${pkgDir}/lib/pure.js has an invalid v4 source kind: ${JSON.stringify(kind)}`)
}
console.log(`v4 message source kind: ${kind}`)

// Belt and braces: the installed controller must not still build the retired
// `{ kind: 'plugin', plugin: '...' }` wrapper that made DSH fail the turn.
const controller = readFileSync(controllerPath, 'utf8')
if (/plugin:\s*['"]dsh-plugin-fallback-continue['"]/.test(controller)) {
  fail('installed controller still writes the retired v3 plugin source wrapper')
}

console.log('✔ install verified — fully quit and reopen DSH to load it')
