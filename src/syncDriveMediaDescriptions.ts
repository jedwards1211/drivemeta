/* eslint-disable no-console */
/**
 * Recursively walks a directory inside the local Google Drive for desktop
 * folder and copies each image or video's embedded caption/description (IPTC,
 * XMP, EXIF or QuickTime, as read by exiftool) into the file's Google Drive
 * `description`.
 *
 * This is the implementation of the `sync-to-drive` CLI command; see
 * ./commands/sync-to-drive.ts for the CLI options.
 *
 * OAuth client credentials (a "Desktop app" client JSON from Google Cloud
 * Console) are read from ~/.config/sync-drive-media-descriptions/credentials.json
 * and the OAuth token is cached in token.json in the same directory. These are
 * deliberately kept out of the project directory so a Drive-scoped token never
 * ends up in git.
 *
 * Requires `exiftool` on the PATH. The Drive file ID for each local file is
 * read from metadata that Google Drive for desktop sets on every synced file:
 * the `com.google.drivefs.item-id#S` extended attribute on macOS, or the
 * `user.drive.id` NTFS alternate data stream on Windows.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { drive as googleDrive, type drive_v3 } from '@googleapis/drive'
import { Credentials, OAuth2Client } from 'google-auth-library'
import { createLimiter } from './limit.ts'
import { googleApiError, httpErrorInfo, withRetry } from './retry.ts'

const execFileAsync = promisify(execFile)

const SCOPES = ['https://www.googleapis.com/auth/drive']

const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set(
  [
    'jpg',
    'jpeg',
    'jpe',
    'heic',
    'heif',
    'hif',
    'avif',
    'png',
    'gif',
    'webp',
    'tif',
    'tiff',
    'bmp',
    'jxl',
    'psd',
    // raw formats
    'dng',
    'cr2',
    'cr3',
    'crw',
    'nef',
    'nrw',
    'arw',
    'srf',
    'sr2',
    'raf',
    'orf',
    'rw2',
    'pef',
    'srw',
    'x3f',
    '3fr',
    'iiq',
    'rwl',
    // video formats
    'mov',
    'mp4',
    'm4v',
    '3gp',
    '3g2',
    'avi',
    'mkv',
    'mts',
    'm2ts',
  ].map((e) => `.${e}`)
)

/**
 * Metadata fields that may hold a caption/description, in priority order.
 * - XMP-dc:Description: Apple Photos (on export), Lightroom, Capture One,
 *   Bridge, digiKam, etc.
 * - IPTC:Caption-Abstract: Apple Photos, Photo Mechanic, older Adobe apps
 * - XMP-acdsee:Caption: ACDSee
 * - EXIF:ImageDescription / XMP-tiff:ImageDescription: many apps, Windows
 * - EXIF:XPComment / EXIF:XPSubject: Windows Explorer "Comments"/"Subject"
 * - EXIF:UserComment / XMP-exif:UserComment: some apps
 * - PNG:Description / PNG:Comment: PNG text chunks
 * - File:Comment: JPEG COM segment
 * - Keys:Description: QuickTime (com.apple.quicktime.description), written by
 *   iPhone, Apple Photos, Final Cut
 * - ItemList:Description / ItemList:Comment: MP4 \xa9des / \xa9cmt, written by
 *   iTunes-style taggers, ffmpeg, HandBrake
 * - UserData:Description / UserData:Comment: older QuickTime
 */
const DESCRIPTION_TAGS: readonly string[] = [
  'XMP-dc:Description',
  'IPTC:Caption-Abstract',
  'Keys:Description',
  'ItemList:Description',
  'UserData:Description',
  'XMP-acdsee:Caption',
  'EXIF:ImageDescription',
  'XMP-tiff:ImageDescription',
  'EXIF:XPComment',
  'EXIF:XPSubject',
  'EXIF:UserComment',
  'XMP-exif:UserComment',
  'PNG:Description',
  'PNG:Comment',
  'File:Comment',
  'ItemList:Comment',
  'UserData:Comment',
]

/**
 * Boilerplate that cameras/phones stuff into description fields; ignored.
 */
const JUNK_DESCRIPTIONS: readonly RegExp[] = [
  /^\s*$/,
  /^(OLYMPUS DIGITAL CAMERA|SONY DSC|DCIM\\?\d*|DIGITAL CAMERA|KONICA MINOLTA DIGITAL CAMERA|MINOLTA DIGITAL CAMERA|SAMSUNG|default|Screenshot|Created with GIMP|LEAD Technologies.*|AppleMark)\s*$/i,
  /^(ASCII|UNICODE)?\0*$/,
  /^[\s\0]+$/,
]

/** Shape of the OAuth client JSON downloaded from Google Cloud Console. */
interface ClientCredentialsFile {
  installed?: ClientCredentials
  web?: ClientCredentials
}
interface ClientCredentials {
  client_id: string
  client_secret: string
}

/** One object of `exiftool -j -G1` output: `"Group:Tag": value`. */
type ExiftoolResult = Record<string, unknown> & { SourceFile: string }

interface EmbeddedDescription {
  /** the exiftool `Group:Tag` the value came from */
  tag: string
  value: string
}

interface Counts {
  updated: number
  unchanged: number
  noDescription: number
  errors: number
}

export interface SyncDriveMediaDescriptionsOptions {
  /** directory inside the local Google Drive for desktop folder */
  dir: string
  /** log every exiftool / file ID lookup / Drive API call */
  verbose?: boolean
  /** don't actually update Drive */
  dryRun?: boolean
  /** update even if Drive description already matches */
  force?: boolean
}

let verbose = false
const configDir: string = path.join(
  os.homedir(),
  '.config',
  'sync-drive-media-descriptions'
)
const credentialsPath: string = path.join(configDir, 'credentials.json')
const tokenPath: string = path.join(configDir, 'token.json')

function log(...args: unknown[]): void {
  if (verbose) console.log(...args)
}
function logError(...args: unknown[]): void {
  console.error(...args)
}

/** Logger that prefixes every message with `[file]`. */
interface FileLogger {
  /** only printed with -v */
  verbose(message: string): void
  /** always printed to stdout */
  info(message: string): void
  /** always printed to stderr */
  error(message: string): void
}

function fileLogger(file: string): FileLogger {
  const prefix = `[${file}]`
  return {
    verbose: (message) => log(prefix, message),
    info: (message) => console.log(prefix, message),
    error: (message) => logError(prefix, message),
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const { status, data } = httpErrorInfo(err)
    const message = googleApiError(data)?.message
    if (message) return status ? `HTTP ${status}: ${message}` : message
    return err.message
  }
  return String(err)
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

async function getAuth(): Promise<OAuth2Client> {
  let credentialsFile: ClientCredentialsFile
  try {
    credentialsFile = JSON.parse(await fs.readFile(credentialsPath, 'utf8'))
  } catch (err) {
    throw new Error(
      `failed to read OAuth client credentials from ${credentialsPath}: ${errorMessage(
        err
      )}\n` +
        `Create a "Desktop app" OAuth client in Google Cloud Console (with the Drive API enabled) ` +
        `and download its JSON to that path.`
    )
  }
  const credentials = credentialsFile.installed ?? credentialsFile.web
  if (!credentials) {
    throw new Error(
      `${credentialsPath} has no "installed" or "web" OAuth client section`
    )
  }
  const { client_id, client_secret } = credentials

  try {
    const token: Credentials = JSON.parse(await fs.readFile(tokenPath, 'utf8'))
    const granted = (token.scope ?? '').split(/\s+/)
    if (SCOPES.every((s) => granted.includes(s))) {
      const client = new OAuth2Client(client_id, client_secret)
      client.setCredentials(token)
      client.on(
        'tokens',
        (t: Credentials) => void saveToken({ ...token, ...t })
      )
      return client
    }
    log(`cached token at ${tokenPath} lacks required scopes; re-authorizing`)
  } catch {
    // no cached token
  }

  // Use a loopback redirect on an ephemeral port.
  const server = http.createServer()
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port)
    )
  )
  const redirectUri = `http://127.0.0.1:${port}`
  const client = new OAuth2Client(client_id, client_secret, redirectUri)
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  })

  let code: string
  try {
    code = await new Promise<string>((resolve, reject) => {
      server.on(
        'request',
        (req: http.IncomingMessage, res: http.ServerResponse) => {
          const params = new URL(req.url ?? '/', redirectUri).searchParams
          const code = params.get('code')
          const error = params.get('error')
          res.end(
            code ?
              'Authorization successful. You can close this tab.'
            : `Authorization failed: ${error}`
          )
          if (code) resolve(code)
          else if (error) reject(new Error(`authorization failed: ${error}`))
        }
      )
      console.log(
        `Opening browser to authorize Google Drive access:\n${authUrl}`
      )
      openBrowser(authUrl)
    })
  } finally {
    server.close()
  }

  const { tokens } = await client.getToken(code)
  client.setCredentials(tokens)
  await saveToken(tokens)
  client.on('tokens', (t: Credentials) => void saveToken({ ...tokens, ...t }))
  return client
}

/** Opens `url` in the default browser, if possible. */
function openBrowser(url: string): void {
  // On Windows, not `cmd /c start`, which would treat the &s in the URL as
  // command separators.
  const [command, args]: [string, string[]] =
    process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ?
      ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : ['xdg-open', [url]]
  execFile(command, args, (err) => {
    if (err) console.log('(Open the URL above manually.)')
  })
}

async function saveToken(token: Credentials): Promise<void> {
  await fs.mkdir(path.dirname(tokenPath), { recursive: true })
  await fs.writeFile(tokenPath, JSON.stringify(token, null, 2), { mode: 0o600 })
  log(`saved OAuth token to ${tokenPath}`)
}

// ---------------------------------------------------------------------------
// Local file helpers
// ---------------------------------------------------------------------------

async function* walk(root: string, dir: string = root): AsyncGenerator<string> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    fileLogger(path.relative(root, dir) || '.').error(
      `error reading directory: ${errorMessage(err)}`
    )
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(root, full)
    else if (
      entry.isFile() &&
      MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      yield full
    }
  }
}

async function getDriveFileId(
  file: string,
  logger: FileLogger
): Promise<string> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error(
      `getting Google Drive file IDs is only supported on macOS and Windows (Google Drive for desktop isn't available for ${process.platform})`
    )
  }
  let id: string | undefined
  try {
    id =
      process.platform === 'win32' ?
        await getDriveFileIdWindows(file, logger)
      : await getDriveFileIdMacOS(file, logger)
  } catch {
    // handled below
  }
  if (!id) {
    throw new Error(
      `no Google Drive file ID found (is this file inside the Google Drive for desktop folder?)`
    )
  }
  return id
}

/** Reads the `com.google.drivefs.item-id#S` extended attribute. */
async function getDriveFileIdMacOS(
  file: string,
  logger: FileLogger
): Promise<string> {
  const args = ['-p', 'com.google.drivefs.item-id#S', file]
  logger.verbose(`xattr ${args.map(shellQuote).join(' ')}`)
  const { stdout } = await execFileAsync('xattr', args)
  return stdout.trim()
}

/**
 * Reads the `user.drive.id` NTFS alternate data stream. Node passes the path
 * straight to CreateFileW, which supports the `file:stream` syntax.
 */
async function getDriveFileIdWindows(
  file: string,
  logger: FileLogger
): Promise<string> {
  const stream = `${file}:user.drive.id`
  logger.verbose(`read ${stream}`)
  const content = await fs.readFile(stream, 'utf8')
  return content.replace(/^\uFEFF/, '').trim()
}

async function* chunks<T>(
  items: AsyncIterable<T>,
  size: number
): AsyncGenerator<T[]> {
  let chunk: T[] = []
  for await (const item of items) {
    chunk.push(item)
    if (chunk.length >= size) {
      yield chunk
      chunk = []
    }
  }
  if (chunk.length) yield chunk
}

/**
 * Reads the embedded descriptions of `files` with a single exiftool run.
 *
 * @returns for each file, its description, `undefined` if it has none, or the
 * Error exiftool reported for it.
 */
async function getEmbeddedDescriptions(
  files: readonly string[]
): Promise<Map<string, EmbeddedDescription | undefined | Error>> {
  const args = [
    '-j',
    // don't scan to end of file for trailers (fewer reads of online-only
    // Drive files). Not -fast2: that stops at QuickTime mdat, and many videos
    // store their metadata after it.
    '-fast',
    '-G1',
    '-charset',
    'UTF8',
    ...DESCRIPTION_TAGS.map((t) => `-${t}`),
    // end of options, so file names starting with - aren't parsed as options
    '--',
    ...files,
  ]
  log(`exiftool ${args.map(shellQuote).join(' ')}`)
  let stdout: string
  let stderr = ''
  try {
    ;({ stdout } = await execFileAsync('exiftool', args, {
      maxBuffer: 64 * 1024 * 1024,
    }))
  } catch (err) {
    // exiftool exits nonzero if any file fails, but still outputs JSON for
    // the files it could read
    const e = err as { stdout?: string; stderr?: string }
    stderr = e.stderr?.trim() ?? ''
    if (!e.stdout?.trim()) {
      throw new Error(`exiftool failed: ${stderr || errorMessage(err)}`)
    }
    stdout = e.stdout
  }
  const results = new Map(
    (JSON.parse(stdout) as ExiftoolResult[]).map((r) => [r.SourceFile, r])
  )
  const stderrLines = stderr.split(/\r?\n/)
  return new Map(
    files.map((file): [string, EmbeddedDescription | undefined | Error] => {
      const result = results.get(file)
      if (!result) {
        const line = stderrLines.find((l) => l.includes(file))
        return [
          file,
          new Error(`exiftool failed: ${line ?? (stderr || 'no output')}`),
        ]
      }
      const error = Object.entries(result).find(([k]) => /(^|:)Error$/.test(k))
      if (error) return [file, new Error(`exiftool: ${String(error[1])}`)]
      return [file, findDescription(result)]
    })
  )
}

function findDescription(
  result: ExiftoolResult
): EmbeddedDescription | undefined {
  // With -G1, keys are like "XMP-dc:Description", "IPTC:Caption-Abstract",
  // "IFD0:ImageDescription", "ExifIFD:UserComment". Match on tag name and
  // group so EXIF tags in any IFD are found.
  const byTag = Object.entries(result).filter(([k]) => k.includes(':'))
  for (const wanted of DESCRIPTION_TAGS) {
    const [wantGroup, wantTag] = wanted.split(':')
    const match = byTag.find(([key]) => {
      const [group, tag] = key.split(':')
      if (tag !== wantTag) return false
      if (wantGroup === 'EXIF') return /^(IFD\d|ExifIFD|EXIF)$/.test(group)
      if (wantGroup === 'PNG') return group.startsWith('PNG')
      return group === wantGroup
    })
    if (!match) continue
    const value = String(match[1]).trim()
    if (JUNK_DESCRIPTIONS.some((re) => re.test(value))) continue
    return { tag: match[0], value }
  }
  return undefined
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** Max files per exiftool run. */
const EXIFTOOL_BATCH_SIZE = parseInt(process.env.EXIFTOOL_BATCH_SIZE || '100')

/** Max files whose Drive requests are in flight at once. */
const GOOGLE_DRIVE_CONCURRENCY = parseInt(
  process.env.GOOGLE_DRIVE_CONCURRENCY || '8'
)

interface SyncFlags {
  force: boolean
  dryRun: boolean
}

async function syncFile(
  drive: drive_v3.Drive,
  file: string,
  description: EmbeddedDescription,
  logger: FileLogger,
  counts: Counts,
  { force, dryRun }: SyncFlags
): Promise<void> {
  const fileId = await getDriveFileId(file, logger)

  const onRetry = (err: unknown, attempt: number, delayMs: number) =>
    logger.verbose(
      `attempt ${attempt} failed (${errorMessage(err)}); retrying in ${(
        delayMs / 1000
      ).toFixed(1)}s`
    )

  if (!force) {
    const getParams: drive_v3.Params$Resource$Files$Get = {
      fileId,
      fields: 'id,name,description',
      supportsAllDrives: true,
    }
    logger.verbose(`drive.files.get ${JSON.stringify(getParams)}`)
    const { data } = await withRetry(() => drive.files.get(getParams), {
      onRetry,
    })
    if ((data.description ?? '') === description.value) {
      logger.verbose('Drive description already up to date')
      counts.unchanged++
      return
    }
  }

  const updateParams: drive_v3.Params$Resource$Files$Update = {
    fileId,
    fields: 'id,description',
    supportsAllDrives: true,
    requestBody: { description: description.value },
  }
  if (dryRun) {
    logger.info(`[dry run] would update: ${JSON.stringify(description.value)}`)
    logger.verbose(
      `[dry run] drive.files.update ${JSON.stringify(updateParams)}`
    )
  } else {
    logger.verbose(`drive.files.update ${JSON.stringify(updateParams)}`)
    // setting the description is idempotent, so it's safe to retry
    await withRetry(() => drive.files.update(updateParams), { onRetry })
    logger.info('updated')
  }
  counts.updated++
}

export async function syncDriveMediaDescriptions({
  dir,
  verbose: _verbose = false,
  dryRun = false,
  force = false,
}: SyncDriveMediaDescriptionsOptions): Promise<void> {
  verbose = _verbose
  const root = path.resolve(dir)
  const stat = await fs.stat(root).catch(() => undefined)
  if (!stat?.isDirectory()) {
    logError(`error: not a directory: ${root}`)
    process.exitCode = 2
    return
  }

  const auth = await getAuth()
  // http2 multiplexes the concurrent requests over a single connection
  const drive = googleDrive({ version: 'v3', auth, http2: true })

  const counts: Counts = {
    updated: 0,
    unchanged: 0,
    noDescription: 0,
    errors: 0,
  }
  const fail = (logger: FileLogger, err: unknown) => {
    counts.errors++
    logger.error(`error: ${errorMessage(err)}`)
  }

  const limit = createLimiter(GOOGLE_DRIVE_CONCURRENCY)
  const tasks: Promise<void>[] = []

  for await (const files of chunks(walk(root), EXIFTOOL_BATCH_SIZE)) {
    const loggers = files.map((file) => fileLogger(path.relative(root, file)))
    let descriptions: Map<string, EmbeddedDescription | undefined | Error>
    try {
      descriptions = await getEmbeddedDescriptions(files)
    } catch (err) {
      for (const logger of loggers) fail(logger, err)
      continue
    }
    files.forEach((file, i) => {
      const logger = loggers[i]
      const description = descriptions.get(file)
      if (description instanceof Error) {
        fail(logger, description)
      } else if (!description) {
        logger.verbose('no embedded description; skipping')
        counts.noDescription++
      } else {
        logger.verbose(
          `found ${description.tag}: ${JSON.stringify(description.value)}`
        )
        tasks.push(
          limit(() =>
            syncFile(drive, file, description, logger, counts, {
              force,
              dryRun,
            })
          ).catch((err: unknown) => fail(logger, err))
        )
      }
    })
    // Backpressure: run exiftool on the next chunk while Drive requests for
    // this one are in flight, but don't get further ahead than that.
    await limit.waitForPendingAtMost(EXIFTOOL_BATCH_SIZE)
  }
  await Promise.all(tasks)

  console.log(
    `${dryRun ? 'would update' : 'updated'}: ${counts.updated}, ` +
      `already up to date: ${counts.unchanged}, ` +
      `no embedded description: ${counts.noDescription}, ` +
      `errors: ${counts.errors}`
  )
  if (counts.errors) process.exitCode = 1
}
