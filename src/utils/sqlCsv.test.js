import { describe, it, expect } from 'vitest'
import {
    T_INTEGER, T_NULL, T_REAL, T_TEXT, classifyValue, convertRow, convertValue, createCsvParser, createCsvStats,
    detectDelimiter, detectHeader, inspectCsvSample, parseCsvRows, parseCsvText, stripBom, typeFromBits, widthNotes,
} from './sqlCsv'

const BOM = String.fromCharCode(0xfeff)

describe('stripBom', () => {
    it('removes a byte order mark at the start only', () => {
        expect(stripBom(`${BOM}a,b`)).toBe('a,b')
        expect(stripBom(`a${BOM}b`)).toBe(`a${BOM}b`)
        expect(stripBom('')).toBe('')
    })
})

// Feeds the text in pieces of `size` characters, like a file stream does
function parseInPieces(text, delimiter, size) {
    const parser = createCsvParser(delimiter)
    const rows = []
    for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size), rows)
    parser.end(rows)
    return rows
}

describe('createCsvParser', () => {
    it('splits rows and fields', () => {
        expect(parseCsvRows('a,b,c\n1,2,3\n')).toEqual([['a', 'b', 'c'], ['1', '2', '3']])
        expect(parseCsvRows('a,b\n1,2')).toEqual([['a', 'b'], ['1', '2']])
    })

    it('handles quoted fields with delimiters, doubled quotes and line breaks', () => {
        expect(parseCsvRows('"a,b","say ""hi""",c\n')).toEqual([['a,b', 'say "hi"', 'c']])
        expect(parseCsvRows('id,note\n1,"line one\nline two"\n2,"x\r\ny"\n')).toEqual([
            ['id', 'note'], ['1', 'line one\nline two'], ['2', 'x\r\ny'],
        ])
        expect(parseCsvRows('"",""\n')).toEqual([['', '']])
        expect(parseCsvRows('"""quoted"""')).toEqual([['"quoted"']])
    })

    it('accepts LF, CRLF and CR line ends', () => {
        const expected = [['a', 'b'], ['1', '2'], ['3', '4']]
        expect(parseCsvRows('a,b\n1,2\n3,4\n')).toEqual(expected)
        expect(parseCsvRows('a,b\r\n1,2\r\n3,4\r\n')).toEqual(expected)
        expect(parseCsvRows('a,b\r1,2\r3,4')).toEqual(expected)
    })

    it('keeps empty fields and a trailing empty field', () => {
        expect(parseCsvRows('a,,c\n,,\n')).toEqual([['a', '', 'c'], ['', '', '']])
        expect(parseCsvRows('a,b,')).toEqual([['a', 'b', '']])
        expect(parseCsvRows('a,b,\n')).toEqual([['a', 'b', '']])
    })

    it('skips blank lines, including lines of spaces', () => {
        expect(parseCsvRows('a,b\n\n1,2\n\r\n   \n3,4\n\n')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']])
        expect(parseCsvRows('\n\n')).toEqual([])
        expect(parseCsvRows('')).toEqual([])
    })

    it('is lenient with stray quotes, like spreadsheet apps', () => {
        expect(parseCsvRows('a"b,c\n')).toEqual([['a"b', 'c']])
        expect(parseCsvRows('"ab"cd,e\n')).toEqual([['abcd', 'e']])
    })

    it('reports a quote that is never closed', () => {
        const parser = createCsvParser(',')
        const rows = parser.push('a,b\n1,"open\n2,3\n')
        parser.end(rows)
        expect(rows).toEqual([['a', 'b'], ['1', 'open\n2,3\n']])
        expect(parser.unclosedQuote).toBe(true)
        expect(parser.quoteRow).toBe(2)
        const fine = createCsvParser(',')
        fine.end(fine.push('"a",b\n'))
        expect(fine.unclosedQuote).toBe(false)
    })

    it('gives the same rows whatever the piece boundaries (CRLF, "" and quotes split)', () => {
        const texts = [
            'id,name,note\r\n1,"Ada ""the first""","multi\r\nline"\r\n2,Bob,\r\n\r\n3,"x,y",z\r\n',
            'a;b\r1;"2;3"\r4;5',
            'x\ty\n"tab\tinside"\t2\n',
        ]
        for (const [text, delimiter] of [[texts[0], ','], [texts[1], ';'], [texts[2], '\t']]) {
            const whole = parseCsvRows(text, delimiter)
            for (const size of [1, 2, 3, 5, 7, 64]) expect(parseInPieces(text, delimiter, size)).toEqual(whole)
        }
    })

    it('rejects delimiters that can’t work', () => {
        expect(() => createCsvParser('"')).toThrow(/delimiter/)
        expect(() => createCsvParser('\n')).toThrow(/delimiter/)
        expect(() => createCsvParser(',,')).toThrow(/delimiter/)
    })
})

describe('detectDelimiter', () => {
    it('finds comma, tab, semicolon and pipe', () => {
        expect(detectDelimiter('a,b,c\n1,2,3\n4,5,6\n', { complete: true })).toBe(',')
        expect(detectDelimiter('a\tb\n1,000\t2\n3\t4\n', { complete: true })).toBe('\t')
        expect(detectDelimiter('name;price;qty\nA;1,5;2\nB;2,25;3\n', { complete: true })).toBe(';')
        expect(detectDelimiter('a|b|c\n1|2|3\n', { complete: true })).toBe('|')
    })

    it('ignores delimiters inside quotes', () => {
        expect(detectDelimiter('"a;b";"c;d"\n"1,2";"3,4"\n"5,6";"7,8"\n', { complete: true })).toBe(';')
    })

    it('prefers more columns when two delimiters split the lines equally well', () => {
        expect(detectDelimiter('name;price,eur;qty\nA;1,5;2\nB;2,5;3\n', { complete: true })).toBe(';')
    })

    it('falls back to a comma for a single column', () => {
        expect(detectDelimiter('name\nAda\nBob\n', { complete: true })).toBe(',')
    })

    it('ignores the last, possibly cut, line of a sample', () => {
        // The cut line would look like a different width
        expect(detectDelimiter('a,b,c\n1,2,3\n4,5', { complete: false })).toBe(',')
    })
})

describe('classifyValue', () => {
    it('recognises plain integers and reals', () => {
        for (const v of ['0', '42', '-7', ' 42 ', '9223372036854775807', '-9223372036854775808']) expect(classifyValue(v), v).toBe(T_INTEGER)
        for (const v of ['3.14', '-0.5', '.5', '-.5', '1e5', '1E-3', '0.50', '12.0']) expect(classifyValue(v), v).toBe(T_REAL)
    })

    it('keeps codes, phone numbers, dates and formatted numbers as text', () => {
        for (const v of ['007', '00.5', '+44 20 7946 0958', '+5', '1,234', '$5', '5%', '2024-01-05', '1.', '1e', '-', '.', 'NaN', 'Infinity', '1e999', '0x1F', '1_000', 'true', '9223372036854775808', '12345678901234567890']) {
            expect(classifyValue(v), v).toBe(T_TEXT)
        }
    })

    it('treats empty values and spaces as NULL', () => {
        expect(classifyValue('')).toBe(T_NULL)
        expect(classifyValue('   ')).toBe(T_NULL)
    })
})

describe('types and conversion', () => {
    it('picks the narrowest type that fits every value', () => {
        expect(typeFromBits(T_INTEGER)).toBe('INTEGER')
        expect(typeFromBits(T_INTEGER | T_REAL)).toBe('REAL')
        expect(typeFromBits(T_INTEGER | T_TEXT)).toBe('TEXT')
        expect(typeFromBits(T_NULL)).toBe('TEXT')
    })

    it('converts values for their column', () => {
        expect(convertValue('42', 'INTEGER')).toBe(42)
        expect(convertValue(' 42 ', 'INTEGER')).toBe(42)
        expect(convertValue('9007199254740993', 'INTEGER')).toBe(9007199254740993n)
        expect(convertValue('-9223372036854775808', 'INTEGER')).toBe(-9223372036854775808n)
        expect(convertValue('2', 'REAL')).toBe(2)
        expect(convertValue('1.5e3', 'REAL')).toBe(1500)
        expect(convertValue('  Ada ', 'TEXT')).toBe('  Ada ')
        expect(convertValue('007', 'TEXT')).toBe('007')
        for (const type of ['INTEGER', 'REAL', 'TEXT']) {
            expect(convertValue('', type)).toBe(null)
            expect(convertValue('  ', type)).toBe(null)
            expect(convertValue(undefined, type)).toBe(null)
        }
    })

    it('keeps a value that doesn’t fit its column as text instead of failing', () => {
        expect(convertValue('id', 'INTEGER')).toBe('id')
        expect(convertValue('1.5', 'INTEGER')).toBe('1.5')
        expect(convertValue('n/a', 'REAL')).toBe('n/a')
        expect(convertValue('1e999', 'REAL')).toBe('1e999')
    })

    it('pads short rows with NULL and drops extra fields', () => {
        expect(convertRow(['1'], ['INTEGER', 'TEXT'])).toEqual([1, null])
        expect(convertRow(['1', 'a', 'extra'], ['INTEGER', 'TEXT'])).toEqual([1, 'a'])
    })

    it('collects widths and types over rows', () => {
        const stats = createCsvStats()
        for (const row of [['1', 'x', '1.5'], ['2', '', '2'], ['3', 'y']]) stats.add(row)
        expect(stats.rows).toBe(3)
        expect(stats.width).toBe(3)
        expect(stats.minWidth).toBe(2)
        expect(stats.types()).toEqual(['INTEGER', 'TEXT', 'REAL'])
        expect(stats.types(4)).toEqual(['INTEGER', 'TEXT', 'REAL', 'TEXT'])
    })
})

describe('detectHeader', () => {
    it('sees a header above numeric columns', () => {
        expect(detectHeader(parseCsvRows('id,name,score\n1,Ada,9.5\n2,Bob,7\n'))).toBe(true)
    })

    it('sees no header when the first row has numbers where numbers are expected', () => {
        expect(detectHeader(parseCsvRows('1,Ada,9.5\n2,Bob,7\n3,Cy,8\n'))).toBe(false)
        expect(detectHeader(parseCsvRows('1,2,3\n4,5,6\n'))).toBe(false)
    })

    it('assumes a header for text-only data, unless its values repeat below', () => {
        expect(detectHeader(parseCsvRows('name,city\nAda,London\nBob,Paris\n'))).toBe(true)
        expect(detectHeader(parseCsvRows('Paris,France\nRome,Italy\nParis,Texas\n'))).toBe(false)
    })

    it('sees no header when names repeat', () => {
        expect(detectHeader(parseCsvRows('x,x,x\na,b,c\nd,e,f\n'))).toBe(false)
    })

    it('handles a single row', () => {
        expect(detectHeader([['id', 'name']])).toBe(true)
        expect(detectHeader([['1', '2']])).toBe(false)
        expect(detectHeader([])).toBe(false)
    })
})

describe('inspectCsvSample', () => {
    it('detects or uses the given delimiter and header', () => {
        const sample = 'a;b\n1;2\n'
        expect(inspectCsvSample(sample, { complete: true })).toEqual({ delimiter: ';', header: true })
        expect(inspectCsvSample(sample, { complete: true, delimiter: ',', header: false })).toEqual({ delimiter: ',', header: false })
        expect(inspectCsvSample(sample, { complete: true, header: true })).toEqual({ delimiter: ';', header: true })
    })
})

describe('parseCsvText', () => {
    it('builds typed columns and rows', () => {
        const csv = `${BOM}id,zip,name,amount,joined,note\n`
            + '1,02134,"Smith, Ann",12.50,2024-01-05,\n'
            + '2,90210,Bob,7,2024-02-01,"said ""hi"""\n'
            + '3,10001,Cy,,2024-03-10,"two\nlines"\n'
        const result = parseCsvText(csv)
        expect(result.delimiter).toBe(',')
        expect(result.header).toBe(true)
        expect(result.columns).toEqual([
            { name: 'id', type: 'INTEGER' },
            { name: 'zip', type: 'TEXT' },
            { name: 'name', type: 'TEXT' },
            { name: 'amount', type: 'REAL' },
            { name: 'joined', type: 'TEXT' },
            { name: 'note', type: 'TEXT' },
        ])
        expect(result.rows).toEqual([
            [1, '02134', 'Smith, Ann', 12.5, '2024-01-05', null],
            [2, '90210', 'Bob', 7, '2024-02-01', 'said "hi"'],
            [3, '10001', 'Cy', null, '2024-03-10', 'two\nlines'],
        ])
        expect(result.unclosedQuote).toBe(false)
        expect(result.notes).toEqual([])
    })

    it('names blank and repeated headers and extra fields', () => {
        // Repeated names make auto-detection doubt the header, so it's forced here
        expect(parseCsvText('name,,name\na,b,c,d\ne,f\n').header).toBe(false)
        const result = parseCsvText('name,,name\na,b,c,d\ne,f\n', { header: true })
        expect(result.columns.map((c) => c.name)).toEqual(['name', 'column_2', 'name_2', 'column_4'])
        expect(result.rows).toEqual([['a', 'b', 'c', 'd'], ['e', 'f', null, null]])
        expect(result.notes).toEqual([
            'Some rows have more fields than the header: the extra values are in column_4.',
            'Some rows have fewer fields than others: the missing values are NULL.',
        ])
    })

    it('reads TSV and headerless files', () => {
        const result = parseCsvText('1\t2.5\tx\n2\t3\ty\n')
        expect(result.delimiter).toBe('\t')
        expect(result.header).toBe(false)
        expect(result.columns).toEqual([
            { name: 'column_1', type: 'INTEGER' },
            { name: 'column_2', type: 'REAL' },
            { name: 'column_3', type: 'TEXT' },
        ])
        expect(result.rows).toEqual([[1, 2.5, 'x'], [2, 3, 'y']])
    })

    it('makes a column of NULLs TEXT and a header-only file an empty table', () => {
        expect(parseCsvText('a,b\n1,\n2,\n').columns).toEqual([{ name: 'a', type: 'INTEGER' }, { name: 'b', type: 'TEXT' }])
        const empty = parseCsvText('id,name\n')
        expect(empty.columns).toEqual([{ name: 'id', type: 'TEXT' }, { name: 'name', type: 'TEXT' }])
        expect(empty.rows).toEqual([])
    })

    it('keeps big integers exact', () => {
        const result = parseCsvText('id\n9007199254740993\n1\n')
        expect(result.columns[0].type).toBe('INTEGER')
        expect(result.rows).toEqual([[9007199254740993n], [1]])
    })
})

describe('widthNotes', () => {
    it('says nothing when every row fits', () => {
        expect(widthNotes({ header: true, headerWidth: 3, width: 3, minWidth: 3, rows: 10 })).toEqual([])
        expect(widthNotes({ header: true, headerWidth: 3, width: 0, minWidth: 0, rows: 0 })).toEqual([])
    })

    it('names the range of extra columns', () => {
        expect(widthNotes({ header: true, headerWidth: 2, width: 4, minWidth: 4, rows: 1 })).toEqual([
            'Some rows have more fields than the header: the extra values are in column_3 to column_4.',
        ])
    })
})
