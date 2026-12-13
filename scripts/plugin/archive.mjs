#!/usr/bin/env node
/** 已验证目录的可重复归档；不重编译、不将开发源码夹进 ZIP。 */
import { createWriteStream, existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { hashFile, verifyArtifactIndex, writeJsonAtomic } from './artifact.mjs'
const [rootArg, hashArg, outputArg] = process.argv.slice(2)
if (!rootArg || !/^[a-f0-9]{64}$/.test(hashArg || '')) throw new Error('Usage: plugin:archive <plugin-root> <index-sha256> [output.zip]')
const root = resolve(rootArg)
const index = await verifyArtifactIndex(root, hashArg)
const output = resolve(outputArg || join(dirname(root), `cogent-${index.version}-${index.target}.zip`))
if (existsSync(output)) throw new Error('Archive output already exists')
const require = createRequire(import.meta.url)
const archiver = require('archiver')
await new Promise((yes, no) => {
  const file = createWriteStream(output, { flags: 'wx' })
  const zip = archiver('zip', { zlib: { level: 3 } })
  file.once('close', yes); file.once('error', no); zip.once('error', no)
  zip.pipe(file); zip.directory(root, index.id); void zip.finalize()
})
const receipt = { id: index.id, version: index.version, target: index.target, archive: output, archiveSha256: await hashFile(output), indexSha256: hashArg }
await writeJsonAtomic(output + '.json', receipt)
console.log(JSON.stringify(receipt, null, 2))
