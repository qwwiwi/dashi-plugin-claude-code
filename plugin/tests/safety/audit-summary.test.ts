// What the journal may keep of an automatically allowed call.

import { describe, expect, test } from 'bun:test'

import { auditSummary } from '../../src/safety/audit-summary.js'

const S = 'hunterx'

describe('auditSummary', () => {
  test('Bash: programs and subcommand words, never an argument', () => {
    for (const [command, summary] of [
      ['git push origin main', 'git push'],
      ['git -C /x push', 'git'],
      ['cd /srv && git pull && sudo systemctl restart x', 'cd; git pull; sudo; systemctl restart; …'],
      ['./deploy.sh --prod', 'deploy.sh'],
      [`X_TOKEN='${S} two' run ${S}`, 'run'],
      [`openssl enc -aes-256-cbc -k ${S} -in a`, 'openssl enc'],
      [`mysql -u bob -p ${S}`, 'mysql'],
      [`curl -H 'X-Key: ${S}' https://x.test`, 'curl'],
      [`gh api ${S}`, 'gh api'],
      [`gh secret set NAME -b ${S}`, 'gh secret set'],
      ['make 2>&1 | tee log', 'make; tee; …'],
    ] as const) {
      expect([command, auditSummary('Bash', command)]).toEqual([command, summary])
    }
  })

  test('Bash: text the scanner takes for a program is not written either', () => {
    for (const command of [
      `timeout 5 sshpass -p ${S} ssh h`,
      `sudo -u bob ${S}`,
      `cat <<EOF\n${S}\nEOF`,
      `KEYS=(${S} b) run`,
      `case $X in\n${S}) ls;; esac`,
      `[[ $A == b || ${S} ]]`,
      `cmd &>log ${S}`,
      `<<< ${S} cat`,
      `$(${S})`,
      `"${S}`,
      `curl -d "a; ${S}`,
      `echo ok; ${S}`,
      `git ${S}1`,
    ]) {
      expect(auditSummary('Bash', command)).not.toContain(S)
    }
  })

  test('other tools: the file path at most, or the names of the input fields', () => {
    expect(auditSummary('Write', `/work/a.txt\n\n${S}`)).toBe('/work/a.txt')
    expect(auditSummary('Edit', JSON.stringify({ file_path: '/work/b', edits: [S] }))).toBe('/work/b')
    expect(auditSummary('mcp__x__y', JSON.stringify({ login: 'bob', otp: S, [`${S} key`]: 1 }))).toBe('login, otp, …')
    expect(auditSummary('mcp__x__y', S)).toBe('')
    expect(auditSummary('Bash', JSON.stringify({ command: `git push ${S}`, flag: {} }, null, 2))).toBe('git push')
  })
})
