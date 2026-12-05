import { describe, it, expect } from 'vitest'
import { columnTypeLabel, createExportWriter, formatResult, hex, storageClass, uniqueKeys, valueText } from './sqlExport'

const columns = ['id', 'name', 'note', 'score']
const rows = [
    [1, 'Ada', 'says "hi", twice', 9.5],
    [2, 'Bob', null, null],
    [9007199254740993n, '', 'two\nlines | pipe', -0.25],
]

describe('value helpers', () => {
    it('writes values as text', () => {
        expect(valueText(null)).toBe('')
        expect(valueText(12n)).toBe('12')
        expect(valueText(0.1 + 0.2)).toBe('0.30000000000000004')
        expect(valueText(new Uint8Array([0, 15, 255]))).toBe('000fff')
        expect(hex(new Uint8Array([]))).toBe('')
    })

    it('names storage classes', () => {
        expect([null, 1n, 1.5, 'x', new Uint8Array(1)].map(storageClass)).toEqual(['NULL', 'INTEGER', 'REAL', 'TEXT', 'BLOB'])
    })

    it('labels column types', () => {
        expect(columnTypeLabel(new Set(['INTEGER', 'NULL']))).toBe('INTEGER')
        expect(columnTypeLabel(['TEXT', 'REAL', 'INTEGER'])).toBe('INTEGER/REAL/TEXT')
        expect(columnTypeLabel(['NULL'])).toBe('NULL')
        expect(columnTypeLabel([])).toBe('')
    })

    it('makes JSON keys unique', () => {
        expect(uniqueKeys(['id', 'id', 'name', 'id'])).toEqual(['id', 'id_2', 'name', 'id_3'])
    })
})

describe('CSV export', () => {
    it('quotes only what needs it and tells NULL from empty text', () => {
        expect(formatResult('csv', columns, rows)).toBe(
            'id,name,note,score\r\n'
            + '1,Ada,"says ""hi"", twice",9.5\r\n'
            + '2,Bob,,\r\n'
            + '9007199254740993,"","two\nlines | pipe",-0.25\r\n'
        )
    })

    it('quotes values with leading or trailing spaces and odd column names', () => {
        expect(formatResult('csv', ['a b', 'c,d', ''], [[' x', 'y ', 'z']])).toBe('a b,"c,d",""\r\n" x","y ",z\r\n')
    })

    it('writes a header for an empty result', () => {
        expect(formatResult('csv', ['a', 'b'], [])).toBe('a,b\r\n')
    })
})

describe('JSON export', () => {
    it('writes an array of objects like JSON.stringify(…, null, 2)', () => {
        const text = formatResult('json', ['id', 'name'], [[1, 'Ada'], [2, null]])
        expect(text).toBe(JSON.stringify([{ id: 1, name: 'Ada' }, { id: 2, name: null }], null, 2))
        expect(formatResult('json', ['id'], [])).toBe('[]')
    })

    it('keeps big integers exact, writes BLOBs as hex and infinity like SQLite', () => {
        const text = formatResult('json', ['big', 'blob', 'inf', 'neg'], [[9007199254740993n, new Uint8Array([1, 255]), Infinity, -Infinity]])
        expect(text).toContain('"big": 9007199254740993,')
        expect(text).toContain('"blob": "01ff",')
        expect(text).toContain('"inf": 9e999,')
        expect(text).toContain('"neg": -9e999')
        expect(JSON.parse(text)[0].inf).toBe(Infinity)
    })

    it('renames repeated column names so no value is lost', () => {
        expect(JSON.parse(formatResult('json', ['id', 'id'], [[1, 2]]))).toEqual([{ id: 1, id_2: 2 }])
    })

    it('round-trips the sample rows', () => {
        const parsed = JSON.parse(formatResult('json', columns, rows.slice(0, 2)))
        expect(parsed).toEqual([
            { id: 1, name: 'Ada', note: 'says "hi", twice', score: 9.5 },
            { id: 2, name: 'Bob', note: null, score: null },
        ])
    })
})

describe('Markdown export', () => {
    it('writes a GitHub table, right-aligning numbers and escaping pipes and line breaks', () => {
        expect(formatResult('markdown', columns, rows, ['INTEGER', 'TEXT', 'TEXT', 'REAL'])).toBe(
            '| id | name | note | score |\n'
            + '| ---: | --- | --- | ---: |\n'
            + '| 1 | Ada | says "hi", twice | 9.5 |\n'
            + '| 2 | Bob | NULL | NULL |\n'
            + '| 9007199254740993 |  | two<br>lines \\| pipe | -0.25 |\n'
        )
    })

    it('right-aligns mixed numeric columns but not mixed text ones', () => {
        expect(formatResult('markdown', ['a', 'b'], [], ['INTEGER/REAL', 'INTEGER/TEXT'])).toBe('| a | b |\n| ---: | --- |\n')
    })
})

describe('createExportWriter', () => {
    it('counts rows and refuses unknown formats', () => {
        const writer = createExportWriter('csv', ['a'])
        writer.add([1])
        writer.add([2])
        expect(writer.count).toBe(2)
        expect(writer.finish()).toEqual(['a\r\n1\r\n2\r\n'])
        expect(() => createExportWriter('xml', ['a'])).toThrow(/Unknown export format/)
    })

    it('splits very large exports into pieces', () => {
        const writer = createExportWriter('csv', ['text'])
        const long = 'x'.repeat(1024 * 1024)
        for (let i = 0; i < 20; i++) writer.add([long])
        const pieces = writer.finish()
        expect(pieces.length).toBeGreaterThan(1)
        expect(pieces.join('').length).toBe('text\r\n'.length + 20 * (long.length + 2))
    })
})
