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
 * read from the `com.google.drivefs.item-id#S` extended attribute that
 * Google Drive for desktop sets on every synced file.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { google, type drive_v3 } from 'googleapis'
import type { Credentials, OAuth2Client } from 'google-auth-library'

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

/** Error shape thrown by gaxios (used by googleapis) for HTTP errors. */
interface GaxiosLikeError {
  message: string
  response?: { data?: { error?: { message?: string } } }
}

export interface SyncDriveMediaDescriptionsOptions {
  /** directory inside the local Google Drive for desktop folder */
  dir: string
  /** log every exiftool / xattr / Drive API call */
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
    const gaxios = err as GaxiosLikeError
    return gaxios.response?.data?.error?.message ?? err.message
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
      const client = new google.auth.OAuth2(client_id, client_secret)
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
  const client = new google.auth.OAuth2(client_id, client_secret, redirectUri)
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
      execFile('open', [authUrl], (err) => {
        if (err) console.log('(Open the URL above manually.)')
      })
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
  const args = ['-p', 'com.google.drivefs.item-id#S', file]
  logger.verbose(`xattr ${args.map(shellQuote).join(' ')}`)
  try {
    const { stdout } = await execFileAsync('xattr', args)
    return stdout.trim()
  } catch {
    throw new Error(
      `no Google Drive file ID found in extended attributes (is this file inside the Google Drive for desktop folder?)`
    )
  }
}

async function getEmbeddedDescription(
  file: string,
  logger: FileLogger
): Promise<EmbeddedDescription | undefined> {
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
    file,
  ]
  logger.verbose(`exiftool ${args.map(shellQuote).join(' ')}`)
  let stdout: string
  try {
    ;({ stdout } = await execFileAsync('exiftool', args, {
      maxBuffer: 16 * 1024 * 1024,
    }))
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim()
    throw new Error(`exiftool failed: ${stderr || errorMessage(err)}`)
  }
  const [result] = JSON.parse(stdout) as ExiftoolResult[]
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

async function syncFile(
  drive: drive_v3.Drive,
  file: string,
  logger: FileLogger,
  counts: Counts,
  { force, dryRun }: { force: boolean; dryRun: boolean }
): Promise<void> {
  const desc = await getEmbeddedDescription(file, logger)
  if (!desc) {
    logger.verbose('no embedded description; skipping')
    counts.noDescription++
    return
  }
  logger.verbose(`found ${desc.tag}: ${JSON.stringify(desc.value)}`)

  const fileId = await getDriveFileId(file, logger)

  if (!force) {
    const getParams: drive_v3.Params$Resource$Files$Get = {
      fileId,
      fields: 'id,name,description',
      supportsAllDrives: true,
    }
    logger.verbose(`drive.files.get ${JSON.stringify(getParams)}`)
    const { data } = await drive.files.get(getParams)
    if ((data.description ?? '') === desc.value) {
      logger.verbose('Drive description already up to date')
      counts.unchanged++
      return
    }
  }

  const updateParams: drive_v3.Params$Resource$Files$Update = {
    fileId,
    fields: 'id,description',
    supportsAllDrives: true,
    requestBody: { description: desc.value },
  }
  if (dryRun) {
    logger.info(`[dry run] would update: ${JSON.stringify(desc.value)}`)
    logger.verbose(
      `[dry run] drive.files.update ${JSON.stringify(updateParams)}`
    )
  } else {
    logger.verbose(`drive.files.update ${JSON.stringify(updateParams)}`)
    await drive.files.update(updateParams)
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
  const drive = google.drive({ version: 'v3', auth })

  const counts: Counts = {
    updated: 0,
    unchanged: 0,
    noDescription: 0,
    errors: 0,
  }

  for await (const file of walk(root)) {
    const logger = fileLogger(path.relative(root, file))
    try {
      await syncFile(drive, file, logger, counts, { force, dryRun })
    } catch (err) {
      counts.errors++
      logger.error(`error: ${errorMessage(err)}`)
    }
  }

  console.log(
    `${dryRun ? 'would update' : 'updated'}: ${counts.updated}, ` +
      `already up to date: ${counts.unchanged}, ` +
      `no embedded description: ${counts.noDescription}, ` +
      `errors: ${counts.errors}`
  )
  if (counts.errors) process.exitCode = 1
}
