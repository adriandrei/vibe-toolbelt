import { describe, it, expect } from 'vitest'
import { MAX_SAVED_QUERY, dotCommandHint, lineOfOffset, sampleQueries, skipTrivia, statementEnd, statementLabel, validQuery } from './sqlQuery'

describe('positions', () => {
    it('finds the line of an offset', () => {
        const text = 'SELECT 1;\nSELECT 2;\n\nSELEC 3;'
        expect(lineOfOffset(text, 0)).toBe(1)
        expect(lineOfOffset(text, text.indexOf('SELECT 2'))).toBe(2)
        expect(lineOfOffset(text, text.indexOf('SELEC 3'))).toBe(4)
        expect(lineOfOffset(text, 999)).toBe(4)
    })

    it('skips white space and comments', () => {
        const text = '  -- note\n  /* block\n */ SELECT 1 -- end'
        expect(text.slice(skipTrivia(text))).toBe('SELECT 1 -- end')
        expect(skipTrivia('-- only a comment')).toBe('-- only a comment'.length)
        expect(skipTrivia('/* unclosed')).toBe('/* unclosed'.length)
        expect(skipTrivia('x', 0)).toBe(0)
    })

    it('finds the end of a statement, ignoring semicolons in strings, names and comments', () => {
        const text = "SELECT 'a;b', \"c;d\", `e;f`, [g;h] -- i;j\n /* k;l */ FROM t; SELECT 2"
        expect(text.slice(0, statementEnd(text))).toBe("SELECT 'a;b', \"c;d\", `e;f`, [g;h] -- i;j\n /* k;l */ FROM t;")
        expect(statementEnd(text, text.indexOf(' SELECT 2'))).toBe(text.length)
        expect(statementEnd("SELECT 'it''s; fine'; x")).toBe("SELECT 'it''s; fine';".length)
        expect(statementEnd("SELECT 'unclosed; x")).toBe("SELECT 'unclosed; x".length)
    })
})

describe('statementLabel', () => {
    it('puts a statement on one line without comments or the semicolon', () => {
        expect(statementLabel('\n-- top\nSELECT *\n  FROM t\n  WHERE x = 1;')).toBe('SELECT * FROM t WHERE x = 1')
        expect(statementLabel(`SELECT ${'x, '.repeat(60)}y FROM t`, 20)).toBe('SELECT x, x, x, x,…')
    })
})

describe('dotCommandHint', () => {
    it('explains sqlite3 shell commands', () => {
        expect(dotCommandHint('.tables')).toMatch(/sqlite3 shell/)
        expect(dotCommandHint('  -- list\n.schema orders')).toMatch(/sqlite_schema/)
        expect(dotCommandHint('SELECT .5')).toBe('')
    })
})

describe('validQuery', () => {
    it('accepts strings of a reasonable length only', () => {
        expect(validQuery('SELECT 1')).toBe('SELECT 1')
        expect(validQuery('')).toBe('')
        expect(validQuery(42)).toBe(null)
        expect(validQuery(null)).toBe(null)
        expect(validQuery('x'.repeat(MAX_SAVED_QUERY + 1))).toBe(null)
    })
})

describe('sampleQueries', () => {
    const customers = {
        name: 'customers', type: 'table',
        columns: [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'city', type: 'TEXT' }, { name: 'credit', type: 'REAL' }],
    }
    const orders = {
        name: 'orders', type: 'table',
        columns: [{ name: 'id', type: 'INTEGER' }, { name: 'customer_id', type: 'INTEGER' }, { name: 'shipping', type: 'TEXT', json: true, path: '$.city' }],
    }

    it('offers queries for the first table', () => {
        const samples = sampleQueries([customers])
        expect(samples.map((s) => s.label)).toEqual(['First 100 rows', 'Count rows', 'Group by city', 'Stats for credit'])
        expect(samples[0].sql).toBe('SELECT *\nFROM customers\nLIMIT 100;')
        expect(samples[2].sql).toBe('SELECT city, COUNT(*) AS n\nFROM customers\nGROUP BY city\nORDER BY n DESC\nLIMIT 20;')
        expect(samples[3].sql).toBe('SELECT MIN(credit) AS min, MAX(credit) AS max, AVG(credit) AS avg, SUM(credit) AS sum\nFROM customers;')
    })

    it('adds a json_extract example and a join on a foreign key', () => {
        const samples = sampleQueries([orders, customers])
        expect(samples.find((s) => s.label === 'JSON in shipping').sql).toBe("SELECT json_extract(shipping, '$.city') AS extracted, shipping\nFROM orders\nLIMIT 100;")
        expect(samples.find((s) => s.label === 'Join').sql).toBe('SELECT *\nFROM orders\nJOIN customers ON customers.id = orders.customer_id\nLIMIT 100;')
    })

    it('takes the JSON example from another table when the first has no JSON', () => {
        const samples = sampleQueries([customers, orders])
        expect(samples.map((s) => s.label)).toEqual(['First 100 rows', 'Count rows', 'Group by city', 'Stats for credit', 'JSON in shipping', 'Join'])
        expect(samples.find((s) => s.label === 'JSON in shipping').sql).toContain('FROM orders')
        // FROM the table that holds the foreign key
        expect(samples.find((s) => s.label === 'Join').sql).toBe('SELECT *\nFROM orders\nJOIN customers ON customers.id = orders.customer_id\nLIMIT 100;')
    })

    it('joins on a shared, specific column name', () => {
        const payments = { name: 'payments', type: 'table', columns: [{ name: 'customer_id', type: 'INTEGER' }, { name: 'id', type: 'INTEGER' }] }
        expect(sampleQueries([payments, orders]).find((s) => s.label === 'Join').sql).toBe('SELECT *\nFROM payments\nJOIN orders USING (customer_id)\nLIMIT 100;')
    })

    it('quotes names that need it and skips tables without columns', () => {
        const odd = { name: 'Order Items', type: 'table', columns: [{ name: 'first name', type: 'TEXT' }] }
        const samples = sampleQueries([{ name: 'broken', type: 'table', columns: [] }, odd])
        expect(samples[0].sql).toBe('SELECT *\nFROM "Order Items"\nLIMIT 100;')
        expect(samples[2].sql).toContain('GROUP BY "first name"')
        expect(sampleQueries([])).toEqual([])
    })
})
