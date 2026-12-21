import { describe, expect, it } from 'vitest'
import { EMPTY_HISTORY, blockSize, commit, moveRect, rectBetween, redo, resizeRect, undo } from './redactImage'

describe('areas', () => {
    it('cover every pixel they touch, in any drag direction', () => {
        const rect = { x: 10, y: 5, w: 11, h: 16 }
        expect(rectBetween({ x: 10.9, y: 5.2 }, { x: 20.1, y: 20.5 }, 100, 100)).toEqual(rect)
        expect(rectBetween({ x: 20.1, y: 20.5 }, { x: 10.9, y: 5.2 }, 100, 100)).toEqual(rect)
    })

    it('stay inside the image and are never empty', () => {
        expect(rectBetween({ x: -50, y: -1 }, { x: 500, y: 500 }, 100, 60)).toEqual({ x: 0, y: 0, w: 100, h: 60 })
        expect(rectBetween({ x: 100, y: 60 }, { x: 130, y: 90 }, 100, 60)).toEqual({ x: 99, y: 59, w: 1, h: 1 })
        expect(moveRect({ x: 5, y: 5, w: 20, h: 10 }, -30, 200, 100, 60)).toEqual({ x: 0, y: 50, w: 20, h: 10 })
    })

    it('resize from a corner, also past the opposite one', () => {
        const rect = { id: 1, x: 20, y: 20, w: 20, h: 10 }
        expect(resizeRect(rect, 'se', 5, 5, 100, 100)).toEqual({ id: 1, x: 20, y: 20, w: 25, h: 15 })
        expect(resizeRect(rect, 'nw', -10, 4, 100, 100)).toEqual({ id: 1, x: 10, y: 24, w: 30, h: 6 })
        expect(resizeRect(rect, 'nw', 30, 0, 100, 100)).toEqual({ id: 1, x: 40, y: 20, w: 10, h: 10 })
    })

    it('use blocks too coarse to read text from', () => {
        // A 28 px high box around a line of text: two rows of blocks
        expect(blockSize({ w: 300, h: 28 }, 1920, 1080)).toBe(14)
        expect(blockSize({ w: 12, h: 12 }, 1920, 1080)).toBe(10)
        expect(blockSize({ w: 900, h: 600 }, 1920, 1080)).toBe(48)
        expect(blockSize({ w: 300, h: 300 }, 400, 400)).toBe(16)
    })
})

it('undoes and redoes, and a new change drops what was undone', () => {
    let history = commit(commit(EMPTY_HISTORY, ['a']), ['a', 'b'])
    history = undo(history)
    expect(history.areas).toEqual(['a'])
    expect(redo(history).areas).toEqual(['a', 'b'])
    history = commit(history, ['c'])
    expect(redo(history)).toBe(history)
    expect(undo(undo(history)).areas).toEqual([])
    expect(undo(EMPTY_HISTORY)).toBe(EMPTY_HISTORY)
})
