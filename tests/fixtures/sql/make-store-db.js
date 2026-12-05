// Writes store.sqlite, the SQLite fixture of tests/sql_playground.spec.js:
//   node tests/fixtures/sql/make-store-db.js
// It has an index, views (one uses the "orders" table, which clashes with
// orders.json, so adding the file next to it renames that table) and a JSON column.
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const initSqlJs = require('sql.js')

const SQL = await initSqlJs()
const db = new SQL.Database()
db.run(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE products (
        id INTEGER PRIMARY KEY,
        category_id INTEGER REFERENCES categories(id),
        name TEXT NOT NULL,
        price REAL,
        tags TEXT
    );
    CREATE INDEX idx_products_category ON products(category_id);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, product_id INTEGER REFERENCES products(id), quantity INTEGER);
    CREATE VIEW expensive_products AS SELECT id, name, price FROM products WHERE price > 50;
    CREATE VIEW order_totals AS
        SELECT o.id, p.name, o.quantity * p.price AS total FROM orders AS o JOIN products AS p ON p.id = o.product_id;

    INSERT INTO categories VALUES (1, 'Books'), (2, 'Games'), (3, 'Tools');
    INSERT INTO products VALUES
        (1, 1, 'SQL Basics', 29.99, '["sql","beginner"]'),
        (2, 1, 'Query Mastery', 59.5, '["sql","advanced"]'),
        (3, 2, 'Chess Set', 75.0, '["classic"]'),
        (4, 3, 'Hammer', 15.25, '[]'),
        (5, 2, 'Puzzle', 12.0, '["kids","brain"]');
    INSERT INTO orders VALUES (1, 2, 3), (2, 3, 1), (3, 5, 4);
`)
fs.writeFileSync(new URL('./store.sqlite', import.meta.url), db.export())
db.close()
