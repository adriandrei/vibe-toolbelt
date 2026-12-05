import { describe, it, expect } from 'vitest'
import { JsonDataError, MAX_COLUMNS, jsonCellValue, jsonRowValues, jsonTablePlan, parseJsonRecords } from './sqlJson'

describe('parseJsonRecords', () => {
    it('reads an array, a single object and JSON Lines', () => {
        expect(parseJsonRecords('[{"a":1},{"a":2}]')).toEqual({ records: [{ a: 1 }, { a: 2 }], format: 'array' })
        expect(parseJsonRecords('{"a":1}')).toEqual({ records: [{ a: 1 }], format: 'object' })
        expect(parseJsonRecords('{"a":1}\n{"a":2}\r\n\n{"a":3}\n')).toEqual({ records: [{ a: 1 }, { a: 2 }, { a: 3 }], format: 'lines' })
        expect(parseJsonRecords(`${String.fromCharCode(0xfeff)}[{"a":1}]`).records).toEqual([{ a: 1 }])
    })

    it('reads .jsonl files as JSON Lines, even with one line', () => {
        expect(parseJsonRecords('{"a":1}\n', { lines: true })).toEqual({ records: [{ a: 1 }], format: 'lines' })
    })

    it('explains what’s wrong', () => {
        expect(() => parseJsonRecords('')).toThrow(JsonDataError)
        expect(() => parseJsonRecords('   ')).toThrow(/empty/)
        expect(() => parseJsonRecords('[]')).toThrow(/array is empty/)
        expect(() => parseJsonRecords('42')).toThrow(/The JSON is a number/)
        expect(() => parseJsonRecords('"text"')).toThrow(/The JSON is a string/)
        expect(() => parseJsonRecords('null')).toThrow(/The JSON is null/)
        expect(() => parseJsonRecords('[{"a":1},')).toThrow(/^This isn’t valid JSON: /)
        // Looks like JSON Lines: the bad line is named
        expect(() => parseJsonRecords('{"a":1}\n{"a":2}\n{"a":\n')).toThrow(/^Line 3 isn’t valid JSON: /)
        expect(() => parseJsonRecords('{"a":1}\n\nnope', { lines: true })).toThrow(/^Line 3 isn’t valid JSON/)
    })
})

describe('jsonTablePlan', () => {
    it('makes a column for every key, in the order they first appear', () => {
        const plan = jsonTablePlan([{ id: 1, name: 'Ada' }, { id: 2, email: 'b@x.test' }, null, { name: 'Cy', id: 3 }])
        expect(plan.shape).toBe('objects')
        expect(plan.columns.map((c) => [c.name, c.type])).toEqual([['id', 'INTEGER'], ['name', 'TEXT'], ['email', 'TEXT']])
    })

    it('infers types: integers, reals, booleans, strings, nested JSON and mixes', () => {
        const plan = jsonTablePlan([
            { i: 1, r: 1, b: true, s: 'x', o: { k: 1 }, a: [1, 2], mixed: 1, n: null },
            { i: 2, r: 2.5, b: false, s: '2', o: null, a: [], mixed: 'one', n: null },
        ])
        const byName = Object.fromEntries(plan.columns.map((c) => [c.name, c]))
        expect(byName.i).toMatchObject({ type: 'INTEGER', json: false })
        expect(byName.r).toMatchObject({ type: 'REAL', json: false })
        expect(byName.b).toMatchObject({ type: 'INTEGER', json: false })
        expect(byName.s).toMatchObject({ type: 'TEXT', json: false })
        expect(byName.o).toMatchObject({ type: 'TEXT', json: true, path: '$.k' })
        expect(byName.a).toMatchObject({ type: 'TEXT', json: true, path: '$[0]' })
        expect(byName.mixed).toMatchObject({ type: 'TEXT', json: false })
        expect(byName.n).toMatchObject({ type: 'TEXT', json: false, path: null })
    })

    it('quotes example paths for keys that aren’t plain names', () => {
        expect(jsonTablePlan([{ meta: { 'first name': 'Ada' } }]).columns[0].path).toBe('$."first name"')
    })

    it('renames blank and clashing keys (SQLite ignores case)', () => {
        const plan = jsonTablePlan([{ '': 1, id: 2, ID: 3, ' spaced  key ': 4 }])
        expect(plan.columns.map((c) => c.name)).toEqual(['column_1', 'id', 'ID_2', 'spaced key'])
        expect(plan.columns.map((c) => c.key)).toEqual(['', 'id', 'ID', ' spaced  key '])
    })

    it('puts anything other than objects in a "value" column', () => {
        expect(jsonTablePlan([1, 2, 3]).columns).toEqual([{ name: 'value', key: null, type: 'INTEGER', json: false, path: null }])
        expect(jsonTablePlan([[1, 2], [3]]).columns[0]).toMatchObject({ name: 'value', type: 'TEXT', json: true, path: '$[0]' })
        expect(jsonTablePlan([{ a: 1 }, 'x']).shape).toBe('values')
    })

    it('refuses tables without columns or with too many', () => {
        expect(() => jsonTablePlan([{}, {}])).toThrow(/no keys/)
        const wide = Object.fromEntries(Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => [`k${i}`, i]))
        expect(() => jsonTablePlan([wide])).toThrow(/2,001 different keys/)
    })
})

describe('jsonCellValue and jsonRowValues', () => {
    it('stores nested values as JSON text and booleans as 1/0', () => {
        expect(jsonCellValue({ city: 'Paris' }, 'TEXT')).toBe('{"city":"Paris"}')
        expect(jsonCellValue([1, 'two'], 'TEXT')).toBe('[1,"two"]')
        expect(jsonCellValue(true, 'INTEGER')).toBe(1)
        expect(jsonCellValue(false, 'INTEGER')).toBe(0)
        expect(jsonCellValue(true, 'TEXT')).toBe('true')
        expect(jsonCellValue(2.5, 'REAL')).toBe(2.5)
        expect(jsonCellValue(7, 'TEXT')).toBe('7')
        expect(jsonCellValue(null, 'TEXT')).toBe(null)
        expect(jsonCellValue(undefined, 'INTEGER')).toBe(null)
    })

    it('lines values up with the columns, with NULL for missing keys', () => {
        const records = [{ id: 1, tags: ['a'], ok: true }, { id: 2 }, null]
        const plan = jsonTablePlan(records)
        expect(records.map((r) => jsonRowValues(r, plan))).toEqual([[1, '["a"]', 1], [2, null, null], [null, null, null]])
    })

    it('never reads inherited properties', () => {
        const plan = jsonTablePlan(JSON.parse('[{"constructor":"x","__proto__":"y"},{"a":1}]'))
        expect(plan.columns.map((c) => c.name)).toEqual(['constructor', '__proto__', 'a'])
        expect(jsonRowValues({ a: 1 }, plan)).toEqual([null, null, 1])
        expect(jsonRowValues(JSON.parse('{"constructor":"x","__proto__":"y"}'), plan)).toEqual(['x', 'y', null])
    })

    it('handles the "value" shape', () => {
        const plan = jsonTablePlan([1, { a: 1 }, 'x'])
        expect([1, { a: 1 }, 'x'].map((r) => jsonRowValues(r, plan))).toEqual([['1'], ['{"a":1}'], ['x']])
    })
})
