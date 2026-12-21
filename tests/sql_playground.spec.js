import fs from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readDownload, useTheme } from './helpers.js';

// Node's build of the same engine, to check downloaded databases independently
const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const FIXTURES = new URL('./fixtures/sql/', import.meta.url);
const fixture = (name) => fileURLToPath(new URL(name, FIXTURES));

// The rows of customers.csv, typed by hand
const CUSTOMERS = [
    { customer_id: 1, name: 'Lovelace, Ada', zip: '02134', city: 'London', signup: '2024-01-15', credit: 1200.5 },
    { customer_id: 2, name: 'Alan Turing', zip: '90210', city: 'Manchester', signup: '2024-02-03', credit: null },
    { customer_id: 3, name: 'Grace "Amazing" Hopper', zip: '10001', city: 'New York', signup: '2024-02-20', credit: 350 },
    { customer_id: 4, name: 'Katherine Johnson', zip: '23666', city: 'Hampton', signup: '2024-03-08', credit: 99.99 },
    { customer_id: 5, name: 'Linus Torvalds', zip: '00100', city: 'Helsinki', signup: '2024-03-21', credit: 0 },
];
const ORDERS = JSON.parse(fs.readFileSync(fixture('orders.json'), 'utf8'));
// What make-store-db.js puts in store.sqlite
const STORE = {
    categories: [[1, 'Books'], [2, 'Games'], [3, 'Tools']],
    products: [[1, 1, 'SQL Basics', 29.99], [2, 1, 'Query Mastery', 59.5], [3, 2, 'Chess Set', 75], [4, 3, 'Hammer', 15.25], [5, 2, 'Puzzle', 12]],
    orders: [[1, 2, 3], [2, 3, 1], [3, 5, 4]],
};

const SQLITE_VERSION = /^SQLite 3\.\d+\.\d+$/;
const editor = (page) => page.getByRole('textbox', { name: 'Query' });
const runButton = (page) => page.getByRole('button', { name: /^Run( selection)?$/ });
const results = (page) => page.getByRole('region', { name: 'Results' });
const summary = (page) => page.locator('.sqlp-summary');
const tableNames = (page) => page.getByRole('list', { name: 'Tables and views' }).locator('.sqlp-name-text');
const rowsRegion = (page, title = 'Result') => page.getByRole('region', { name: `${title}: rows` });

async function openPlayground(page) {
    await page.goto('/sql');
    await expect(page.getByText(SQLITE_VERSION)).toBeVisible({ timeout: 30_000 });
}

async function addFiles(page, ...names) {
    await page.locator('main input[type="file"]').setInputFiles(names.map(fixture));
}

async function runQuery(page, sql) {
    await editor(page).fill(sql);
    await runButton(page).click();
    await expect(summary(page)).toHaveText(/ran/);
}

// Cell texts of a result table, row by row
function tableRows(page, title = 'Result') {
    return rowsRegion(page, title).evaluate((wrap) => [...wrap.querySelectorAll('tbody tr')]
        .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)));
}

// Column names and types above a result table
function tableColumns(page, title = 'Result') {
    return rowsRegion(page, title).evaluate((wrap) => [...wrap.querySelectorAll('thead th:not(.sqlp-rownum)')]
        .map((th) => [th.querySelector('.sqlp-col-name').textContent, th.querySelector('.sqlp-col-type')?.textContent ?? '']));
}

// Columns listed under a table in the Tables panel: [name, type]
function schemaColumns(page, table) {
    return page.getByRole('list', { name: 'Tables and views' }).locator('.sqlp-table-item')
        .filter({ has: page.getByRole('button', { name: `Insert ${table} into the query`, exact: true }) })
        .evaluate((item) => [...item.querySelectorAll('.sqlp-columns li')].map((li) => [li.querySelector('.sqlp-col').textContent, li.querySelector('.sqlp-type').textContent]));
}

const tableItem = (page, table) => page.getByRole('list', { name: 'Tables and views' }).locator('.sqlp-table-item')
    .filter({ has: page.getByRole('button', { name: `Insert ${table} into the query`, exact: true }) });

const text = (value) => (value === null ? 'NULL' : String(value));

async function download(page, trigger) {
    const pending = page.waitForEvent('download');
    await trigger();
    const file = await pending;
    return { name: file.suggestedFilename(), bytes: await readDownload(file) };
}

// Drops files on an element the way a browser does (dragenter, dragover, drop)
async function dropFiles(page, selector, files) {
    await page.evaluate(async ({ selector, files }) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([f.bytes ? new Uint8Array(f.bytes) : f.text], f.name, { type: f.type }));
        const target = document.querySelector(selector);
        for (const type of ['dragenter', 'dragover', 'drop']) {
            target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        }
    }, { selector, files });
}

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test.beforeEach(async ({ context }) => {
    // Remember what the app copies, without racing other tests for the real clipboard
    await context.addInitScript(() => {
        const clipboard = navigator.clipboard;
        if (!clipboard?.writeText) return;
        const write = clipboard.writeText.bind(clipboard);
        clipboard.writeText = (value) => {
            window.__copied = value;
            return write(value);
        };
    });
});

test.describe('SQL Playground', () => {
    test('loads SQLite from this origin in a worker, and CSV and JSON files as typed tables', async ({ page }) => {
        const origin = new URL(test.info().project.use.baseURL).origin;
        const requests = [];
        page.on('request', (request) => requests.push(request.url()));
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));

        await openPlayground(page);
        await addFiles(page, 'customers.csv', 'orders.json');
        await expect(tableNames(page)).toHaveText(['customers', 'orders']);

        // The engine came from this origin, and nothing else was fetched elsewhere
        const wasm = requests.filter((url) => /sql-wasm-browser[^/]*\.wasm(?:\?|$)/.test(url));
        expect(wasm.length).toBeGreaterThan(0);
        for (const url of wasm) expect(new URL(url).origin).toBe(origin);
        expect(requests.filter((url) => !url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:'))).toEqual([]);

        await expect(tableItem(page, 'customers')).toContainText('5 rows');
        await expect(tableItem(page, 'orders')).toContainText('5 rows');
        expect(await schemaColumns(page, 'customers')).toEqual([
            ['customer_id', 'INTEGER'], ['name', 'TEXT'], ['zip', 'TEXT'], ['city', 'TEXT'], ['signup', 'TEXT'], ['credit', 'REAL'],
        ]);
        expect(await schemaColumns(page, 'orders')).toEqual([
            ['order_id', 'INTEGER'], ['customer_id', 'INTEGER'], ['amount', 'REAL'], ['paid', 'INTEGER'],
            ['shipping', 'TEXT · JSON'], ['items', 'TEXT · JSON'], ['coupon', 'TEXT'],
        ]);

        // Stored types: leading zeros stay text, empty values are NULL, booleans 1/0
        await runQuery(page, 'SELECT customer_id, typeof(zip), zip, typeof(credit), credit FROM customers ORDER BY customer_id;');
        expect(await tableRows(page)).toEqual(CUSTOMERS.map((c) => [
            String(c.customer_id), 'text', c.zip, c.credit === null ? 'null' : 'real', text(c.credit),
        ]));
        await runQuery(page, 'SELECT order_id, typeof(paid), paid, typeof(coupon) FROM orders ORDER BY order_id;');
        expect(await tableRows(page)).toEqual(ORDERS.map((o) => [String(o.order_id), 'integer', o.paid ? '1' : '0', o.coupon ? 'text' : 'null']));

        // A join with GROUP BY
        await runQuery(page, `SELECT c.name, COUNT(o.order_id) AS orders, SUM(o.amount) AS total
FROM customers AS c JOIN orders AS o ON o.customer_id = c.customer_id
GROUP BY c.customer_id ORDER BY total DESC;`);
        const expected = CUSTOMERS
            .map((c) => ({ c, mine: ORDERS.filter((o) => o.customer_id === c.customer_id) }))
            .filter(({ mine }) => mine.length)
            .map(({ c, mine }) => [c.name, mine.length, mine.reduce((sum, o) => sum + o.amount, 0)])
            .sort((a, b) => b[2] - a[2]);
        expect(await tableRows(page)).toEqual(expected.map((row) => row.map(String)));
        expect(await tableColumns(page)).toEqual([['name', 'TEXT'], ['orders', 'INTEGER'], ['total', 'REAL']]);
        await expect(results(page)).toContainText(`${expected.length} rows`);

        // json_extract on a nested object, and json_each over an array
        await runQuery(page, "SELECT order_id, json_extract(shipping, '$.city') AS city, json_extract(shipping, '$.express') AS express FROM orders ORDER BY order_id;");
        expect(await tableRows(page)).toEqual(ORDERS.map((o) => [
            String(o.order_id), text(o.shipping ? o.shipping.city : null), text(o.shipping ? Number(o.shipping.express) : null),
        ]));
        await expect(rowsRegion(page).locator('.sqlp-null')).toHaveCount(2);

        await runQuery(page, "SELECT o.order_id, j.value ->> '$.sku' AS sku, j.value ->> '$.qty' AS qty FROM orders AS o, json_each(o.items) AS j ORDER BY o.order_id, sku;");
        const items = ORDERS.flatMap((o) => o.items.map((item) => [String(o.order_id), item.sku, String(item.qty)]))
            .sort((a, b) => Number(a[0]) - Number(b[0]) || a[1].localeCompare(b[1]));
        expect(await tableRows(page)).toEqual(items);
        expect(errors).toEqual([]);
    });

    test('opens an SQLite file with all its tables, and adds one next to other tables', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'store.sqlite');
        await expect(tableNames(page)).toHaveText(['categories', 'orders', 'products', 'expensive_products', 'order_totals']);
        await expect(page.getByRole('status').filter({ hasText: 'Opened “store.sqlite”' })).toContainText('3 tables and 2 views: categories, orders, products, expensive_products, order_totals.');

        await runQuery(page, `SELECT c.name, COUNT(*) AS products, MIN(p.price) AS cheapest, MAX(p.price) AS dearest
FROM products AS p JOIN categories AS c ON c.id = p.category_id GROUP BY c.name ORDER BY c.name;`);
        const byCategory = STORE.categories.map(([id, name]) => {
            const prices = STORE.products.filter((p) => p[1] === id).map((p) => p[3]);
            return [name, String(prices.length), String(Math.min(...prices)), String(Math.max(...prices))];
        }).sort((a, b) => a[0].localeCompare(b[0]));
        expect(await tableRows(page)).toEqual(byCategory);

        // Views and indexes come with it
        await runQuery(page, 'SELECT * FROM order_totals ORDER BY id;');
        const totals = STORE.orders.map(([id, productId, quantity]) => {
            const product = STORE.products.find((p) => p[0] === productId);
            return [String(id), product[2], String(quantity * product[3])];
        });
        expect(await tableRows(page)).toEqual(totals);
        await runQuery(page, "SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL;");
        expect(await tableRows(page)).toEqual([['idx_products_category']]);

        // A second file goes next to the first: the clashing table is renamed, and its view follows
        await page.getByRole('button', { name: 'Remove all tables' }).click();
        await expect(page.getByText('No tables yet')).toBeVisible();
        await addFiles(page, 'orders.json');
        await expect(tableNames(page)).toHaveText(['orders']);
        await addFiles(page, 'store.sqlite');
        await expect(tableNames(page)).toHaveText(['categories', 'orders', 'orders_2', 'products', 'expensive_products', 'order_totals']);
        const note = page.getByRole('status').filter({ hasText: 'from “store.sqlite”' });
        await expect(note).toContainText('Added 3 tables and 2 views from “store.sqlite”');
        await expect(note).toContainText('orders is called orders_2 here, because that name was taken.');
        await runQuery(page, 'SELECT * FROM order_totals ORDER BY id;');
        expect(await tableRows(page)).toEqual(totals);
        await runQuery(page, 'SELECT (SELECT COUNT(*) FROM orders), (SELECT COUNT(*) FROM orders_2);');
        expect(await tableRows(page)).toEqual([[String(ORDERS.length), String(STORE.orders.length)]]);
    });

    test('shows SQL errors next to the editor, with the statement and line', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'customers.csv');
        await expect(tableNames(page)).toHaveText(['customers']);

        const sql = 'SELECT COUNT(*) AS n FROM customers;\n\nSELEC name FROM customers;\nSELECT 3;';
        await editor(page).fill(sql);
        await runButton(page).click();
        const alert = page.getByRole('alert').filter({ hasText: 'syntax error' });
        await expect(alert).toContainText('Error in statement 2, line 3');
        await expect(alert).toContainText('near "SELEC": syntax error');
        await expect(summary(page)).toHaveText(/^1 statement ran before the error/);
        expect(await tableRows(page, 'Statement 1')).toEqual([['5']]);

        await alert.getByRole('button', { name: 'Show in editor' }).click();
        await expect(editor(page)).toBeFocused();
        expect(await editor(page).evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('SELEC name FROM customers;');

        // A missing table, and shell dot commands
        await editor(page).fill('SELECT * FROM nope;');
        await runButton(page).click();
        await expect(page.getByRole('alert')).toContainText('no such table: nope');
        await expect(rowsRegion(page, 'Statement 1')).toHaveCount(0);
        await editor(page).fill('.tables');
        await runButton(page).click();
        await expect(page.getByRole('alert')).toContainText('Dot commands such as .tables and .schema belong to the sqlite3 shell');

        // Fixing the query clears the error
        await runQuery(page, 'SELECT 1 AS ok;');
        await expect(page.getByRole('alert')).toHaveCount(0);
    });

    test('Stop ends a query that never finishes, and the database is as it was before the run', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'customers.csv');
        await expect(tableNames(page)).toHaveText(['customers']);
        await runQuery(page, 'CREATE TABLE kept AS SELECT name FROM customers;');
        await expect(tableNames(page)).toHaveText(['customers', 'kept']);

        await editor(page).fill('CREATE TABLE lost AS SELECT 1 AS x;\nWITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT max(x) FROM n;');
        await runButton(page).click();
        const running = page.locator('.sqlp-running');
        await expect(running).toContainText('Running statement 2');
        // The page keeps working while SQLite is busy in its worker: the clock ticks
        const first = await running.textContent();
        await expect.poll(() => running.textContent(), { timeout: 5000 }).not.toBe(first);
        // A file dropped meanwhile waits for the query, and is loaded after Stop
        await dropFiles(page, '.sqlp-results', [{ name: 'events.jsonl', type: '', text: fs.readFileSync(fixture('events.jsonl'), 'utf8') }]);
        await expect(page.locator('.sqlp-progress')).toContainText('events.jsonl loads when the query has finished.');

        await page.getByRole('button', { name: 'Stop' }).click();
        await expect(results(page).getByRole('status').filter({ hasText: 'Stopped' })).toContainText('The database is back to how it was before it ran.');
        await expect(page.getByText(SQLITE_VERSION)).toBeVisible();
        await expect(tableNames(page)).toHaveText(['customers', 'events', 'kept']);
        await runQuery(page, "SELECT (SELECT COUNT(*) FROM kept), (SELECT COUNT(*) FROM sqlite_schema WHERE name = 'lost'), (SELECT COUNT(*) FROM events);");
        expect(await tableRows(page)).toEqual([['5', '0', '4']]);
    });

    test('Cancel stops loading a big file and leaves the tables as they were', async ({ page }) => {
        test.setTimeout(90_000);
        const lines = ['id,text'];
        for (let i = 0; i < 400_000; i++) lines.push(`${i},"row number ${i}, with some text to make it longer"`);
        const bigPath = test.info().outputPath('cancel.csv');
        fs.writeFileSync(bigPath, `${lines.join('\n')}\n`);

        await openPlayground(page);
        await addFiles(page, 'customers.csv');
        await expect(tableNames(page)).toHaveText(['customers']);
        await page.locator('main input[type="file"]').setInputFiles(bigPath);
        const progress = page.locator('.sqlp-progress');
        await expect(progress).toContainText('cancel.csv');
        await progress.getByRole('button', { name: 'Cancel' }).click();
        await expect(page.getByRole('status').filter({ hasText: 'Stopped loading “cancel.csv”' })).toContainText('The tables are as they were before.');
        await expect(page.getByText(SQLITE_VERSION)).toBeVisible();
        await expect(tableNames(page)).toHaveText(['customers']);
        await runQuery(page, 'SELECT COUNT(*) FROM customers;');
        expect(await tableRows(page)).toEqual([['5']]);
    });

    test('Ctrl+Enter runs every statement in order, or only the selection', async ({ page }) => {
        await openPlayground(page);
        await editor(page).fill('CREATE TABLE t (n INTEGER);\nINSERT INTO t VALUES (1), (2), (3);\nSELECT SUM(n) AS total FROM t;\nSELECT 7 AS seven;');
        await editor(page).press('Control+Enter');
        await expect(summary(page)).toHaveText(/^4 statements ran/);
        await expect(results(page).locator('.sqlp-done')).toHaveText([/CREATE TABLE t \(n INTEGER\)\s*done/, /INSERT INTO t VALUES \(1\), \(2\), \(3\)\s*3 rows changed/]);
        expect(await tableRows(page, 'Statement 3')).toEqual([['6']]);
        expect(await tableRows(page, 'Statement 4')).toEqual([['7']]);

        await editor(page).evaluate((el) => {
            el.focus();
            el.setSelectionRange(el.value.indexOf('SELECT SUM'), el.value.indexOf('SELECT 7'));
        });
        await expect(page.getByRole('button', { name: 'Run selection' })).toBeVisible();
        await editor(page).press('Control+Enter');
        await expect(summary(page)).toHaveText(/^1 statement ran/);
        expect(await tableRows(page)).toEqual([['6']]);
        await expect(rowsRegion(page, 'Statement 4')).toHaveCount(0);
    });

    test('shows 1,000 rows at a time, NULLs, BLOBs and long values in full on demand', async ({ page }) => {
        await openPlayground(page);
        await runQuery(page, 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2500) SELECT x, x * x AS square FROM n;');
        const rows = rowsRegion(page).locator('tbody tr');
        await expect(rows).toHaveCount(1000);
        await expect(results(page)).toContainText('1,000 of 2,500 rows');
        await page.getByRole('button', { name: 'Show 1,000 more' }).click();
        await expect(rows).toHaveCount(2000);
        await page.getByRole('button', { name: 'Show 500 more' }).click();
        await expect(rows).toHaveCount(2500);
        await expect(results(page)).toContainText('2,500 rows');
        await expect(rows.last().locator('td')).toHaveText(['2500', '6250000']);

        await runQuery(page, "SELECT NULL AS missing, '' AS empty, replace(hex(zeroblob(300)), '00', 'ab') AS long_text, x'00ff10' AS bytes, 9007199254740993 AS big;");
        expect(await tableColumns(page)).toEqual([['missing', 'NULL'], ['empty', 'TEXT'], ['long_text', 'TEXT'], ['bytes', 'BLOB'], ['big', 'INTEGER']]);
        const cells = rowsRegion(page).locator('tbody td');
        await expect(cells.nth(0).locator('.sqlp-null')).toHaveText('NULL');
        await expect(cells.nth(1)).toHaveText('');
        await expect(cells.nth(4)).toHaveText('9007199254740993');

        const longValue = 'ab'.repeat(300);
        await expect(cells.nth(2)).toContainText(longValue.slice(0, 200));
        await cells.nth(2).getByRole('button', { name: 'Show the whole value (600 characters)' }).click();
        const dialog = page.getByRole('dialog', { name: 'Value of long_text' });
        await expect(dialog.locator('pre')).toHaveText(longValue);
        await dialog.getByRole('button', { name: 'Copy value' }).click();
        await expect.poll(() => page.evaluate(() => window.__copied)).toBe(longValue);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);

        await cells.nth(3).getByRole('button', { name: 'BLOB · 3 B, show it as hex' }).click();
        await expect(page.getByRole('dialog', { name: 'Value of bytes' }).locator('pre')).toHaveText('00ff10');
    });

    test('exports results as CSV, JSON and Markdown, and the database as an SQLite file', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'customers.csv', 'orders.json');
        await expect(tableNames(page)).toHaveText(['customers', 'orders']);
        await runQuery(page, 'SELECT customer_id, name, zip, credit FROM customers ORDER BY customer_id;');

        const quote = (value) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
        const csv = ['customer_id,name,zip,credit', ...CUSTOMERS.map((c) => [c.customer_id, quote(c.name), c.zip, c.credit ?? ''].join(','))].join('\r\n') + '\r\n';
        const block = page.getByRole('region', { name: 'Result', exact: true });
        const format = block.getByRole('combobox', { name: 'Export format for result' });

        const csvFile = await download(page, () => block.getByRole('button', { name: 'Download' }).click());
        expect(csvFile.name).toBe('query-result.csv');
        expect(csvFile.bytes.toString('utf8')).toBe(csv);

        await format.selectOption('json');
        const jsonFile = await download(page, () => block.getByRole('button', { name: 'Download' }).click());
        expect(jsonFile.name).toBe('query-result.json');
        expect(JSON.parse(jsonFile.bytes.toString('utf8'))).toEqual(CUSTOMERS.map(({ customer_id, name, zip, credit }) => ({ customer_id, name, zip, credit })));

        await format.selectOption('markdown');
        const markdown = ['| customer_id | name | zip | credit |', '| ---: | --- | --- | ---: |',
            ...CUSTOMERS.map((c) => `| ${c.customer_id} | ${c.name} | ${c.zip} | ${text(c.credit)} |`)].join('\n') + '\n';
        await block.getByRole('button', { name: 'Copy' }).click();
        await expect.poll(() => page.evaluate(() => window.__copied)).toBe(markdown);
        const mdFile = await download(page, () => block.getByRole('button', { name: 'Download' }).click());
        expect(mdFile.name).toBe('query-result.md');
        expect(mdFile.bytes.toString('utf8')).toBe(markdown);

        // The whole database, with a table made by a query
        await runQuery(page, 'CREATE TABLE big_orders AS SELECT * FROM orders WHERE amount > 50;');
        const dbFile = await download(page, () => page.getByRole('button', { name: 'Download the database as an SQLite file' }).click());
        expect(dbFile.name).toBe('sql-playground.sqlite');
        expect(dbFile.bytes.subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0');
        const SQL = await initSqlJs();
        const db = new SQL.Database(dbFile.bytes);
        const one = (sql) => db.exec(sql)[0].values;
        expect(one("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")).toEqual([['big_orders'], ['customers'], ['orders']]);
        expect(one('SELECT COUNT(*) FROM big_orders')).toEqual([[ORDERS.filter((o) => o.amount > 50).length]]);
        expect(one('SELECT zip, typeof(zip) FROM customers WHERE customer_id = 5')).toEqual([['00100', 'text']]);
        expect(one("SELECT json_extract(shipping, '$.city') FROM orders WHERE order_id = 1003")).toEqual([['Paris']]);
        db.close();
    });

    test('exports every row of results too big to browse, and says so when it can’t', async ({ page }) => {
        test.setTimeout(60_000);
        await openPlayground(page);
        const count = 120_000;
        const expected = `x\r\n${Array.from({ length: count }, (_, i) => `${i + 1}\r\n`).join('')}`;

        // Only the first 100,000 rows are kept for browsing; the export runs the query again
        await runQuery(page, `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${count}) SELECT x FROM n;`);
        await expect(results(page)).toContainText(`1,000 of ${count.toLocaleString('en-US')} rows`);
        const all = await download(page, () => page.getByRole('button', { name: 'Download', exact: true }).click());
        expect(all.bytes.toString('utf8')).toBe(expected);

        // When a later statement changed the data, only the kept rows can be exported
        await runQuery(page, `CREATE TABLE big AS WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${count}) SELECT x FROM n;
SELECT x FROM big;
DELETE FROM big;`);
        await expect(results(page).locator('.sqlp-done')).toHaveText([/CREATE TABLE big/, /DELETE FROM big\s*120,000 rows changed/]);
        const kept = await download(page, () => page.getByRole('button', { name: 'Download', exact: true }).click());
        expect(kept.bytes.toString('utf8')).toBe(`x\r\n${Array.from({ length: 100_000 }, (_, i) => `${i + 1}\r\n`).join('')}`);
        await expect(page.getByText('Exported the first 100,000 rows of 120,000.')).toBeVisible();
    });

    test('loads JSON Lines, semicolon CSVs, pasted data and follows the import options', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'events.jsonl', 'inventory-eu.csv');
        await expect(tableNames(page)).toHaveText(['events', 'inventory_eu']);
        await expect(page.getByRole('status').filter({ hasText: 'inventory-eu.csv' })).toContainText('3 rows and 4 columns (semicolon-separated, with a header row).');

        await runQuery(page, 'SELECT event, COUNT(*) AS n FROM events GROUP BY event ORDER BY event;');
        const lines = fs.readFileSync(fixture('events.jsonl'), 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
        const counts = Object.entries(lines.reduce((acc, e) => ({ ...acc, [e.event]: (acc[e.event] || 0) + 1 }), {})).sort(([a], [b]) => a.localeCompare(b));
        expect(await tableRows(page)).toEqual(counts.map(([event, n]) => [event, String(n)]));
        await runQuery(page, "SELECT meta ->> '$.amount' FROM events WHERE event = 'purchase';");
        expect(await tableRows(page)).toEqual([['42']]);
        // Decimal commas aren't numbers: the prices stay text
        await runQuery(page, 'SELECT sku, typeof(price), price, typeof(stock) FROM inventory_eu ORDER BY sku;');
        expect(await tableRows(page)).toEqual([['A1', 'text', '1,50', 'integer'], ['B7', 'text', '2,25', 'integer'], ['C3', 'text', '10,00', 'integer']]);

        // Pasted TSV, with a name
        await page.getByText('Paste data and options', { exact: true }).click();
        await page.getByRole('textbox', { name: 'CSV, TSV or JSON' }).fill('item\tqty\npen\t2\nink\t5\n');
        await page.getByRole('textbox', { name: 'Table name' }).fill('supplies');
        await page.getByRole('button', { name: 'Load pasted data' }).click();
        await expect(tableNames(page)).toHaveText(['events', 'inventory_eu', 'supplies']);
        await runQuery(page, 'SELECT SUM(qty), typeof(qty) FROM supplies;');
        expect(await tableRows(page)).toEqual([['7', 'integer']]);

        // Options: no header row, and a forced delimiter
        await page.getByRole('combobox', { name: 'Header row' }).selectOption('no');
        await page.getByRole('combobox', { name: 'CSV delimiter' }).selectOption(';');
        await addFiles(page, 'customers.csv');
        await expect(tableNames(page)).toHaveText(['customers', 'events', 'inventory_eu', 'supplies']);
        expect((await schemaColumns(page, 'customers')).map(([name]) => name)).toEqual(['column_1']);
        await runQuery(page, 'SELECT COUNT(*) FROM customers;');
        expect(await tableRows(page)).toEqual([[String(CUSTOMERS.length + 1)]]);
    });

    test('reads Windows-1252, UTF-16 and damaged UTF-8 files, and line breaks inside quotes', async ({ page }) => {
        await openPlayground(page);
        const input = page.locator('main input[type="file"]');
        const note = (file) => page.getByRole('status').filter({ hasText: file });

        // An Excel "CSV" saved in the Windows code page: é, ü, ç are single bytes
        const ansi = Buffer.from('name,city\r\nJos\xe9,Z\xfcrich\r\nRen\xe9e,Besan\xe7on\r\n', 'latin1');
        await input.setInputFiles({ name: 'ansi.csv', mimeType: 'text/csv', buffer: ansi });
        await expect(note('ansi.csv')).toContainText('The file isn’t UTF-8, so it was read as Windows-1252 (Western European).');
        await runQuery(page, 'SELECT name, city FROM ansi ORDER BY name;');
        expect(await tableRows(page)).toEqual([['José', 'Zürich'], ['Renée', 'Besançon']]);

        // Excel's "Unicode text": UTF-16 with a byte order mark, tab-separated
        const utf16 = Buffer.from(`${String.fromCharCode(0xfeff)}item\tqty\r\nÆble\t3\r\nGrüße\t4\r\n`, 'utf16le');
        await input.setInputFiles({ name: 'unicode.txt', mimeType: 'text/plain', buffer: utf16 });
        await expect(note('unicode.txt')).toContainText('2 rows and 2 columns (tab-separated, with a header row).');
        await runQuery(page, 'SELECT item, qty, typeof(qty) FROM unicode ORDER BY qty;');
        expect(await tableRows(page)).toEqual([['Æble', '3', 'integer'], ['Grüße', '4', 'integer']]);

        // UTF-8 with one damaged byte: the rest stays readable
        const damaged = Buffer.concat([Buffer.from('id,name\n1,Zoë\n2,Ñandú\n3,Bj', 'utf8'), Buffer.from([0xf6]), Buffer.from('rk\n', 'utf8')]);
        await input.setInputFiles({ name: 'damaged.csv', mimeType: 'text/csv', buffer: damaged });
        await expect(note('damaged.csv')).toContainText('Some bytes in the file aren’t valid UTF-8: they were replaced with');
        await runQuery(page, 'SELECT name FROM damaged ORDER BY id;');
        expect(await tableRows(page)).toEqual([['Zoë'], ['Ñandú'], [`Bj${String.fromCharCode(0xfffd)}rk`]]);

        // Quoted fields keep their line breaks, quotes and delimiters
        const quoted = Buffer.from('id,note\r\n1,"line one\r\nline two"\r\n2,"say ""hi"", twice"\r\n3,\r\n', 'utf8');
        await input.setInputFiles({ name: 'quoted.csv', mimeType: 'text/csv', buffer: quoted });
        await expect(note('quoted.csv')).toContainText('3 rows and 2 columns');
        await runQuery(page, "SELECT id, replace(replace(note, char(13), '<CR>'), char(10), '<LF>'), note IS NULL FROM quoted ORDER BY id;");
        expect(await tableRows(page)).toEqual([['1', 'line one<CR><LF>line two', '0'], ['2', 'say "hi", twice', '0'], ['3', 'NULL', '1']]);
    });

    test('says why a file can’t be loaded, and loads the next one anyway', async ({ page }) => {
        await openPlayground(page);
        const input = page.locator('main input[type="file"]');
        const alert = (file) => page.getByRole('alert').filter({ hasText: file });

        await input.setInputFiles({ name: 'notes.db', mimeType: 'application/octet-stream', buffer: Buffer.from('just some text') });
        await expect(alert('notes.db')).toContainText('“notes.db” isn’t an SQLite database: it doesn’t start like one.');
        await input.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('[{"a": 1},\n{"a": }]') });
        await expect(alert('broken.json')).toContainText('This isn’t valid JSON:');
        await input.setInputFiles({ name: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.alloc(0) });
        await expect(alert('empty.csv')).toContainText('“empty.csv” is empty.');
        // A damaged database: the right header, nothing usable after it
        const damaged = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(200, 7)]);
        await input.setInputFiles({ name: 'damaged.sqlite', mimeType: 'application/octet-stream', buffer: damaged });
        await expect(alert('damaged.sqlite')).toContainText('“damaged.sqlite” can’t be opened:');
        await expect(page.getByText('No tables yet')).toBeVisible();

        // Several files at once: a bad one doesn't stop the rest, and both say how they went
        await input.setInputFiles([
            { name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('42') },
            { name: 'good.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') },
        ]);
        await expect(tableNames(page)).toHaveText(['good']);
        await expect(alert('bad.json')).toContainText('The JSON is a number. Load an array of objects, a single object, or JSON Lines (one object per line).');
        await expect(page.getByRole('status').filter({ hasText: 'good.csv' })).toContainText('Loaded “good.csv” as good');
        // The earlier files' messages made way for this batch
        await expect(alert('notes.db')).toHaveCount(0);
    });

    test('tables can be renamed and dropped, with undo', async ({ page }) => {
        await openPlayground(page);
        await addFiles(page, 'customers.csv', 'orders.json');
        await expect(tableNames(page)).toHaveText(['customers', 'orders']);

        await page.getByRole('button', { name: 'Rename customers' }).click();
        const input = page.getByRole('textbox', { name: 'New name for customers' });
        await expect(input).toBeFocused();
        await input.fill('Orders');
        await input.press('Enter');
        await expect(page.getByText('There’s already a table or view named “Orders”.')).toBeVisible();
        await input.fill('clients');
        await input.press('Enter');
        await expect(tableNames(page)).toHaveText(['clients', 'orders']);
        await runQuery(page, 'SELECT COUNT(*) FROM clients;');
        expect(await tableRows(page)).toEqual([['5']]);

        await page.getByRole('button', { name: 'Drop table orders' }).click();
        await expect(tableNames(page)).toHaveText(['clients']);
        await page.getByRole('button', { name: 'Undo' }).click();
        await expect(tableNames(page)).toHaveText(['clients', 'orders']);
        await runQuery(page, 'SELECT COUNT(*) FROM orders;');
        expect(await tableRows(page)).toEqual([[String(ORDERS.length)]]);

        // Clicking a name puts it in the query
        await editor(page).fill('SELECT * FROM ');
        await editor(page).press('End');
        await page.getByRole('button', { name: 'Insert orders into the query', exact: true }).click();
        await expect(editor(page)).toHaveValue('SELECT * FROM orders');
        await page.getByRole('button', { name: 'Insert order_id into the query' }).click();
        await expect(editor(page)).toHaveValue('SELECT * FROM orders order_id');
    });

    test('keeps only the query text, and shares it without the data', async ({ page, context }) => {
        await openPlayground(page);
        await addFiles(page, 'customers.csv');
        await expect(tableNames(page)).toHaveText(['customers']);
        const query = 'SELECT name\nFROM customers\nWHERE credit > 100;';
        await editor(page).fill(query);

        const stored = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])));
        expect(JSON.parse(stored['sql-query'])).toBe(query);
        expect(Object.values(stored).some((value) => value.includes('Lovelace'))).toBe(false);

        await page.evaluate(() => navigator.clipboard.writeText(''));
        await page.getByRole('button', { name: 'Share query' }).click();
        await expect.poll(() => page.evaluate(() => window.__copied)).toMatch(/\/sql#s=[A-Za-z0-9_-]+$/);
        const link = await page.evaluate(() => window.__copied);
        const shared = JSON.parse(zlib.inflateRawSync(Buffer.from(link.split('#s=')[1], 'base64url')).toString('utf8'));
        expect(shared).toEqual({ v: 1, t: '/sql', d: { query } });

        // The data is gone after a reload; the last query stays
        await editor(page).fill('SELECT 2;');
        await page.reload();
        await expect(page.getByText(SQLITE_VERSION)).toBeVisible({ timeout: 30_000 });
        await expect(editor(page)).toHaveValue('SELECT 2;');
        await expect(page.getByText('No tables yet')).toBeVisible();

        // The link brings its own query
        const other = await context.newPage();
        await other.goto(link);
        await expect(editor(other)).toHaveValue(query);
        await expect(other.getByText('Opened a shared link.')).toBeVisible();
    });

    test('files dropped anywhere on the playground load straight away', async ({ page }) => {
        await openPlayground(page);
        await dropFiles(page, '.sqlp-results', [
            { name: 'customers.csv', type: 'text/csv', text: fs.readFileSync(fixture('customers.csv'), 'utf8') },
            { name: 'store.sqlite', type: '', bytes: [...fs.readFileSync(fixture('store.sqlite'))] },
        ]);
        await expect(tableNames(page)).toHaveText(['categories', 'customers', 'orders', 'products', 'expensive_products', 'order_totals']);
        await expect(page.getByRole('dialog')).toHaveCount(0);
    });

    // Needs the SQL Playground routes in src/utils/fileRouting.js (csv, json and sqlite kinds)
    test('Smart Drop hands CSV, JSON and SQLite files to the playground', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('main h1')).toBeVisible();
        // CSV ↔ JSON stays the best match for a CSV file; the playground comes next
        await dropFiles(page, 'main', [{ name: 'customers.csv', type: 'text/csv', text: fs.readFileSync(fixture('customers.csv'), 'utf8') }]);
        const options = page.getByRole('dialog').getByRole('listitem');
        await expect(options.first()).toContainText('CSV ↔ JSON');
        await expect(options.nth(1)).toContainText('SQL Playground');
        await options.nth(1).getByRole('button').click();
        await expect(page).toHaveURL(/\/sql$/);
        await expect(tableNames(page)).toHaveText(['customers']);

        // An SQLite file, known by its first bytes whatever its name, dropped outside the playground's own area
        await dropFiles(page, 'main h1', [{ name: 'store.data', type: '', bytes: [...fs.readFileSync(fixture('store.sqlite'))] }]);
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('heading')).toHaveText('Open “store.data” in…');
        await expect(dialog.getByRole('listitem').first()).toContainText('SQL Playground');
        await dialog.getByRole('listitem').first().getByRole('button').click();
        await expect(tableNames(page)).toHaveText(['categories', 'customers', 'orders', 'products', 'expensive_products', 'order_totals']);

        // JSON from another page
        await page.goto('/uuid');
        await expect(page.locator('main h1')).toBeVisible();
        await dropFiles(page, 'main', [{ name: 'orders.json', type: 'application/json', text: fs.readFileSync(fixture('orders.json'), 'utf8') }]);
        await page.getByRole('dialog').getByRole('button', { name: /SQL Playground/ }).click();
        await expect(page).toHaveURL(/\/sql$/);
        await expect(tableNames(page)).toHaveText(['orders']);
    });

    test('data sent from another tool is loaded as a table', async ({ page }) => {
        await openPlayground(page);
        // What openInTool() does: navigate with { smart: true, input } as the router state
        await page.evaluate(() => {
            window.history.pushState({ usr: { smart: true, input: '[{"id": 1, "tags": ["a", "b"]}, {"id": 2, "tags": []}]' }, key: 'smart-test', idx: 1 }, '', '/sql');
            window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
        });
        await expect(tableNames(page)).toHaveText(['pasted']);
        await runQuery(page, 'SELECT id, json_array_length(tags) FROM pasted ORDER BY id;');
        expect(await tableRows(page)).toEqual([['1', '2'], ['2', '0']]);
    });

    test('streams a big CSV into a table in the worker, with progress, without blocking the page', async ({ page }) => {
        test.setTimeout(120_000);
        const count = 300_000;
        const lines = ['id,email,amount,city,day,note'];
        let amountSum = 0;
        let noCity = 0;
        for (let i = 0; i < count; i++) {
            const amount = (i % 1000) / 4;
            amountSum += amount;
            const city = i % 7 === 0 ? '' : `City ${i % 50}`;
            if (!city) noCity++;
            lines.push(`${i},user${i}@example.com,${amount},${city},2024-01-${String(1 + (i % 28)).padStart(2, '0')},"note, ${i % 13}"`);
        }
        const bigPath = test.info().outputPath('big.csv');
        fs.writeFileSync(bigPath, `${lines.join('\n')}\n`);
        expect(fs.statSync(bigPath).size).toBeGreaterThan(15 * 1024 * 1024);

        await openPlayground(page);
        await page.evaluate(() => {
            window.sqlLongTasks = [];
            window.sqlPickedAt = Infinity;
            window.sqlSawProgress = false;
            document.addEventListener('change', () => { window.sqlPickedAt = performance.now(); }, true);
            new PerformanceObserver((list) => window.sqlLongTasks.push(...list.getEntries().map((e) => ({ start: e.startTime, ms: e.duration })))).observe({ type: 'longtask' });
            new MutationObserver(() => {
                if (document.querySelector('.sqlp-progress progress')) window.sqlSawProgress = true;
            }).observe(document.body, { childList: true, subtree: true });
        });
        await page.locator('main input[type="file"]').setInputFiles(bigPath);
        await expect(tableNames(page)).toHaveText(['big'], { timeout: 90_000 });
        await expect(tableItem(page, 'big')).toContainText(`${count.toLocaleString('en-US')} rows`);
        expect(await page.evaluate(() => window.sqlSawProgress)).toBe(true);
        const longTasks = await page.evaluate(() => window.sqlLongTasks.filter((t) => t.start >= window.sqlPickedAt).map((t) => Math.round(t.ms)));
        expect(Math.max(0, ...longTasks), `long tasks: ${longTasks.join(', ')} ms`).toBeLessThan(250);

        expect(await schemaColumns(page, 'big')).toEqual([['id', 'INTEGER'], ['email', 'TEXT'], ['amount', 'REAL'], ['city', 'TEXT'], ['day', 'TEXT'], ['note', 'TEXT']]);
        await runQuery(page, "SELECT COUNT(*), SUM(id), SUM(amount), SUM(city IS NULL), MAX(note) FROM big;");
        expect(await tableRows(page)).toEqual([[String(count), String((count * (count - 1)) / 2), String(amountSum), String(noCity), 'note, 9']]);
    });

    test('fits a 375px screen with data and a wide result', async ({ page }) => {
        await page.setViewportSize({ width: 375, height: 740 });
        await openPlayground(page);
        await addFiles(page, 'orders.json', 'store.sqlite');
        await expect(tableNames(page)).toHaveText(['categories', 'orders', 'orders_2', 'products', 'expensive_products', 'order_totals']);
        await runQuery(page, 'SELECT * FROM orders, products LIMIT 50;');
        await expect(rowsRegion(page).locator('tbody tr')).toHaveCount(25);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow).toBeLessThanOrEqual(0);
    });

    for (const theme of ['light', 'dark']) {
        test(`has no accessibility violations with data, results and an error (${theme})`, async ({ page }) => {
            await useTheme(page, theme);
            await openPlayground(page);
            await addFiles(page, 'customers.csv', 'orders.json');
            await expect(tableNames(page)).toHaveText(['customers', 'orders']);
            await editor(page).fill(`SELECT c.name, o.amount, o.shipping, NULL AS missing, replace(hex(zeroblob(150)), '00', 'ab') AS long_text, x'00ff' AS bytes
FROM customers c LEFT JOIN orders o USING (customer_id);
SELECT nope;`);
            await runButton(page).click();
            await expect(page.getByRole('alert')).toContainText('no such column: nope');
            await expect(page.getByRole('button', { name: /^Show the whole value/ }).first()).toBeVisible();
            await expect(page.getByRole('button', { name: /^BLOB · .*, show it as hex$/ }).first()).toBeVisible();
            await page.waitForTimeout(300);
            const axe = () => new AxeBuilder({ page })
                .exclude('[data-user-content]')
                .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'])
                .analyze();
            const describe = ({ violations }) => violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
            expect(describe(await axe())).toEqual([]);

            // The full-value dialog and an inline rename too
            await page.getByRole('button', { name: /^Show the whole value/ }).first().click();
            await expect(page.getByRole('dialog', { name: 'Value of long_text' })).toBeVisible();
            expect(describe(await axe())).toEqual([]);
            await page.keyboard.press('Escape');
            await page.getByRole('button', { name: 'Rename orders' }).click();
            await page.getByRole('textbox', { name: 'New name for orders' }).fill('customers');
            await page.getByRole('textbox', { name: 'New name for orders' }).press('Enter');
            await expect(page.getByText('There’s already a table or view named “customers”.')).toBeVisible();
            expect(describe(await axe())).toEqual([]);
        });
    }
});
