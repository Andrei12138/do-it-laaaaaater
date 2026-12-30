import { expect, it } from 'vitest'
import { parseLrc } from '../src/blog-music'
import { budgets, qualityFor, nextIndex } from '../src/listening'

it('applies LRC offsets to every timestamp, including negative delays', () => {
  expect(parseLrc('[offset:+500]\n[00:00][00:02]A').map(x => x.time)).toEqual([0,1.5])
  expect(parseLrc('[00:02]B\n[offset:-200]')[0].time).toBe(2.2)
})
it('honors explicit quality over automatic mobile and immersion defaults', () => {
  expect(qualityFor('auto',true,false)).toBe('eco')
  expect(qualityFor('auto',true,true)).toBe('high')
  expect(qualityFor('static',true,true)).toBe('static')
  expect(budgets[qualityFor('auto',false,false)].pixels).toBe(1200000)
})
it('wraps and skips the current song on shuffle', () => {
  expect(nextIndex(4,5,false)).toBe(0)
  expect(nextIndex(0,1,true)).toBe(0)
  for (const n of [0,.25,.5,.99]) expect(nextIndex(2,5,true,()=>n)).not.toBe(2)
})
