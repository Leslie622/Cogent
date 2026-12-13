#!/usr/bin/env node
import { resolve } from 'node:path'
import { verifyArtifactIndex } from './artifact.mjs'
const [root, expected] = process.argv.slice(2)
if (!root || !/^[a-f0-9]{64}$/.test(expected || '')) throw new Error('Usage: plugin:verify <plugin-root> <index-sha256>')
const index = await verifyArtifactIndex(resolve(root), expected)
console.log(JSON.stringify({ id: index.id, version: index.version, target: index.target, files: Object.keys(index.files).length, verified: true }))
