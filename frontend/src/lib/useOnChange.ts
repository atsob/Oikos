import { useState } from 'react'

const UNSET = Symbol('unset')

const same = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
    : Object.is(a, b)

/**
 * True on the render where `key` first appears or has changed since the last render
 * (an array is compared item by item, like an effect's dependencies).
 *
 * Use it to adjust state from props or loaded data while rendering, instead of in an
 * effect that sets state after the screen has already shown the old values:
 *
 *   if (useOnChange(accountId)) setSelected([])
 *
 * Only set this component's own state inside; side effects (server calls, DOM, the
 * parent's state) still belong in an effect.
 */
export function useOnChange(key: unknown): boolean {
  const [prev, setPrev] = useState<unknown>(UNSET)
  if (prev !== UNSET && same(prev, key)) return false
  setPrev(() => key)
  return true
}
