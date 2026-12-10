#!/usr/bin/env node
// Refresh the git pins and overrides in server/package.json.
// `npm update` re-resolves those branches into server/package-lock.json.
// `npm install` would keep the commits already locked there.

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const serverDir = path.resolve(__dirname, '..', 'server')
const pkgPath = path.join(serverDir, 'package.json')

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
const names = gitPackageNames(pkg)
if (names.length === 0) {
  console.log('No git dependencies or overrides in server/package.json')
  process.exit(0)
}

console.log(`npm update --package-lock-only ${names.join(' ')}`)
const update = spawnSync('npm', ['update', '--package-lock-only', ...names], {
  cwd: serverDir,
  stdio: 'inherit',
})
if (update.error) {
  console.error(update.error.message)
  process.exit(1)
}
if (update.status !== 0) {
  process.exit(update.status ?? 1)
}

const changed = syncAllowScripts(pkg, JSON.parse(fs.readFileSync(path.join(serverDir, 'package-lock.json'), 'utf8')))
if (!changed) {
  console.log('allowScripts already matches the lockfile')
  process.exit(0)
}

fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

function gitPackageNames (manifest) {
  const names = new Set()
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(manifest[field] || {})) {
      if (typeof spec === 'string' && isGitSpec(spec)) names.add(name)
    }
  }
  collectOverrideNames(manifest.overrides, names)
  return [...names]
}

function collectOverrideNames (overrides, names) {
  if (!overrides || typeof overrides !== 'object') return
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === 'string') {
      if (key !== '.' && isGitSpec(value)) names.add(key)
    } else if (value && typeof value === 'object') {
      if (typeof value['.'] === 'string' && isGitSpec(value['.'])) names.add(key)
      collectOverrideNames(value, names)
    }
  }
}

function isGitSpec (spec) {
  return spec.startsWith('git+')
    || spec.startsWith('git://')
    || spec.startsWith('github:')
    || spec.startsWith('gitlab:')
    || spec.startsWith('bitbucket:')
    || spec.includes('://')
}

function syncAllowScripts (manifest, lock) {
  const allowScripts = manifest.allowScripts
  if (!allowScripts || typeof allowScripts !== 'object') return false

  const gitShas = new Map()
  const versions = new Map()
  for (const [location, entry] of Object.entries(lock.packages || {})) {
    if (!entry || typeof entry !== 'object') continue
    const git = typeof entry.resolved === 'string' ? parseGit(entry.resolved) : null
    if (git?.sha) {
      const shas = gitShas.get(git.repo) || new Set()
      shas.add(git.sha)
      gitShas.set(git.repo, shas)
    }
    const name = packageName(location)
    if (name && entry.version) {
      const found = versions.get(name) || new Set()
      found.add(entry.version)
      versions.set(name, found)
    }
  }

  const next = {}
  for (const [key, value] of Object.entries(allowScripts)) {
    const git = parseGit(key)
    if (git) {
      const shas = gitShas.get(git.repo)
      const replacement = replacementSha(git.ref, shas)
      if (!replacement) {
        next[key] = value
        if (shas && !shaMatches(git.ref, shas)) {
          console.log(`left ${key} (lockfile has ${[...shas].join(', ')})`)
        }
        continue
      }
      const updated = `github:${git.repo}#${replacement}`
      if (Object.prototype.hasOwnProperty.call(next, updated)) {
        if (key !== updated) console.log(`dropped duplicate ${key}`)
        continue
      }
      next[updated] = value
      if (updated !== key) console.log(`${key} -> ${updated}`)
      continue
    }

    const pinned = parseVersionPin(key)
    if (pinned) {
      const found = versions.get(pinned.name)
      const replacement = replacementVersion(pinned.version, found)
      if (!replacement) {
        next[key] = value
        continue
      }
      const updated = `${pinned.name}@${replacement}`
      if (Object.prototype.hasOwnProperty.call(next, updated)) {
        if (key !== updated) console.log(`dropped duplicate ${key}`)
        continue
      }
      next[updated] = value
      if (updated !== key) console.log(`${key} -> ${updated}`)
      continue
    }

    next[key] = value
  }

  if (JSON.stringify(next) === JSON.stringify(allowScripts)) return false
  manifest.allowScripts = next
  return true
}

function replacementSha (ref, shas) {
  if (!shas || shas.size !== 1) return null
  const [sha] = shas
  return shaMatches(ref, shas) ? null : sha
}

function replacementVersion (version, found) {
  if (!found || found.size !== 1 || found.has(version)) return null
  return [...found][0]
}

function shaMatches (ref, shas) {
  if (!ref) return false
  for (const sha of shas) {
    if (sha.startsWith(ref) || ref.startsWith(sha)) return true
  }
  return false
}

function packageName (location) {
  const marker = 'node_modules/'
  const at = location.lastIndexOf(marker)
  if (at === -1) return null
  return location.slice(at + marker.length)
}

function parseGit (spec) {
  let match = spec.match(/^github:([^/#]+)\/([^#]+?)(?:\.git)?(?:#(.*))?$/)
  if (match) return { repo: `${match[1]}/${match[2]}`, ref: match[3] || '', sha: commitSha(match[3]) }
  match = spec.match(/github\.com[:/]([^/]+)\/([^/#]+?)(?:\.git)?(?:#(.*))?$/)
  if (match) return { repo: `${match[1]}/${match[2]}`, ref: match[3] || '', sha: commitSha(match[3]) }
  return null
}

function commitSha (ref) {
  return ref && /^[0-9a-f]{40}$/i.test(ref) ? ref : null
}

function parseVersionPin (key) {
  const at = key.lastIndexOf('@')
  if (at <= 0) return null
  const name = key.slice(0, at)
  const version = key.slice(at + 1)
  if (!/^\d+\.\d+\.\d+/.test(version)) return null
  return { name, version }
}
