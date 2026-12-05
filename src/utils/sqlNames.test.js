import { describe, it, expect } from 'vitest'
import {
    identForQuery, isPlainIdentifier, quoteIdent, quoteLiteral, tableNameFromFile, uniqueColumnNames, uniqueName, validateTableName,
} from './sqlNames'

describe('tableNameFromFile', () => {
    it('makes simple lower-case names from file names', () => {
        expect(tableNameFromFile('orders.csv')).toBe('orders')
        expect(tableNameFromFile('Sales Report (2024).csv')).toBe('sales_report_2024')
        expect(tableNameFromFile('events.ndjson')).toBe('events')
        expect(tableNameFromFile('chinook.sqlite3')).toBe('chinook')
        expect(tableNameFromFile('C:\\data\\Customers.TSV')).toBe('customers')
        expect(tableNameFromFile('my-data.v2.json')).toBe('my_data_v2')
        expect(tableNameFromFile('données été.csv')).toBe('données_été')
    })

    it('avoids names that would need quoting or are reserved', () => {
        expect(tableNameFromFile('2024.csv')).toBe('t_2024')
        expect(tableNameFromFile('order.json')).toBe('order_data')
        expect(tableNameFromFile('Group.csv')).toBe('group_data')
        expect(tableNameFromFile('sqlite_master.csv')).toBe('t_sqlite_master')
        expect(tableNameFromFile('---.csv')).toBe('data')
        expect(tableNameFromFile('')).toBe('data')
        expect(tableNameFromFile(undefined)).toBe('data')
    })

    it('keeps names to 64 characters', () => {
        const name = tableNameFromFile(`${'a'.repeat(63)}_b_c.csv`)
        expect(name.length).toBeLessThanOrEqual(64)
        expect(name).toBe('a'.repeat(63))
    })
})

describe('uniqueName', () => {
    it('numbers names that are taken, ignoring case', () => {
        expect(uniqueName('orders', [])).toBe('orders')
        expect(uniqueName('orders', ['Orders'])).toBe('orders_2')
        expect(uniqueName('orders', ['orders', 'orders_2', 'ORDERS_3'])).toBe('orders_4')
        expect(uniqueName('pasted', new Set(['x']))).toBe('pasted')
    })
})

describe('uniqueColumnNames', () => {
    it('trims, fills blanks and numbers repeats', () => {
        expect(uniqueColumnNames(['id', ' Name ', '', 'name', 'id'])).toEqual(['id', 'Name', 'column_3', 'name_2', 'id_2'])
        expect(uniqueColumnNames(['Total\nAmount'])).toEqual(['Total Amount'])
        expect(uniqueColumnNames(['a'], 3)).toEqual(['a', 'column_2', 'column_3'])
        expect(uniqueColumnNames([], 2)).toEqual(['column_1', 'column_2'])
        expect(uniqueColumnNames(['column_2', ''])).toEqual(['column_2', 'column_2_2'])
    })
})

describe('quoting', () => {
    it('quotes identifiers and literals', () => {
        expect(quoteIdent('my table')).toBe('"my table"')
        expect(quoteIdent('say "hi"')).toBe('"say ""hi"""')
        expect(quoteLiteral("it's")).toBe("'it''s'")
    })

    it('writes names bare only when that is safe', () => {
        expect(isPlainIdentifier('orders')).toBe(true)
        expect(isPlainIdentifier('_x1')).toBe(true)
        expect(isPlainIdentifier('données')).toBe(true)
        expect(isPlainIdentifier('order')).toBe(false)
        expect(isPlainIdentifier('1st')).toBe(false)
        expect(isPlainIdentifier('first name')).toBe(false)
        expect(identForQuery('orders')).toBe('orders')
        expect(identForQuery('Order')).toBe('"Order"')
        expect(identForQuery('first name')).toBe('"first name"')
    })
})

describe('validateTableName', () => {
    it('accepts new names and explains bad ones', () => {
        expect(validateTableName('customers', ['orders'])).toBe('')
        expect(validateTableName('  ', [])).toBe('Enter a name.')
        expect(validateTableName('sqlite_x', [])).toMatch(/reserved/)
        expect(validateTableName('Orders', ['orders'])).toBe('There’s already a table or view named “Orders”.')
        expect(validateTableName('x'.repeat(129), [])).toMatch(/128/)
    })
})
