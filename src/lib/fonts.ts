import * as opentype from 'opentype.js'

import type { BundledFontSource, FontAsset, FontSource, StoredFontRecord } from '../types'

export async function loadBundledFonts(sources: BundledFontSource[]): Promise<FontAsset[]> {
  const assets = await Promise.all(
    sources.map(async (source) => {
      const response = await fetch(source.url)

      if (!response.ok) {
        throw new Error(`Bundled font "${source.name}" could not be loaded.`)
      }

      const bytes = await response.arrayBuffer()

      return {
        id: source.id,
        name: source.name,
        family: source.family,
        style: source.style,
        source: 'bundled',
        bytes,
      } satisfies FontAsset
    }),
  )

  return assets
}

export function parseFontAsset(
  bytes: ArrayBuffer,
  fallbackName: string,
  source: FontSource,
  id: string,
): FontAsset {
  const parsed = opentype.parse(bytes.slice(0))
  const englishNames = parsed.names as unknown as Record<string, { en?: string } | undefined>
  const family =
    englishNames.fullName?.en ??
    englishNames.preferredFontFamily?.en ??
    englishNames.fontFamily?.en ??
    fallbackName
  const style =
    englishNames.preferredFontSubfamily?.en ??
    englishNames.fontSubfamily?.en ??
    (source === 'local' ? 'Imported local font' : 'Uploaded font')

  return {
    id,
    name: family,
    family,
    style,
    source,
    bytes,
  }
}

export function fromStoredFont(record: StoredFontRecord): FontAsset {
  return {
    id: record.id,
    name: record.name,
    family: record.family,
    style: record.style,
    source: record.source,
    bytes: record.bytes,
  }
}

export function toStoredFontRecord(font: FontAsset): StoredFontRecord {
  if (font.source === 'bundled') {
    throw new Error('Bundled fonts should not be persisted as custom records.')
  }

  return {
    id: font.id,
    name: font.name,
    family: font.family,
    style: font.style,
    source: font.source,
    bytes: font.bytes,
    createdAt: new Date().toISOString(),
  }
}
