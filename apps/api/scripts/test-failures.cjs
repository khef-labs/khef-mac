#!/usr/bin/env node

/**
 * Extract Vitest failures into a plain-text file.
 * Usage: node scripts/test-failures.cjs [path/to/results.json] [mcp-exit-code] [vitest-exit-code]
 * Output: test-results/failures.txt
 */

const fs = require('fs')
const path = require('path')

const jsonPath = process.argv[2] || 'test-results/results.json'
const outputDir = 'test-results'
const outputPath = path.join(outputDir, 'failures.txt')
const mcpExit = process.argv[3] === undefined ? null : Number(process.argv[3])
const vitestExit = process.argv[4] === undefined ? null : Number(process.argv[4])
for (const exitCode of [mcpExit, vitestExit]) {
  if (exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0)) {
    console.error('Invalid runner exit status')
    process.exit(1)
  }
}

const failures = []
let data = {}
try {
  data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
  if (!data || typeof data !== 'object' || !Array.isArray(data.testResults) || typeof data.success !== 'boolean') {
    throw new Error('Invalid Vitest report structure')
  }
} catch (error) {
  failures.push({ suite: jsonPath, title: 'Vitest report unavailable', messages: [error.message] })
  data = {}
}

for (const suite of data.testResults || []) {
  const suiteName = suite.name || 'Unknown suite'
  for (const test of suite.assertionResults || []) {
    if (test.status === 'failed') {
      failures.push({
        suite: suiteName,
        title: test.fullName || test.title || 'Unnamed test',
        messages: test.failureMessages || [],
      })
    }
  }
  if (suite.status === 'failed' && !(suite.assertionResults || []).some(test => test.status === 'failed')) {
    failures.push({ suite: suiteName, title: 'Suite setup or import failed',
      messages: [suite.message || 'See the Vitest console for the hook/import error.'] })
  }
}

if (data.success === false && failures.length === 0) {
  failures.push({ suite: jsonPath, title: 'Vitest reported failure', messages: ['See Vitest console for unhandled errors.'] })
}

const lines = ['Vitest failure report (MCP results included only when explicitly supplied).']
if (vitestExit !== null) lines.push(`Vitest runner exit: ${vitestExit}`)
if (mcpExit !== null) lines.push(`MCP runner exit: ${mcpExit} (full log: test-results/mcp.log)`)

if (failures.length === 0) {
  lines.push('OK No Vitest assertion or suite failures')
} else {
  for (const failure of failures) {
    lines.push(`FAIL ${failure.title}`)
    lines.push(`  File: ${failure.suite}`)
    for (const message of failure.messages) {
      const clean = String(message).replace(/\x1b\[[0-9;]*m/g, '')
      const msgLines = clean.split('\n').filter(Boolean)
      if (msgLines.length > 0) {
        lines.push(`  Error: ${msgLines[0]}`)
        for (const line of msgLines.slice(1, 4)) {
          lines.push(`    ${line}`)
        }
      }
    }
    lines.push('')
  }
}

if (mcpExit !== null && mcpExit !== 0) {
  lines.push('FAIL MCP runner')
  const log = path.join(outputDir, 'mcp.log')
  lines.push(fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').slice(-80).join('\n') : 'MCP log unavailable')
}

fs.mkdirSync(outputDir, { recursive: true })
fs.writeFileSync(outputPath, lines.join('\n'))

console.log(`Failure report saved to: ${outputPath}`)
if (failures.length || mcpExit || vitestExit) console.error(lines.join('\n'))
else console.log(lines.join('\n'))

process.exit(failures.length > 0 || mcpExit || vitestExit ? 1 : 0)
