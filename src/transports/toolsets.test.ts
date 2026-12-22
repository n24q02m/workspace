import { describe, expect, it } from 'vitest'
import { currentToolsets, isToolEnabled, parseToolsetsHeader, runWithToolsets } from './toolsets.js'

describe('X-MCP-Toolsets header parsing and scoping', () => {
  it('returns undefined when header is omitted or blank', () => {
    expect(parseToolsetsHeader(undefined)).toBeUndefined()
    expect(parseToolsetsHeader('')).toBeUndefined()
    expect(parseToolsetsHeader(' ,  , ')).toBeUndefined()
  })

  it('normalizes comma-separated and repeated header values', () => {
    const parsed = parseToolsetsHeader(['Gmail, Calendar', ' DRIVE , '])
    expect(parsed).toEqual(new Set(['gmail', 'calendar', 'drive']))
  })

  it('allows all tools when no allowlist is active', () => {
    expect(currentToolsets()).toBeUndefined()
    expect(isToolEnabled('gmail')).toBe(true)
    expect(isToolEnabled('drive')).toBe(true)
    expect(isToolEnabled('config')).toBe(true)
  })

  it('filters domain tools while always keeping infra tools config and help', () => {
    const allow = parseToolsetsHeader('gmail,calendar')
    runWithToolsets(allow, () => {
      expect(isToolEnabled('gmail')).toBe(true)
      expect(isToolEnabled('Calendar')).toBe(true)
      expect(isToolEnabled('drive')).toBe(false)
      expect(isToolEnabled('docs')).toBe(false)
      expect(isToolEnabled('config')).toBe(true)
      expect(isToolEnabled('help')).toBe(true)
    })
    expect(currentToolsets()).toBeUndefined()
  })

  it('fails closed for unknown toolset names (only infra tools remain enabled)', () => {
    const allow = parseToolsetsHeader('nonexistent_domain')
    runWithToolsets(allow, () => {
      expect(isToolEnabled('gmail')).toBe(false)
      expect(isToolEnabled('config')).toBe(true)
      expect(isToolEnabled('help')).toBe(true)
    })
  })
})
