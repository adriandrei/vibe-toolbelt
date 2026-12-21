import { describe, expect, it } from 'vitest'
import { rangeFill } from './range.js'

const fill = (...args) => rangeFill(...args)['--range-fill']

describe('rangeFill', () => {
    it('is the position of the value between min and max', () => {
        expect(fill(0, 0, 50)).toBe(0)
        expect(fill(25, 0, 50)).toBe(0.5)
        expect(fill(50, 0, 50)).toBe(1)
        expect(fill(0, -50, 50)).toBe(0.5)
    })

    it('stays between 0 and 1, also for empty ranges and values that are not numbers', () => {
        expect(fill(80, 0, 50)).toBe(1)
        expect(fill(-5, 0, 50)).toBe(0)
        expect(fill(3, 0, 0)).toBe(0) // a video whose length isn't known yet
        expect(fill(undefined, 0, 10)).toBe(0)
    })
})
