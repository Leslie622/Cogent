/** 随包字体角色真源：精确字节/真实family/缺字证据；不以目录存在冒充命中。 */
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
const require = createRequire(import.meta.url), fontkit = require('fontkit')
const bundledRoles = new URL('./font-roles.json', import.meta.url)
const canonicalRoles = new URL('../../../../shared/office-font-roles.json', import.meta.url)
export const FONT_ROLES_MANIFEST = JSON.parse(await readFile(existsSync(bundledRoles) ? bundledRoles : canonicalRoles, 'utf8'))
const manifest = FONT_ROLES_MANIFEST

export async function resolveFontRole(role, { fontsDir = process.env.COGENT_OFFICE_FONTS_DIR, weight = 'regular', text = '' } = {}) {
  if (!fontsDir) throw new Error('BUNDLED_FONT_DIRECTORY_REQUIRED')
  const selectedRole = manifest.aliases[role] ?? role, definition = manifest.roles[selectedRole]
  if (!definition || !definition[weight]) throw new Error(`FONT_ROLE_OR_WEIGHT_UNSUPPORTED: ${role}/${weight}`)
  const path = join(fontsDir, definition[weight]), bytes = await readFile(path), parsed = fontkit.create(bytes)
  if (parsed.familyName !== definition.family) throw new Error(`FONT_FAMILY_MISMATCH: ${parsed.familyName}/${definition.family}`)
  const missing = [...new Set([...text].filter(character => !/\s/u.test(character) && !parsed.hasGlyphForCodePoint(character.codePointAt(0))))]
  if (missing.length) throw new Error(`FONT_MISSING_GLYPHS: ${missing.join('')}`)
  return { role: selectedRole, requested: role, family: parsed.familyName, path, sha256: createHash('sha256').update(bytes).digest('hex'), missingGlyphs: missing }
}

export function typstFontRoles() {
  const string = value => JSON.stringify(value)
  return `// Explicit bundled family role mapping; compile with system fonts disabled.\n#let cogent-fonts = (${Object.entries(manifest.roles).map(([name, definition]) => `${name}: ${string(definition.family)}`).join(', ')})\n`
}

/** 静态打印只接受data字体；按任务明确选角色，避免读取系统字体或开放file/network源。 */
export async function htmlFontFaces(roles, options = {}) {
  if (!Array.isArray(roles) || roles.length < 1 || roles.length > 8) throw new Error('HTML_FONT_ROLES_REQUIRED')
  const faces = [], identities = []
  for (const role of [...new Set(roles)]) {
    const identity = await resolveFontRole(role, options)
    const family = JSON.stringify(role), bytes = await readFile(identity.path)
    faces.push(`@font-face{font-family:${family};font-style:${options.weight === 'italic' ? 'italic' : 'normal'};font-weight:${options.weight === 'bold' ? 700 : 400};src:url(data:font/ttf;base64,${bytes.toString('base64')}) format('truetype');}`)
    identities.push(identity)
  }
  return { css: faces.join('\n'), fonts: identities }
}
