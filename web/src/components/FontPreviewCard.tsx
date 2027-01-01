import { useEffect, useState, type CSSProperties } from 'react'

import type { FontAsset } from '../types'

const FONT_PREVIEW_SAMPLE = 'The quick brown fox jumps over 123'

type FontPreviewCardProps = {
  font: FontAsset | null
}

export function FontPreviewCard({ font }: FontPreviewCardProps) {
  const [previewFamily, setPreviewFamily] = useState<string | null>(null)

  useEffect(() => {
    if (!font) {
      return undefined
    }

    const familyName = `preview-${font.id}`
    const face = new FontFace(familyName, font.bytes.slice(0))
    let cancelled = false
    let loadedFace: FontFace | null = null

    void face
      .load()
      .then((loaded) => {
        if (cancelled) {
          return
        }

        document.fonts.add(loaded)
        loadedFace = loaded
        setPreviewFamily(familyName)
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewFamily(null)
        }
      })

    return () => {
      cancelled = true
      setPreviewFamily(null)
      if (loadedFace) {
        document.fonts.delete(loadedFace)
      }
    }
  }, [font])

  const previewStyle = previewFamily ? ({ fontFamily: `"${previewFamily}", "Space Grotesk", sans-serif` } satisfies CSSProperties) : undefined

  return (
    <div className="font-preview-card">
      {font ? (
        <>
          <p className="font-preview-label">{font.name}</p>
          <div className="font-preview-sample" style={previewStyle}>
            <p>ABCDEFGHIJKLMNOPQRSTUVWXYZ</p>
            <p>{FONT_PREVIEW_SAMPLE}</p>
          </div>
        </>
      ) : (
        <p className="empty-state">Select a font from the library to preview it.</p>
      )}
    </div>
  )
}
