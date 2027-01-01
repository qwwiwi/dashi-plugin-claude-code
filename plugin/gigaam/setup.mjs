import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, constants, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'

import { availableMemory, claimRecognitionSlot, claimSlot, protocol } from './transcribe.mjs'

const source = dirname(fileURLToPath(import.meta.url))
const model = JSON.parse(readFileSync(join(source, 'model.json'), 'utf8'))
const runnerFiles = ['transcribe.mjs', 'model.json', 'protocol.json', 'package.json', 'package-lock.json']
const activationFile = 'activation.json'
const ownershipFile = '.setup-owner.json'
const artifactName = /^(?:\.stage-[A-Za-z0-9]+|\.runner-[a-f0-9-]+)$/
const minimumDiskBytes = 512 * 1024 * 1024
const entrypoint = 'transcribe.mjs'

class SetupError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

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
      if (!field || !args[i + 1] || args[i + 1].startsWith('--')) throw new SetupError('OPTIONS', 'See ./install-gigaam.sh --help for options.')
      values[field] = args[++i]
    }
  }
  if (!/^[a-z][a-z0-9_-]*$/.test(values.agent ?? '')) {
    throw new SetupError('OPTIONS', 'Choose an agent with --agent NAME. Use its lowercase installation name.')
  }
  if (values.fallback !== undefined && (values.action !== 'install' || !['auto', 'none'].includes(values.fallback))) {
    throw new SetupError('OPTIONS', 'Install accepts --cloud-fallback auto or --cloud-fallback none.')
  }
  const stateHint = values.stateDir ?? join(homedir(), '.claude', 'channels', values.agent)
  if (!existsSync(stateHint)) throw new SetupError('STATE_DIR', 'Agent state folder not found. Check --agent or pass --state-dir PATH.')
  values.stateDir = realpathSync(stateHint)
  const configHint = resolve(values.configPath ?? join(values.stateDir, 'config.json'))
  values.configHint = configHint
  values.configPath = existsSync(configHint) ? realpathSync(configHint) : configHint
  values.runner = join(values.stateDir, 'gigaam')
  if (values.action === 'install' && values.runner.startsWith(resolve(source, '../..') + sep)) {
    throw new SetupError('STATE_DIR', 'Choose an agent state directory outside the plugin checkout.')
  }
  if (values.configPath.startsWith(values.runner + sep)) {
    throw new SetupError('OPTIONS', 'Keep the agent config outside the gigaam folder: removal deletes that folder.')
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
  throw new SetupError('COMMAND_MISSING', `Install ${name}, make it available in your terminal, and run setup again.`)
}

function removeFile(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function atomicWrite(path, contents, { mode = 0o600, beforeRename, tempDir = dirname(path) } = {}) {
  const temp = join(tempDir, `${basename(path)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode })
    beforeRename?.()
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
    const target = realpathSync(path)
    const raw = readFileSync(target)
    const config = jsonObject(raw.toString('utf8'))
    if (config.voice !== undefined && (!config.voice || typeof config.voice !== 'object' || Array.isArray(config.voice))) {
      throw new Error('Expected a voice object.')
    }
    return { path, target, raw, config }
  } catch {
    throw new SetupError('CONFIG_READ', 'Could not read the agent config.json. Check the agent, --config, and the JSON syntax.')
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
    throw new SetupError('ACTIVATION_READ', 'Could not read the GigaAM activation record. Check the installation folder before retrying.')
  }
}

function backupConfig(path, raw) {
  const backup = `${path}.bak.gigaam-${randomUUID()}`
  writeFileSync(backup, raw, { flag: 'wx', mode: 0o600 })
  return backup
}

function assertConfig(path, snapshot) {
  try {
    if (!snapshot) {
      if (!lstatSync(path, { throwIfNoEntry: false })) return
    } else if (realpathSync(snapshot.path) === snapshot.target && realpathSync(path) === snapshot.target &&
      readFileSync(snapshot.target).equals(snapshot.raw)) return
  } catch { /* Treat a config that can no longer be read as changed. */ }
  throw new SetupError('CONFIG_CHANGED', 'The config changed during setup. Run the command again.')
}

function writeConfig(path, snapshot) {
  assertConfig(path, snapshot)
  atomicWrite(path, JSON.stringify(snapshot.config, null, 2) + '\n', {
    mode: statSync(path).mode & 0o777, beforeRename: () => assertConfig(path, snapshot),
  })
}

export function configure(path, runner, node, fallback, ffmpeg, snapshot = readConfig(path)) {
  const { raw, config } = snapshot
  assertConfig(path, snapshot)
  path = snapshot.target
  const voice = config.voice ?? {}
  const active = readActivation(runner)
  if (active && active.configPath !== path) throw new SetupError('CONFIG_PATH', 'This runner belongs to another config. Use the original --config path.')
  const installed = voice.provider === 'gigaam' && voice.gigaam?.runner_dir === runner
  const previous = voice.gigaam
  const next = {
    ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}),
    node_path: node, runner_dir: runner, fallback,
    ...(ffmpeg ? { ffmpeg_path: ffmpeg } : {}),
  }
  if (installed && isDeepStrictEqual(voice.gigaam, next)) return undefined
  const backup = backupConfig(path, raw)
  const record = join(runner, activationFile)
  const updateActivation = !installed || !active
  if (updateActivation) {
    mkdirSync(runner, { recursive: true, mode: 0o700 })
    atomicWrite(record, JSON.stringify({ configPath: path, backup }))
  }
  config.voice = { ...voice, provider: 'gigaam', gigaam: next }
  try {
    writeConfig(path, snapshot)
  } catch (error) {
    if (updateActivation) {
      if (active) atomicWrite(record, JSON.stringify(active))
      else removeFile(record)
    }
    throw error
  }
  return backup
}

export function unconfigure(path, runner, snapshot = existsSync(path) ? readConfig(path) : null) {
  const active = readActivation(runner)
  assertConfig(path, snapshot)
  if (!snapshot) {
    if (active) throw new SetupError('CONFIG_READ', 'Could not find the agent config.json. Check the original --config path.')
    return undefined
  }
  path = snapshot.target
  if (active && active.configPath !== path) throw new SetupError('CONFIG_PATH', 'Use the original --config path to remove GigaAM.')
  const { raw, config } = snapshot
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
  writeConfig(path, snapshot)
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

function run(binary, args, code, failure, options = {}) {
  const result = spawnSync(binary, args, { stdio: 'ignore', ...options })
  if (result.status !== 0) throw new SetupError(code, failure)
}

async function downloadModel(curl, runner, owner) {
  const path = join(runner, model.file)
  if (await validModel(path)) {
    console.log('Reusing the verified GigaAM model.')
    return path
  }

  const temporary = `${path}.part`
  assertOwnership(runner, owner)
  removeFile(temporary)
  console.log('Downloading the GigaAM model from Hugging Face.')
  try {
    run(curl, [
      '--disable', '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '2', '--connect-timeout', '20', '--max-time', '600',
      '--output', temporary, model.url,
    ], 'MODEL_DOWNLOAD', 'Model download failed. Check your connection to Hugging Face and run setup again.')
    if (!(await validModel(temporary))) {
      throw new SetupError('MODEL_CHECKSUM', 'The GigaAM model download has the wrong size or checksum. Run setup again.')
    }
    assertOwnership(runner, owner)
    renameSync(temporary, path)
    return path
  } finally {
    assertOwnership(runner, owner)
    removeFile(temporary)
  }
}

async function selfCheck(node, runner, ffmpeg, modelPath) {
  const tone = join(runner, 'self-check.wav')
  run(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', tone],
    'FFMPEG', 'ffmpeg could not generate the self-check sound. Check your ffmpeg installation.', { timeout: 10_000 })
  const code = await new Promise((resolve) => {
    const child = spawn(node, [
      join(runner, 'transcribe.mjs'), '--self-check', '--ffmpeg', ffmpeg, '--model', modelPath, '--', tone,
    ], {
      detached: true, stdio: 'ignore',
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
  if (code !== 0) throw new SetupError('SELF_CHECK', 'GigaAM self-check failed. Check available memory, Node, ffmpeg and the platform, then rerun setup.')
}

function withIdleRunner(action) {
  const release = claimRecognitionSlot()
  if (!release) throw new SetupError('BUSY', 'GigaAM is busy. Wait for the current voice message to finish and try again.')
  try {
    return action()
  } finally {
    release()
  }
}

function directoryIdentity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (stat?.isDirectory()) return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function openRunner(runner, install = false) {
  const created = !lstatSync(runner, { throwIfNoEntry: false })
  if (created && !install) return undefined
  if (created) mkdirSync(runner, { mode: 0o700 })
  const id = directoryIdentity(runner)
  if (!id) throw new SetupError('RUNNER_DIR', 'The GigaAM folder must be a regular directory.')
  const mark = join(runner, ownershipFile)
  const info = lstatSync(mark, { throwIfNoEntry: false })
  if (info) {
    try {
      if (!info.isFile()) throw new Error()
      const owner = jsonObject(readFileSync(mark, 'utf8'))
      if (owner.id !== id || typeof owner.created !== 'boolean' || !owner.artifacts ||
        typeof owner.artifacts !== 'object' || Array.isArray(owner.artifacts) ||
        Object.entries(owner.artifacts).some(([name, identity]) => !artifactName.test(name) || typeof identity !== 'string')) {
        throw new Error()
      }
      return owner
    } catch {
      throw new SetupError('RUNNER_OWNERSHIP', 'Could not verify the GigaAM folder ownership record.')
    }
  }
  if (readdirSync(runner).length) {
    throw new SetupError('RUNNER_UNMANAGED', 'The GigaAM folder is not managed by GigaAM setup. Move it aside and run the command again.')
  }
  if (!install) return undefined
  const owner = { id, created, artifacts: {} }
  // An interruption before the first mark is published leaves the runner empty.
  atomicWrite(mark, JSON.stringify(owner), {
    tempDir: dirname(runner),
    beforeRename: () => {
      if (directoryIdentity(runner) !== id || readdirSync(runner).length) {
        throw new SetupError('RUNNER_OWNERSHIP', 'The GigaAM folder changed during setup. Run the command again.')
      }
    },
  })
  return owner
}

function assertOwnership(runner, owner) {
  if (openRunner(runner)?.id !== owner.id) {
    throw new SetupError('RUNNER_OWNERSHIP', 'The GigaAM folder changed during setup. Run the command again.')
  }
}

function saveOwnership(runner, owner) {
  assertOwnership(runner, owner)
  atomicWrite(join(runner, ownershipFile), JSON.stringify(owner))
}

function installedRelease(runner, owner) {
  try {
    const target = readlinkSync(join(runner, entrypoint))
    const release = /^(\.runner-[a-f0-9-]+)\/transcribe\.mjs$/.exec(target)?.[1]
    if (release && Object.hasOwn(owner.artifacts, release)) return release
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    if (error.code !== 'EINVAL') throw error
  }
  throw new SetupError('RUNNER_ENTRY', 'The GigaAM entry point is not an installer-managed link.')
}

function clearArtifacts(runner, owner, entries) {
  if (!entries.length) return
  assertOwnership(runner, owner)
  for (const entry of entries) {
    const path = join(runner, entry)
    const identity = owner.artifacts[entry]
    if (identity && identity === directoryIdentity(path)) rmSync(path, { recursive: true, force: true })
    delete owner.artifacts[entry]
  }
  saveOwnership(runner, owner)
}

async function installRunner(runner, owner, node, ffmpeg) {
  if (!existsSync(join(source, 'package-lock.json'))) {
    throw new SetupError('PACKAGE_LOCK', 'The GigaAM package lock is missing. Use a release that includes plugin/gigaam/package-lock.json.')
  }
  const npm = commandPath('npm')
  const curl = commandPath('curl')
  run(ffmpeg, ['-version'], 'FFMPEG', 'ffmpeg does not start. Reinstall it and try again.')
  const previous = installedRelease(runner, owner)
  clearArtifacts(runner, owner, Object.keys(owner.artifacts).filter((entry) => entry.startsWith('.stage-')))
  const disk = statfsSync(runner, { bigint: true })
  if (disk.bavail * disk.bsize < BigInt(minimumDiskBytes)) {
    throw new SetupError('DISK_SPACE', 'Free disk space for the model, dependencies and download files, then run setup again.')
  }
  if (availableMemory() < protocol.minAvailableBytes) {
    throw new SetupError('MEMORY', 'Free about 1.2 GB of memory by closing other programs, then run setup again.')
  }
  const modelPath = await downloadModel(curl, runner, owner)
  assertOwnership(runner, owner)
  const stage = mkdtempSync(join(runner, '.stage-'))
  const stageName = basename(stage)
  const release = `.runner-${randomUUID()}`
  let published = false
  try {
    owner.artifacts[stageName] = directoryIdentity(stage)
    saveOwnership(runner, owner)
    for (const file of runnerFiles) atomicWrite(join(stage, file), readFileSync(join(source, file)))
    symlinkSync(`../${model.file}`, join(stage, model.file))
    symlinkSync('../names.json', join(stage, 'names.json'))
    console.log('Installing the GigaAM runner and checking it on a short generated sound.')
    run(npm, ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], 'NPM_CI',
      'Runner installation failed. Check that npm can reach its registry, then try again.', { cwd: stage })
    await selfCheck(node, stage, ffmpeg, modelPath)

    withIdleRunner(() => {
      assertOwnership(runner, owner)
      if (installedRelease(runner, owner) !== previous) {
        throw new SetupError('RUNNER_ENTRY', 'The GigaAM entry point changed during setup. Run the command again.')
      }
      if (directoryIdentity(stage) !== owner.artifacts[stageName]) {
        throw new SetupError('RUNNER_OWNERSHIP', 'The GigaAM staging folder changed during setup. Run the command again.')
      }
      removeFile(join(stage, 'self-check.wav'))
      // Retain the previous release for a process that resolved the entry point
      // before the swap and is still starting up.
      if (lstatSync(join(runner, release), { throwIfNoEntry: false })) {
        throw new SetupError('RUNNER_COLLISION', 'A GigaAM release folder already exists. Run the command again.')
      }
      owner.artifacts[release] = owner.artifacts[stageName]
      saveOwnership(runner, owner)
      symlinkSync(join(release, entrypoint), join(stage, 'entry'))
      renameSync(stage, join(runner, release))
      renameSync(join(runner, release, 'entry'), join(runner, entrypoint))
      published = true
      clearArtifacts(runner, owner, Object.keys(owner.artifacts).filter((entry) => entry !== previous && entry !== release))
    })
  } finally {
    if (!published) {
      clearArtifacts(runner, owner, [stageName, release])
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
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new SetupError('NODE_VERSION', 'Install Node.js 22 or newer, open a new terminal, and run setup again.')
  }
  if (!['linux/x64', 'darwin/arm64'].includes(`${process.platform}/${process.arch}`)) {
    throw new SetupError('PLATFORM', 'GigaAM setup supports Linux x64 and macOS arm64. On Apple silicon, use a native arm64 Node.js.')
  }
  const { action, agent, configHint, configPath, yes, runner, fallback, stateDir } = options(args)
  const node = resolve(process.env.GIGAAM_SETUP_NODE ?? process.execPath)
  if (action === 'status') {
    const owner = openRunner(runner)
    const voice = existsSync(configPath) ? readConfig(configPath).config.voice : undefined
    const active = voice?.provider === 'gigaam' && voice.gigaam?.runner_dir === runner
    const release = owner && installedRelease(runner, owner)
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

  const release = claimSlot(join(stateDir, '.gigaam-setup'), 60 * 60_000)
  if (!release) throw new SetupError('SETUP_BUSY', 'Another GigaAM setup is running for this agent. Wait and try again.')
  try {
    const owner = openRunner(runner)
    if (action === 'remove') {
      if (!owner) {
        console.log('No GigaAM installation found for this agent.')
        return
      }
      const snapshot = existsSync(configHint) ? readConfig(configHint) : null
      if (!(await consent('Remove GigaAM for this agent and restore the previous voice choice?', yes))) {
        console.log('Removal skipped. Use --yes to confirm in a non-interactive terminal.')
        return
      }
      withIdleRunner(() => {
        assertOwnership(runner, owner)
        const installed = installedRelease(runner, owner)
        const backup = unconfigure(configHint, runner, snapshot)
        if (backup) console.log(`Saved a copy of the config at ${backup}.`)
        if (installed) removeFile(join(runner, entrypoint))
        clearArtifacts(runner, owner, Object.keys(owner.artifacts))
        for (const file of [activationFile, model.file, `${model.file}.part`]) removeFile(join(runner, file))
        if (readdirSync(runner).length === 1) {
          removeFile(join(runner, ownershipFile))
          if (owner.created) rmdirSync(runner)
        }
      })
      console.log('GigaAM removed. Config backups and any custom names file are available.')
      restart(agent)
      return
    }

    readConfig(configHint)
    const ffmpeg = commandPath('ffmpeg')
    const installation = owner ?? openRunner(runner, true)
    await installRunner(runner, installation, node, ffmpeg)
    const snapshot = readConfig(configHint)
    const voice = snapshot.config.voice
    const cloud = fallback ?? (voice?.gigaam?.fallback === 'none' ? 'none' : 'auto')
    console.log(cloud === 'none' ? 'Cloud speech recognition will be off.' :
      'After a local failure the recording goes to Loore or Groq if a key is set. Use --cloud-fallback none to keep recognition local.')
    if (await consent(`Enable GigaAM in ${snapshot.target}?`, yes)) {
      assertOwnership(runner, installation)
      const backup = configure(configHint, runner, node, cloud, ffmpeg, snapshot)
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
    console.error(error instanceof SetupError ? `GigaAM setup [${error.code}]: ${error.message}` :
      'GigaAM setup [SETUP_IO]: Setup could not finish. Check file permissions and available space, then run the command again.')
    process.exitCode = 1
  }
}
