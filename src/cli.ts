#!/usr/bin/env node
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import syncToDrive from './commands/sync-to-drive.ts'

void yargs(hideBin(process.argv))
  .scriptName('drivemeta')
  .command(syncToDrive)
  .demandCommand(1, 'Please specify a command')
  .strict()
  .help()
  .alias('h', 'help')
  .alias('V', 'version')
  .parseAsync()
