import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeToolSchema } from '../lib/schema.js'

test('sanitizeToolSchema wraps DSH shorthand property map (including mode_prompt and empty {})', () => {
  const empty = sanitizeToolSchema({})
  assert.deepEqual(empty, { type: 'object', properties: {} })

  const modePrompt = sanitizeToolSchema({
    mode: { type: 'string', required: true, enum: ['project', 'creator-plus'] },
    action: { type: 'string', required: true, enum: ['read', 'write'] },
    text: { type: 'string' },
    type: { type: 'string' },
  })
  assert.equal(modePrompt.type, 'object')
  assert.deepEqual(modePrompt.required, ['mode', 'action'])
  assert.equal('required' in modePrompt.properties.mode, false)
  assert.equal('required' in modePrompt.properties.action, false)
  assert.equal(modePrompt.properties.type.type, 'string')
})

test('sanitizeToolSchema lifts draft-3 required:true and strips type:json', () => {
  const out = sanitizeToolSchema({
    type: 'object',
    properties: {
      payload: { type: 'json', required: true },
      count: { type: 'number', required: false },
    },
  })
  assert.deepEqual(out.required, ['payload'])
  assert.equal('type' in out.properties.payload, false)
  assert.equal('required' in out.properties.payload, false)
  assert.equal('required' in out.properties.count, false)
})

test('sanitizeToolSchema inlines local $ref pointers and breaks cycles', () => {
  const out = sanitizeToolSchema({
    type: 'object',
    $defs: {
      node: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          next: { $ref: '#/$defs/node' },
        },
      },
      leaf: { type: 'string', enum: ['a', 'b'] },
    },
    properties: {
      root: { $ref: '#/$defs/node' },
      tag: { $ref: '#/$defs/leaf' },
      external: { $ref: 'https://example.com/schema.json' },
      self: { $ref: '#' },
    },
  })
  const serialized = JSON.stringify(out)
  assert.equal(serialized.includes('"$ref"'), false)
  assert.equal(out.properties.tag.type, 'string')
  assert.deepEqual(out.properties.tag.enum, ['a', 'b'])
  assert.equal(out.properties.root.properties.label.type, 'string')
  assert.deepEqual(out.properties.root.properties.next, {})
  assert.deepEqual(out.properties.external, {})
  assert.deepEqual(out.properties.self, {})
})
