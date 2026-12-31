#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { compile } from './compile.mjs'

export async function cli(args) {
  const { values, positionals: [command, ...extra] } = parseArgs({
    args, allowPositionals: true,
    options: {
      config: { type: 'string' },
      into: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || !command) return {
    usage: 'd1works <command> [--config d1works.config.ts]',
    check: 'Validate migrations, declarations and compiled queries',
    generate: 'Generate migrations and query modules. Use --into <file.sql> for a blank custom migration.',
  }
  if (!['check', 'generate'].includes(command) || extra.length || (command !== 'generate' && values.into !== undefined))
    throw new Error('Expected d1works check or d1works generate [--into <file.sql>]')
  const config = values.config ?? ['d1works.config.ts', 'd1works.config.mjs'].find(existsSync)
  if (!config || !/\.(?:ts|mjs)$/.test(config)) throw new Error('Expected d1works.config.ts or d1works.config.mjs')
  return compile(resolve(config), command, values.into)
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    console.log(JSON.stringify(await cli(process.argv.slice(2)), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
