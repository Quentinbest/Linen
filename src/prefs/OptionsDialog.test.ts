import { describe, expect, it } from 'vitest'
import { extensionOrigin, isExpectedExtensionOrigin } from './OptionsDialog.svelte'

describe('OptionsDialog strict extension origin check', () => {
  it('accepts exact matching extension origin', () => {
    const expected = extensionOrigin('org.example.foo')
    expect(expected).toBe('linen-ext://org.example.foo')
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foo', expected)).toBe(true)
  })

  it('rejects prefix-matching sibling extension origins', () => {
    const expected = extensionOrigin('org.example.foo')
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foo.evil', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foobar', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foo-2', expected)).toBe(false)
  })

  it('rejects trailing paths, ports, other schemes, opaque origins, and empty ids', () => {
    const expected = extensionOrigin('org.example.foo')
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foo/', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('linen-ext://org.example.foo:443', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('https://org.example.foo', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('null', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('', expected)).toBe(false)
    expect(isExpectedExtensionOrigin('linen-ext://', extensionOrigin(''))).toBe(false)
    expect(isExpectedExtensionOrigin('https://example.org', 'https://example.org')).toBe(false)
  })
})
