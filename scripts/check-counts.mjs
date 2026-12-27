#!/usr/bin/env node
// Verify that the E2E check count in docs/PROGRESS.md matches src/spikes/e2e.ts (Q7, WF8).

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const e2ePath = path.join(root, 'src', 'spikes', 'e2e.ts')
const progressPath = path.join(root, 'docs', 'PROGRESS.md')

function isChecksPushCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'checks' &&
    expr.name.text === 'push'
  )
}

function subtreeCallsChecksPush(rootNode) {
  let found = false
  function visit(node) {
    if (found) return
    if (isChecksPushCall(node)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(rootNode)
  return found
}

function getObjectOptIn(node) {
  if (!ts.isObjectLiteralExpression(node)) return false
  return node.properties.some(
    (prop) =>
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === 'optIn' &&
      prop.initializer.kind === ts.SyntaxKind.TrueKeyword,
  )
}

function getObjectId(node) {
  if (!ts.isObjectLiteralExpression(node)) return '<expression>'
  const prop = node.properties.find(
    (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'id',
  )
  if (prop && ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer)) {
    return prop.initializer.text
  }
  return '<dynamic>'
}

function parseE2EChecks(sourceText) {
  const sf = ts.createSourceFile('src/spikes/e2e.ts', sourceText, ts.ScriptTarget.Latest, true)
  let spikeFn = null
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'spikeE2E') {
      spikeFn = node
    }
  })
  if (!spikeFn || !spikeFn.body) {
    throw new Error('Could not find function spikeE2E() in src/spikes/e2e.ts')
  }

  // Detect local helper wrappers (e.g. lensCheck, dictCheck, keyedCheck) via AST CallExpressions.
  const wrappers = new Set()
  function findWrappers(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      if (subtreeCallsChecksPush(node.initializer.body)) {
        wrappers.add(node.name.text)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      if (subtreeCallsChecksPush(node.body)) {
        wrappers.add(node.name.text)
      }
    }
    ts.forEachChild(node, findWrappers)
  }
  findWrappers(spikeFn.body)

  const checks = []
  function walk(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      wrappers.has(node.name.text)
    ) {
      return
    }
    if (ts.isFunctionDeclaration(node) && node.name && wrappers.has(node.name.text)) {
      return
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'checks' &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        checks.push({ id: getObjectId(el), optIn: getObjectOptIn(el) })
      }
      return
    }
    if (ts.isCallExpression(node)) {
      if (isChecksPushCall(node)) {
        for (const arg of node.arguments) {
          checks.push({ id: getObjectId(arg), optIn: getObjectOptIn(arg) })
        }
        return
      }
      if (ts.isIdentifier(node.expression) && wrappers.has(node.expression.text)) {
        const first = node.arguments[0]
        const id = first && ts.isStringLiteral(first) ? first.text : '<dynamic>'
        checks.push({ id, optIn: false })
        return
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(spikeFn.body)

  return checks
}

function parseProgressCount(markdown) {
  const line = markdown
    .split(/\r?\n/)
    .find((entry) => entry.includes('**The in-app end-to-end suite.**'))
  if (!line) {
    throw new Error('Could not find "**The in-app end-to-end suite.**" line in docs/PROGRESS.md')
  }
  const match = /\bIt has (\d+) checks in total\b/.exec(line)
  if (!match) {
    throw new Error(`Could not parse check count from docs/PROGRESS.md line: ${line}`)
  }
  return Number.parseInt(match[1], 10)
}

function loadE2ESource(ref) {
  if (!ref) return fs.readFileSync(e2ePath, 'utf8')
  if (ref.startsWith('-')) throw new Error(`Invalid git ref: ${ref}`)
  return execFileSync('git', ['show', `${ref}:src/spikes/e2e.ts`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const args = process.argv.slice(2)
if (args[0] === '--list-default-ids') {
  const ref = args[1] ?? null
  const checks = parseE2EChecks(loadE2ESource(ref))
  const defaultIds = checks.filter((c) => !c.optIn).map((c) => c.id)
  if (defaultIds.some((id) => id.startsWith('<'))) {
    console.error('check-counts: encountered dynamic check ID in src/spikes/e2e.ts')
    process.exit(1)
  }
  console.log(JSON.stringify(defaultIds))
  process.exit(0)
}

const e2eSource = loadE2ESource(null)
const progressSource = fs.readFileSync(progressPath, 'utf8')

const checks = parseE2EChecks(e2eSource)
const defaultChecks = checks.filter((c) => !c.optIn)
const optInChecks = checks.filter((c) => c.optIn)
const documentedCount = parseProgressCount(progressSource)

const seen = new Set()
const duplicates = []
for (const check of checks) {
  if (check.id.startsWith('<')) continue
  if (seen.has(check.id)) duplicates.push(check.id)
  seen.add(check.id)
}

if (duplicates.length > 0) {
  console.error(`check-counts: duplicate check IDs in src/spikes/e2e.ts: ${duplicates.join(', ')}`)
  process.exit(1)
}

if (documentedCount !== defaultChecks.length) {
  console.error(
    `check-counts: drift detected!\n` +
      `  src/spikes/e2e.ts: ${defaultChecks.length} default checks (${optInChecks.length} opt-in, ${checks.length} total)\n` +
      `  docs/PROGRESS.md:  ${documentedCount} checks\n` +
      `Update docs/PROGRESS.md ("It has ${defaultChecks.length} checks in total") to match.`,
  )
  process.exit(1)
}

console.log(
  `check-counts: ok (${defaultChecks.length} default checks, ${optInChecks.length} opt-in, ${checks.length} total; docs/PROGRESS.md matches)`,
)
