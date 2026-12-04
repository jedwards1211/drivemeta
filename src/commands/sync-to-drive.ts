/* eslint-disable no-console */
import type { ArgumentsCamelCase, Argv, CommandModule } from 'yargs'

type SyncToDriveArgs =
  ReturnType<typeof builder> extends Argv<infer T> ? T : never

export const command = 'sync-to-drive <dir>'

export const describe =
  "Copy each image or video's embedded caption/description into its Google Drive description"

export function builder(yargs: Argv) {
  return yargs
    .positional('dir', {
      type: 'string',
      describe: 'directory inside the local Google Drive for desktop folder',
      demandOption: true,
    })
    .option('verbose', {
      alias: 'v',
      type: 'boolean',
      default: false,
      describe: 'log every exiftool / file ID lookup / Drive API call',
    })
    .option('dry-run', {
      alias: 'n',
      type: 'boolean',
      default: false,
      describe: "don't actually update Drive",
    })
    .option('force', {
      alias: 'f',
      type: 'boolean',
      default: false,
      describe: 'update even if Drive description already matches',
    })
}

export async function handler({
  dir,
  verbose,
  dryRun,
  force,
}: ArgumentsCamelCase<SyncToDriveArgs>): Promise<void> {
  // Imported lazily so that loading the root CLI (e.g. for --help) doesn't
  // have to load googleapis.
  const { syncDriveMediaDescriptions, errorMessage } =
    await import('../syncDriveMediaDescriptions.ts')
  try {
    await syncDriveMediaDescriptions({ dir, verbose, dryRun, force })
  } catch (err) {
    console.error(`error: ${errorMessage(err)}`)
    process.exitCode = 1
  }
}

const syncToDrive: CommandModule<object, SyncToDriveArgs> = {
  command,
  describe,
  builder,
  handler,
}
export default syncToDrive
