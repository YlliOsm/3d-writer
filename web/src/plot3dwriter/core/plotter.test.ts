import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { createStarterProject } from '../defaults'
import { createPlotterEngine } from './plotter'

async function loadFontBuffer(relativePath: string): Promise<ArrayBuffer> {
  const file = await readFile(new URL(relativePath, import.meta.url))
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
}

describe('plotter engine', () => {
  it('filters unsafe macro lines when strict safety mode is enabled', async () => {
    const fontBytes = await loadFontBuffer('../../../node_modules/@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff')
    const engine = createPlotterEngine([{ id: 'font-space-grotesk-bold', bytes: fontBytes }])
    const project = createStarterProject()

    project.blocks = [project.blocks[0]]
    project.blocks[0].text = 'TEST'
    project.machine.penUpCommand = 'M280 P0 S90\nM104 S220'
    project.machine.penDownCommand = 'G4 P50\nM109 S200'
    project.machine.safeMode = true

    const result = engine.buildPlot(project)

    expect(result.gcode).toContain('M280 P0 S90')
    expect(result.gcode).toContain('G4 P50')
    expect(result.gcode).not.toContain('M104 S220')
    expect(result.gcode).not.toContain('M109 S200')
    expect(result.warnings.some((warning) => warning.includes('unsafe macro line'))).toBe(true)
  })

  it('converts Y coordinates when bottom-left origin is selected', async () => {
    const fontBytes = await loadFontBuffer('../../../node_modules/@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff')
    const engine = createPlotterEngine([{ id: 'font-space-grotesk-bold', bytes: fontBytes }])
    const project = createStarterProject()

    project.blocks = [project.blocks[0]]
    project.blocks[0].text = 'I'
    project.machine.origin = 'bottom-left'

    const result = engine.buildPlot(project)

    expect(result.gcode).toMatch(/Y\d+/)
    expect(result.stats.pathCount).toBeGreaterThan(0)
  })
})
