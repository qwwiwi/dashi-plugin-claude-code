import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, constants, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'

import { availableMemory, claimRecognitionSlot, claimSlot, protocol } from './transcribe.mjs'

const source = dirname(fileURLToPath(import.meta.url))
const model = JSON.parse(readFileSync(join(source, 'model.json'), 'utf8'))
const runnerFiles = ['transcribe.mjs', 'model.json', 'protocol.json', 'package.json', 'package-lock.json']
const activationFile = 'activation.json'
const minimumDiskBytes = 512 * 1024 * 1024
const entrypoint = 'transcribe.mjs'

function options(args) {
  const values = { action: 'install', yes: false }
  if (['install', 'status', 'remove'].includes(args[0])) values.action = args.shift()
  const flags = {
    '--agent': 'agent', '--state-dir': 'stateDir', '--config': 'configPath', '--cloud-fallback': 'fallback',
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--yes') values.yes = true
    else {
      const field = flags[args[i]]
      if (!field || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('See ./install-gigaam.sh --help for options.')
      values[field] = args[++i]
    }
  }
  if (!/^[a-z][a-z0-9_-]*$/.test(values.agent ?? '')) {
    throw new Error('Choose an agent with --agent NAME. Use its lowercase installation name.')
  }
  if (values.fallback !== undefined && (values.action !== 'install' || !['auto', 'none'].includes(values.fallback))) {
    throw new Error('Install accepts --cloud-fallback auto or --cloud-fallback none.')
  }
  const stateHint = values.stateDir ?? join(homedir(), '.claude', 'channels', values.agent)
  if (!existsSync(stateHint)) throw new Error('Agent state folder not found. Check --agent or pass --state-dir PATH.')
  values.stateDir = realpathSync(stateHint)
  const configHint = resolve(values.configPath ?? join(values.stateDir, 'config.json'))
  values.configPath = existsSync(configHint) ? realpathSync(configHint) : configHint
  values.runner = join(values.stateDir, 'gigaam')
  if (values.action === 'install' && values.runner.startsWith(resolve(source, '../..') + sep)) {
    throw new Error('Choose an agent state directory outside the plugin checkout.')
  }
  return values
}

function commandPath(name) {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const file = resolve(dir, name)
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile()) return file
    } catch { /* Continue through PATH. */ }
  }
  throw new Error(`Install ${name}, make it available in your terminal, and run setup again.`)
}

function removeFile(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function atomicWrite(path, contents, mode = 0o600) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode })
    renameSync(temp, path)
  } finally {
    removeFile(temp)
  }
}

function jsonObject(raw) {
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.')
  return value
}

function readConfig(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    const config = jsonObject(raw)
    if (config.voice !== undefined && (!config.voice || typeof config.voice !== 'object' || Array.isArray(config.voice))) {
      throw new Error('Expected a voice object.')
    }
    return { raw, config }
  } catch {
    throw new Error('Could not read the agent config.json. Check the agent, --config, and the JSON syntax.')
  }
}

function readActivation(runner) {
  const path = join(runner, activationFile)
  if (!existsSync(path)) return undefined
  try {
    const activation = jsonObject(readFileSync(path, 'utf8'))
    if (typeof activation.configPath !== 'string' || typeof activation.backup !== 'string' ||
      !activation.backup.startsWith(`${activation.configPath}.bak.gigaam-`)) throw new Error()
    return activation
  } catch {
    throw new Error('Could not read the GigaAM activation record. Check the installation folder before retrying.')
  }
}

function backupConfig(path, raw) {
  const backup = `${path}.bak.gigaam-${randomUUID()}`
  writeFileSync(backup, raw, { flag: 'wx', mode: 0o600 })
  return backup
}

function writeConfig(path, raw, config) {
  if (readFileSync(path, 'utf8') !== raw) throw new Error('The config changed during setup. Run the command again.')
  atomicWrite(path, JSON.stringify(config, null, 2) + '\n', statSync(path).mode & 0o777)
}

export function configure(path, runner, node, fallback, ffmpeg) {
  const { raw, config } = readConfig(path)
  const voice = config.voice ?? {}
  const active = readActivation(runner)
  if (active && active.configPath !== path) throw new Error('This runner belongs to another config. Use the original --config path.')
  const installed = voice.gigaam?.runner_dir === runner
  const previous = voice.gigaam
  const next = {
    ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}),
    node_path: node, runner_dir: runner, fallback,
    ...(ffmpeg ? { ffmpeg_path: ffmpeg } : {}),
  }
  if (installed && voice.provider === 'gigaam' && isDeepStrictEqual(voice.gigaam, next)) return undefined
  const backup = backupConfig(path, raw)
  if (!installed || !active) {
    mkdirSync(runner, { recursive: true, mode: 0o700 })
    atomicWrite(join(runner, activationFile), JSON.stringify({ configPath: path, backup }))
  }
  config.voice = { ...voice, provider: 'gigaam', gigaam: next }
  writeConfig(path, raw, config)
  return backup
}

export function unconfigure(path, runner) {
  const active = readActivation(runner)
  if (!active && !existsSync(path)) return undefined
  if (active && active.configPath !== path) throw new Error('Use the original --config path to remove GigaAM.')
  const { raw, config } = readConfig(path)
  const voice = config.voice
  if (voice?.gigaam?.runner_dir !== runner) return undefined

  const prior = active ? readConfig(active.backup).config.voice : undefined
  const previousRunner = prior?.gigaam?.runner_dir
  if (voice.provider === 'gigaam') {
    if (active && prior?.provider === undefined) delete voice.provider
    else if (prior?.provider && (prior.provider !== 'gigaam' || previousRunner !== runner)) {
      voice.provider = prior.provider
    } else voice.provider = 'none'
  }
  if (prior?.gigaam !== undefined && previousRunner !== runner) voice.gigaam = prior.gigaam
  else delete voice.gigaam
  if (!prior && Object.keys(voice).length === 0) delete config.voice

  const backup = backupConfig(path, raw)
  writeConfig(path, raw, config)
  return backup
}

async function validModel(path) {
  try {
    if (statSync(path).size !== model.bytes) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex') === model.sha256
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function run(binary, args, failure, options = {}) {
  const result = spawnSync(binary, args, { stdio: 'ignore', ...options })
  if (result.status !== 0) throw new Error(failure)
}

async function downloadModel(curl, runner) {
  const path = join(runner, model.file)
  if (await validModel(path)) {
    console.log('Reusing the verified GigaAM model.')
    return path
  }

  const temporary = `${path}.part`
  removeFile(temporary)
  console.log('Downloading the GigaAM model from Hugging Face.')
  try {
    run(curl, [
      '--disable', '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '2', '--connect-timeout', '20', '--max-time', '600',
      '--output', temporary, model.url,
    ], 'Model download failed. Check your connection to Hugging Face and run setup again.')
    if (!(await validModel(temporary))) {
      throw new Error('The GigaAM model download has the wrong size or checksum. Run setup again.')
    }
    renameSync(temporary, path)
    return path
  } finally {
    removeFile(temporary)
  }
}

async function selfCheck(node, runner, ffmpeg, modelPath) {
  const tone = join(runner, 'self-check.wav')
  run(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', tone],
    'ffmpeg could not generate the self-check sound. Check your ffmpeg installation.', { timeout: 10_000 })
  const code = await new Promise((resolve) => {
    const child = spawn(node, [
      join(runner, 'transcribe.mjs'), '--self-check', '--ffmpeg', ffmpeg, '--model', modelPath, '--', tone,
    ], {
      detached: true, stdio: ['ignore', 'ignore', 'inherit'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG },
    })
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGKILL')
        }
      }
      resolve(-1)
    }, protocol.timeoutMs)
    child.once('error', () => { clearTimeout(timer); resolve(-1) })
    child.once('exit', (status) => { clearTimeout(timer); resolve(status) })
  })
  if (code !== 0) throw new Error('GigaAM self-check failed. Check available memory, Node, ffmpeg and the platform, then rerun setup.')
}

function withIdleRunner(action) {
  const release = claimRecognitionSlot()
  if (!release) throw new Error('GigaAM is busy. Wait for the current voice message to finish and try again.')
  try {
    return action()
  } finally {
    release()
  }
}

function installedRelease(runner) {
  try {
    const target = readlinkSync(join(runner, entrypoint))
    const release = /^(\.runner-[a-f0-9-]+)\/transcribe\.mjs$/.exec(target)?.[1]
    if (release) return release
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    if (error.code !== 'EINVAL') throw error
  }
  throw new Error('The GigaAM entry point is not an installer-managed link.')
}

function clearArtifacts(runner, releases, keep = []) {
  for (const entry of readdirSync(runner)) {
    const stage = /^\.stage-[A-Za-z0-9]+$/.test(entry)
    const release = releases && /^\.runner-[a-f0-9-]+$/.test(entry)
    if ((stage || release) && !keep.includes(entry)) {
      rmSync(join(runner, entry), { recursive: true, force: true })
    }
  }
}

async function installRunner(runner, node, ffmpeg) {
  if (!existsSync(join(source, 'package-lock.json'))) {
    throw new Error('The GigaAM package lock is missing. Use a release that includes plugin/gigaam/package-lock.json.')
  }
  const npm = commandPath('npm')
  const curl = commandPath('curl')
  run(ffmpeg, ['-version'], 'ffmpeg does not start. Reinstall it and try again.')
  const previous = installedRelease(runner)
  clearArtifacts(runner, false)
  const disk = statfsSync(runner, { bigint: true })
  if (disk.bavail * disk.bsize < BigInt(minimumDiskBytes)) {
    throw new Error('Free disk space for the model, dependencies and download files, then run setup again.')
  }
  if (availableMemory() < protocol.minAvailableBytes) {
    throw new Error('Free about 1.2 GB of memory by closing other programs, then run setup again.')
  }
  const modelPath = await downloadModel(curl, runner)
  const stage = mkdtempSync(join(runner, '.stage-'))
  const release = `.runner-${randomUUID()}`
  let published = false
  try {
    for (const file of runnerFiles) atomicWrite(join(stage, file), readFileSync(join(source, file)))
    symlinkSync(`../${model.file}`, join(stage, model.file))
    symlinkSync('../names.json', join(stage, 'names.json'))
    console.log('Installing the GigaAM runner and checking it on a short generated sound.')
    run(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'],
      'Runner installation failed. Check that npm can reach its registry, then try again.', { cwd: stage })
    try {
      await selfCheck(node, stage, ffmpeg, modelPath)
    } finally {
      removeFile(join(stage, 'self-check.wav'))
    }

    withIdleRunner(() => {
      // Retain the previous release for a process that resolved the entry point
      // before the swap and is still starting up.
      symlinkSync(join(release, entrypoint), join(stage, 'entry'))
      renameSync(stage, join(runner, release))
      renameSync(join(runner, release, 'entry'), join(runner, entrypoint))
      published = true
      clearArtifacts(runner, true, [previous, release])
    })
  } finally {
    if (!published) {
      rmSync(stage, { recursive: true, force: true })
      rmSync(join(runner, release), { recursive: true, force: true })
    }
  }
}

async function consent(question, yes) {
  if (yes) return true
  if (!process.stdin.isTTY) return false
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^(y|yes)$/i.test((await input.question(question + ' [y/N] ')).trim())
  } finally {
    input.close()
  }
}

function restart(agent) {
  if (process.platform === 'linux') console.log(`Restart the channel from an external terminal with sudo systemctl restart channel-${agent}.service`)
  else console.log(`Restart the channel from an external terminal with launchctl kickstart -k gui/${userInfo().uid}/com.dashi-plugin.channel-${agent}`)
}

async function main(args) {
  if (!['linux/x64', 'darwin/arm64'].includes(`${process.platform}/${process.arch}`)) {
    throw new Error('GigaAM setup supports Linux x64 and macOS arm64. On Apple silicon, use a native arm64 Node.js.')
  }
  const { action, agent, configPath, yes, runner, fallback, stateDir } = options(args)
  const node = resolve(process.env.GIGAAM_SETUP_NODE ?? process.execPath)
  if (existsSync(runner) && !lstatSync(runner).isDirectory()) throw new Error('The GigaAM folder must be a regular directory.')
  if (action === 'status') {
    const voice = existsSync(configPath) ? readConfig(configPath).config.voice : undefined
    const active = voice?.provider === 'gigaam' && voice.gigaam?.runner_dir === runner
    const release = installedRelease(runner)
    const installed = release && runnerFiles.every((file) => existsSync(join(runner, release, file))) &&
      existsSync(join(runner, release, 'node_modules', 'transcribe-cpp', 'package.json'))
    console.log(`GigaAM runner: ${installed ? 'installed' : 'missing or incomplete'}`)
    console.log(`GigaAM model: ${await validModel(join(runner, model.file)) ? 'size and checksum verified' : 'missing or invalid'}`)
    console.log(`Agent config: ${active ? 'GigaAM selected' : 'GigaAM not selected for this installation'}`)
    if (active) {
      console.log(`Cloud fallback: ${voice.gigaam.fallback === 'none' ? 'off' : 'Loore if its key is set, otherwise Groq if its key is set'}`)
      try {
        accessSync(voice.gigaam.node_path, constants.X_OK)
        accessSync(voice.gigaam.ffmpeg_path ?? commandPath('ffmpeg'), constants.X_OK)
      } catch {
        console.log('Node or ffmpeg is unavailable at its configured path. Rerun setup after installing it.')
      }
    }
    return
  }

  if (action === 'remove' && !existsSync(runner)) {
    console.log('No GigaAM installation found for this agent.')
    return
  }
  const release = claimSlot(join(stateDir, '.gigaam-setup'))
  if (!release) throw new Error('Another GigaAM setup is running for this agent. Wait and try again.')
  try {
    if (action === 'remove') {
      if (!(await consent('Remove GigaAM for this agent and restore the previous voice choice?', yes))) {
        console.log('Removal skipped. Use --yes to confirm in a non-interactive terminal.')
        return
      }
      withIdleRunner(() => {
        const installed = installedRelease(runner)
        const backup = unconfigure(configPath, runner)
        if (backup) console.log(`Saved a copy of the config at ${backup}.`)
        if (installed) removeFile(join(runner, entrypoint))
        clearArtifacts(runner, true)
        for (const file of [activationFile, model.file, `${model.file}.part`]) removeFile(join(runner, file))
        if (readdirSync(runner).length === 0) rmdirSync(runner)
      })
      console.log('GigaAM removed. Config backups and any custom names file are available.')
      restart(agent)
      return
    }

    readConfig(configPath)
    const ffmpeg = commandPath('ffmpeg')
    mkdirSync(runner, { recursive: true, mode: 0o700 })
    await installRunner(runner, node, ffmpeg)
    const voice = readConfig(configPath).config.voice
    const cloud = fallback ?? (voice?.gigaam?.fallback === 'none' ? 'none' : 'auto')
    console.log(cloud === 'none' ? 'Cloud speech recognition will be off.' :
      'After a local failure the recording goes to Loore or Groq if a key is set. Use --cloud-fallback none to keep recognition local.')
    if (await consent(`Enable GigaAM in ${configPath}?`, yes)) {
      const backup = configure(configPath, runner, node, cloud, ffmpeg)
      if (backup) console.log(`Saved a copy of the config at ${backup}.`)
      console.log('GigaAM is enabled in the agent config.')
      restart(agent)
    } else {
      console.log('Runner installed and checked. Config unchanged. Rerun with --yes to enable it.')
    }
  } finally {
    release()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`GigaAM setup: ${error.message}`)
    process.exitCode = 1
  }
}
