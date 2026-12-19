import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { envSchema } from './env.js'

const ALLOWED_UNDOCUMENTED_KEYS: readonly string[] = []

const documentedKeys = new Set(
  readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.match(/^([A-Z][A-Z0-9_]*)\s*=/)?.[1])
    .filter((key): key is string => key !== undefined),
)

describe('.env.example coverage', () => {
  it('documents every envSchema key unless explicitly allow-listed', () => {
    // envSchema is a z.object wrapped in a chain of .refine() calls, so each
    // layer is a ZodEffects. sourceType() unwraps all of them, where
    // innerType() would only remove the outermost one.
    const baseSchema = envSchema.sourceType()
    expect(baseSchema).toBeInstanceOf(z.ZodObject)

    const undocumentedKeys = Object.keys((baseSchema as z.AnyZodObject).shape).filter(
      (key) => !documentedKeys.has(key) && !ALLOWED_UNDOCUMENTED_KEYS.includes(key),
    )

    expect(undocumentedKeys).toEqual([])
  })
})
