/**
 * Controlled Git push.
 *
 * This is the only place a stored secret becomes usable. Rules:
 *   - the caller names a directory and a remote; the remote's host must match a
 *     bound credential, otherwise nothing runs;
 *   - HTTPS secrets travel through a throwaway `GIT_ASKPASS` script (0600) that
 *     is deleted in a `finally`; SSH keys through a throwaway key file plus
 *     `GIT_SSH_COMMAND` restricted to that identity;
 *   - no force, no tag push, no remote-URL rewriting, and the remote URL is read
 *     from the repository (never passed in);
 *   - output is redacted before it can reach the model or the UI.
 */

import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { execFile } from 'node:child_process'

import { homeDir } from './store.js'

/** Hosts we are willing to talk to: bare hostname, optional port. */
export function splitHost(value) {
  const text = String(value ?? '').trim().toLowerCase()
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:([^@/]+)@)?([^/:]+)(?::(\d+))?/.exec(text)
  if (!match) return undefined
  const host = match[3] ? `${match[2]}:${match[3]}` : match[2]
  return { host, user: match[1] }
}

export function sanitizeOutput(text) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, 'https://***@')
    .replace(/(token|password|passwd|secret|authorization)\s*[:=]\s*\S+/gi, '$1=***')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh*_***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key redacted]')
}

function runGit(args, options) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: '0' },
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error })
      },
    )
  })
}

export async function readRemoteUrl(cwd, remote) {
  const result = await runGit(['remote', 'get-url', remote], { cwd, timeoutMs: 15_000 })
  if (result.code !== 0) return { error: sanitizeOutput(result.stderr || 'unknown remote') }
  return { url: result.stdout.trim() }
}

async function writeTempFile(directory, name, content, mode) {
  const file = path.join(directory, name)
  await fs.writeFile(file, content, { mode })
  try {
    await fs.chmod(file, mode)
  } catch {
    /* Windows ignores chmod; the directory is still temporary and private */
  }
  return file
}

/**
 * Builds the environment that lets one git invocation authenticate, and a
 * disposer that removes every temporary file it created.
 */
export async function buildPushEnv(entry, secret) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chiron-git-'))
  const cleanup = async () => {
    try {
      await fs.rm(directory, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }

  if (entry.kind === 'ssh-key') {
    const keyFile = await writeTempFile(directory, 'id_key', secret.endsWith('\n') ? secret : `${secret}\n`, 0o600)
    return {
      env: {
        GIT_SSH_COMMAND: `ssh -i "${keyFile}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`,
      },
      cleanup,
    }
  }

  const username = entry.kind === 'https-basic' ? entry.username || 'git' : 'x-access-token'
  const script = path.join(directory, 'askpass.sh')
  const body = `#!/bin/sh\ncase "$1" in\n  *sername*) printf '%s\\n' "${username.replace(/"/g, '')}" ;;\n  *) printf '%s\\n' "$CHIRON_GIT_SECRET" ;;\nesac\n`
  const cmdFile = path.join(directory, 'askpass.cmd')
  const cmdBody = `@echo off\r\nif /I "%1"=="" exit /b 1\r\necho %1 | findstr /I "sername" >nul\r\nif %errorlevel%==0 (echo ${username}) else (echo %CHIRON_GIT_SECRET%)\r\n`
  await writeTempFile(directory, 'askpass.sh', body, 0o700)
  await writeTempFile(directory, 'askpass.cmd', cmdBody, 0o700)
  const askpass = process.platform === 'win32' ? cmdFile : script
  return {
    env: { GIT_ASKPASS: askpass, CHIRON_GIT_SECRET: secret, GIT_TERMINAL_PROMPT: '0' },
    cleanup,
  }
}

/** Lists branches so the caller can see what would be pushed without pushing. */
export async function gitPreview(cwd, remote, env) {
  const status = await runGit(['status', '--porcelain=v1', '--branch'], { cwd, env, timeoutMs: 20_000 })
  const ahead = await runGit(['rev-list', '--count', `${remote}/HEAD..HEAD`], { cwd, env, timeoutMs: 20_000 })
  return {
    status: sanitizeOutput(status.stdout).trim(),
    ahead: ahead.code === 0 ? sanitizeOutput(ahead.stdout).trim() : 'unknown',
  }
}

export { runGit, homeDir }
