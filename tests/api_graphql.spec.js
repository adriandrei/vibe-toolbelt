import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { findLowContrast, useTheme } from './helpers.js';

// API Tester: the GraphQL tab (src/components/api/GraphqlClient.jsx). The
// server is mocked with page.route, so nothing leaves the machine.

const GQL_ORIGIN = 'https://gql.example.test';
const GQL_URL = `${GQL_ORIGIN}/graphql`;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' };
const GRAPHQL_JSON = { ...CORS, 'content-type': 'application/graphql-response+json; charset=utf-8' };
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

// A small schema, as the introspection query returns it
const named = (kind, name) => ({ kind, name, ofType: null });
const nonNull = (ofType) => ({ kind: 'NON_NULL', name: null, ofType });
const list = (ofType) => ({ kind: 'LIST', name: null, ofType });
const scalar = (name) => named('SCALAR', name);
const arg = (name, type, defaultValue = null, description = null) => ({ name, description, type, defaultValue });
const field = (name, type, args = [], description = null) => ({ name, description, args, type, isDeprecated: false, deprecationReason: null });
const object = (name, fields, description = null) => ({ kind: 'OBJECT', name, description, fields, inputFields: null, interfaces: [], enumValues: null, possibleTypes: null });
const INTROSPECTION = {
    data: {
        __schema: {
            queryType: { name: 'Query' },
            mutationType: { name: 'Mutation' },
            subscriptionType: null,
            directives: [],
            types: [
                object('Query', [
                    field('user', named('OBJECT', 'User'), [arg('id', nonNull(scalar('ID')), null, 'The user’s id')], 'One user, by id'),
                    field('search', nonNull(list(nonNull(named('UNION', 'SearchResult')))), [arg('text', nonNull(scalar('String')))]),
                ]),
                object('Mutation', [field('rename', named('OBJECT', 'User'), [arg('id', nonNull(scalar('ID'))), arg('name', nonNull(scalar('String')))])]),
                object('User', [
                    field('id', nonNull(scalar('ID'))),
                    field('name', scalar('String'), [], 'Display name'),
                    field('role', named('ENUM', 'Role')),
                    field('posts', nonNull(list(nonNull(named('OBJECT', 'Post')))), [arg('first', scalar('Int'), '10')]),
                ], 'Someone who can sign in'),
                object('Post', [field('title', nonNull(scalar('String')))]),
                {
                    kind: 'ENUM', name: 'Role', description: 'What someone may do', fields: null, inputFields: null, interfaces: null, possibleTypes: null,
                    enumValues: [{ name: 'ADMIN', description: null, isDeprecated: false, deprecationReason: null }, { name: 'READER', description: null, isDeprecated: false, deprecationReason: null }],
                },
                { kind: 'UNION', name: 'SearchResult', description: null, fields: null, inputFields: null, interfaces: null, enumValues: null, possibleTypes: [named('OBJECT', 'User'), named('OBJECT', 'Post')] },
                ...['ID', 'String', 'Int', 'Boolean'].map(name => ({ kind: 'SCALAR', name, description: null, fields: null, inputFields: null, interfaces: null, enumValues: null, possibleTypes: null })),
                object('__Schema', [], 'introspection types are left out'),
            ],
        },
    },
};

// Opens the API Tester on the GraphQL tab (the choice is remembered in localStorage)
async function openTester(page, storage = {}) {
    await page.addInitScript((storage) => {
        localStorage.setItem('api-protocol', JSON.stringify('graphql'));
        for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, JSON.stringify(value));
    }, storage);
    await page.goto('/api-tester');
    await expect(page.locator('main h1').first()).toBeVisible();
}

const withVars = (vars) => ({ 'api-envs': [{ id: 'default', name: 'Default', vars: Object.entries(vars).map(([key, value], i) => ({ id: `v${i}`, key, value })) }] });

// A GraphQL server: introspection gets the schema above, everything else
// gets respond(body); records the requests it saw
async function mockGraphql(page, respond) {
    const requests = [];
    await page.route(`${GQL_ORIGIN}/**`, async (route) => {
        const request = route.request();
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
        const body = request.postData();
        const json = JSON.parse(body);
        requests.push({ url: request.url(), method: request.method(), headers: await request.allHeaders(), body, json });
        if (json.operationName === 'IntrospectionQuery') return route.fulfill({ status: 200, headers: GRAPHQL_JSON, body: JSON.stringify(INTROSPECTION) });
        const answer = respond(json);
        return route.fulfill({ status: answer.status ?? 200, headers: answer.headers ?? GRAPHQL_JSON, body: typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body) });
    });
    return requests;
}

function gqlPage(page) {
    const panel = page.getByRole('region', { name: 'GraphQL client' });
    const form = panel.getByRole('form', { name: 'GraphQL request' });
    const result = panel.getByRole('region', { name: 'Response and schema' });
    return {
        panel,
        form,
        result,
        url: form.getByLabel('GraphQL endpoint'),
        run: form.getByRole('button', { name: 'Run', exact: true }),
        loadSchema: form.getByRole('button', { name: 'Load schema' }),
        prettify: form.getByRole('button', { name: 'Prettify' }),
        query: panel.getByRole('textbox', { name: 'Query', exact: true }),
        variables: panel.getByRole('textbox', { name: 'Variables (JSON)' }),
        operation: panel.getByRole('combobox', { name: 'Operation' }),
        section: (name) => panel.getByRole('group', { name: 'GraphQL request' }).getByRole('button', { name: new RegExp(`^${name}`) }),
        show: (name) => result.getByRole('group', { name: 'Show' }).getByRole('button', { name: new RegExp(`^${name}`) }),
        types: result.getByRole('list', { name: 'Types' }),
        // The type rows of the explorer, named "<kind> <name> …"
        typeHeads: result.getByRole('button', { name: /^(type|interface|union|enum|input|scalar) / }),
    };
}

async function addHeader(scope, name, value) {
    await scope.getByRole('button', { name: 'Add header' }).click();
    // Name fields suggest common headers (a datalist), which makes them comboboxes
    const count = await scope.getByLabel(/^Header \d+ name$/).count();
    await scope.getByLabel(`Header ${count} name`).fill(name);
    await scope.getByLabel(`Header ${count} value`).fill(value);
}

const preText = (locator) => locator.locator('pre').evaluate((el) => el.textContent);

const TIME = String.raw`\d{2}:\d{2}:\d{2}\.\d{3}`;
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A log entry's button is named "<direction> <time> <badges, size and preview>"
const row = (log, direction, rest) => log.getByRole('button', { name: new RegExp(`^${direction} ${TIME} ${escapeRe(rest)}$`) });

// A graphql-transport-ws server: acknowledges connection_init, answers
// subscribe with `results` (and a ping between them), and records what it saw
async function mockSubscriptionServer(page, results = []) {
    const server = { url: null, protocols: null, messages: [], closed: null };
    await page.routeWebSocket(/^wss:\/\/gql\.example\.test\//, (ws) => {
        server.url = ws.url();
        server.protocols = ws.protocols();
        ws.onMessage((raw) => {
            const message = JSON.parse(raw);
            server.messages.push(message);
            if (message.type === 'connection_init') ws.send(JSON.stringify({ type: 'connection_ack' }));
            if (message.type === 'subscribe') {
                results.forEach((payload, i) => {
                    if (i === 1) ws.send(JSON.stringify({ type: 'ping' }));
                    ws.send(JSON.stringify({ id: message.id, type: 'next', payload }));
                });
            }
        });
        ws.onClose((code, reason) => {
            server.closed = { code, reason };
            ws.close({ code, reason });
        });
    });
    return server;
}

test.describe('API Tester: GraphQL', () => {
    test('runs the chosen operation with its variables, and shows data and errors', async ({ page }) => {
        const requests = await mockGraphql(page, () => ({
            body: '{"data":{"user":{"id":"7","name":"Ada","posts":null,"big":12345678901234567890}},'
                + '"errors":[{"message":"Posts are unavailable","path":["user","posts"],"locations":[{"line":6,"column":5}],"extensions":{"code":"UNAVAILABLE"}}]}',
        }));
        await openTester(page);
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        const query = 'query Version {\n  version\n}\n\nquery GetUser($id: ID!) {\n  user(id: $id) {\n    id\n    name\n    posts { title }\n  }\n}';
        await gql.query.fill(query);
        // Both operations are offered; the first runs unless another is chosen
        await expect(gql.operation).toHaveValue('Version');
        await expect(gql.operation.getByRole('option')).toHaveText(['query Version', 'query GetUser']);
        await gql.operation.selectOption('GetUser');
        await gql.variables.fill('{ "id": 12345678901234567890 }');
        await gql.run.click();

        const status = gql.result.getByRole('status').first();
        await expect(status).toContainText('200 OK');
        await expect(status).toContainText(/\d+ ms/);
        await expect(status).toContainText(/\d+ B/);
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('POST');
        expect(requests[0].json).toEqual({ query, variables: { id: Number('12345678901234567890') }, operationName: 'GetUser' });
        // The variables are sent as written, so big numbers stay exact
        expect(requests[0].body).toContain('"variables":{ "id": 12345678901234567890 }');
        expect(requests[0].headers['content-type']).toBe('application/json');
        expect(requests[0].headers.accept).toBe('application/graphql-response+json, application/json');

        await expect(gql.result.getByRole('heading', { name: '1 error' })).toBeVisible();
        await expect(gql.result.getByText('Posts are unavailable')).toBeVisible();
        await expect(gql.result.getByText('user.posts', { exact: true })).toBeVisible();
        await expect(gql.result.getByText('"code": "UNAVAILABLE"')).toBeVisible();
        await expect.poll(() => preText(gql.result.getByRole('region', { name: 'Response data' })))
            .toBe('{\n  "user": {\n    "id": "7",\n    "name": "Ada",\n    "posts": null,\n    "big": 12345678901234567890\n  }\n}');

        // A location shows its place in the query
        await gql.result.getByRole('button', { name: 'line 6, column 5' }).click();
        await expect(gql.query).toBeFocused();
        const lines = query.split('\n');
        const expected = lines.slice(0, 5).reduce((n, line) => n + line.length + 1, 0) + 4;
        expect(await gql.query.evaluate((el) => [el.selectionStart, el.selectionEnd])).toEqual([expected, expected]);

        const views = gql.result.getByRole('group', { name: 'Response view' });
        await views.getByRole('button', { name: 'Raw' }).click();
        await expect(gql.result.getByRole('region', { name: 'Response body' })).toContainText('"message": "Posts are unavailable"');
        await views.getByRole('button', { name: /^Headers/ }).click();
        await expect(gql.result.getByText('application/graphql-response+json; charset=utf-8')).toBeVisible();
    });

    test('checks the query, the operation and the variables before sending anything', async ({ page }) => {
        const requests = await mockGraphql(page, () => ({ body: { data: { __typename: 'Query' } } }));
        await openTester(page);
        const gql = gqlPage(page);
        const alert = gql.form.getByRole('alert');
        await gql.url.fill(GQL_URL);

        await gql.run.click();
        await expect(alert).toContainText('Write a query first, such as { __typename }.');
        await gql.query.fill('query A($id: ID) { a(id: $id) }');
        await gql.variables.fill('{"id": }');
        await expect(gql.panel.getByText(/^The variables aren’t valid JSON: /)).toBeVisible();
        await expect(gql.variables).toHaveAttribute('aria-invalid', 'true');
        await gql.run.click();
        await expect(alert).toContainText('Can’t send: check the variables');
        await gql.variables.fill('[1, 2]');
        await gql.run.click();
        await expect(alert).toContainText('The variables must be a JSON object, such as {"id": 1}.');
        await gql.variables.fill('');
        await gql.query.fill('query A { a } { b }');
        await gql.run.click();
        await expect(alert).toContainText('has to name each of them');
        await gql.query.fill('query A { a } query A { b }');
        await gql.run.click();
        await expect(alert).toContainText('Each operation needs its own name, and “A” is used twice.');
        expect(requests).toHaveLength(0);

        // Ctrl+Enter runs a valid query
        await gql.query.fill('{ __typename }');
        await gql.query.press('Control+Enter');
        await expect(gql.result.getByText('"__typename": "Query"')).toBeVisible();
        expect(requests.map(r => r.json)).toEqual([{ query: '{ __typename }', variables: null, operationName: null }]);
    });

    test('loads the schema, searches it and inserts fields into the query', async ({ page }) => {
        const requests = await mockGraphql(page, () => ({ body: { data: null } }));
        await openTester(page);
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        await gql.loadSchema.click();

        await expect(gql.show('Schema')).toHaveAttribute('aria-pressed', 'true');
        await expect(gql.show('Schema')).toHaveText('Schema (10)');
        expect(requests[0].json.operationName).toBe('IntrospectionQuery');
        expect(requests[0].json.query).toContain('__schema');
        expect(requests[0].json.query).toContain('fields(includeDeprecated: true)');
        // Root types first, then the rest by name, without introspection types
        await expect(gql.typeHeads).toHaveText([
            /^type\s*Query\s*query root\s*2 fields$/,
            /^type\s*Mutation\s*mutation root\s*1 field$/,
            /^scalar\s*Boolean/, /^scalar\s*ID/, /^scalar\s*Int/, /^type\s*Post/, /^enum\s*Role/, /^union\s*SearchResult/, /^scalar\s*String/, /^type\s*User/,
        ]);

        // Field descriptions and arguments; clicking a field of Query writes a query
        await gql.typeHeads.filter({ hasText: /^type\s*Query/ }).click();
        await expect(gql.result.getByText('One user, by id')).toBeVisible();
        await expect(gql.result.getByText(': The user’s id')).toBeVisible();
        await gql.result.getByRole('button', { name: 'Insert user into the query' }).click();
        await expect(gql.query).toHaveValue('query {\n  user(id: "") {\n    \n  }\n}');
        const caret = 'query {\n  user(id: "'.length;
        expect(await gql.query.evaluate((el) => [el.selectionStart, el.selectionEnd])).toEqual([caret, caret]);

        // In the selection set, User's fields go inside
        await gql.query.evaluate((el) => {
            const at = el.value.indexOf('\n    \n') + 5;
            el.setSelectionRange(at, at);
        });
        await gql.result.getByRole('button', { name: 'User', exact: true }).first().click();
        const userHead = gql.typeHeads.filter({ hasText: /^type\s*User/ });
        await expect(userHead).toBeFocused();
        await expect(userHead).toHaveAttribute('aria-expanded', 'true');
        await expect(gql.result.getByText('Someone who can sign in')).toBeVisible();
        await gql.result.getByRole('button', { name: 'Insert name into the query' }).click();
        await expect(gql.query).toHaveValue('query {\n  user(id: "") {\n    name\n  }\n}');
        // The next field goes on its own line
        await gql.result.getByRole('button', { name: 'Insert posts into the query' }).click();
        await expect(gql.query).toHaveValue('query {\n  user(id: "") {\n    name\n    posts {\n      \n    }\n  }\n}');

        // Search
        const search = gql.result.getByLabel('Search the schema');
        await search.fill('display');
        await expect(gql.typeHeads).toHaveCount(1);
        await expect(gql.typeHeads).toHaveText(/^type\s*User/);
        await expect(gql.result.getByRole('button', { name: /^Insert / })).toHaveText(['name']);
        await search.fill('zzz');
        await expect(gql.result.getByText('Nothing in the schema matches “zzz”.')).toBeVisible();
    });

    test('explains a server that refuses introspection', async ({ page }) => {
        await page.route(`${GQL_ORIGIN}/**`, (route) => (route.request().method() === 'OPTIONS'
            ? route.fulfill({ status: 204, headers: CORS })
            : route.fulfill({ status: 400, headers: GRAPHQL_JSON, body: '{"errors":[{"message":"GraphQL introspection is not allowed"}]}' })));
        await openTester(page);
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        await gql.loadSchema.click();
        const alert = gql.result.getByRole('alert');
        await expect(alert).toContainText('Couldn’t load the schema');
        await expect(alert).toContainText('The server answered the introspection query with errors, so it may not allow introspection:');
        await expect(alert).toContainText('GraphQL introspection is not allowed');
    });

    test('Prettify formats the query with Prettier, and points at syntax errors', async ({ page }) => {
        await openTester(page);
        const gql = gqlPage(page);
        await gql.query.fill('query GetUser($id:ID!){user(id:$id){name posts(first:2){title}}}');
        await gql.prettify.click();
        await expect(gql.query).toHaveValue('query GetUser($id: ID!) {\n  user(id: $id) {\n    name\n    posts(first: 2) {\n      title\n    }\n  }\n}');
        await gql.query.fill('query { user(id: ) { name } }');
        await gql.prettify.click();
        await expect(gql.panel.getByText('Can’t prettify: Unexpected ")" (line 1, column 18).')).toBeVisible();
        await expect(gql.query).toHaveAttribute('aria-invalid', 'true');
        await gql.query.fill('{ user { name } }');
        await expect(gql.query).not.toHaveAttribute('aria-invalid', 'true');
    });

    test('fills in {{variables}}, remembers only the endpoint, and explains failed requests', async ({ page }) => {
        let mode = 'ok';
        const requests = [];
        await page.route(`${GQL_ORIGIN}/**`, async (route) => {
            const request = route.request();
            // A request blocked by CORS fails like any network error. (Fulfilled routes skip CORS checks, so abort.)
            if (mode === 'blocked') return route.abort('failed');
            if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
            requests.push({ url: request.url(), headers: await request.allHeaders(), body: request.postData() });
            if (mode === 'html') return route.fulfill({ status: 502, headers: { ...CORS, 'content-type': 'text/html' }, body: '<html><body>Bad gateway</body></html>' });
            return route.fulfill({ status: 200, headers: GRAPHQL_JSON, body: '{"data":{"me":{"name":"Ada"}}}' });
        });
        await openTester(page, withVars({ gql_host: GQL_ORIGIN, token: 'secret-token-1', limit: '5' }));
        const gql = gqlPage(page);
        await gql.url.fill('{{gql_host}}/graphql?api_key=key-in-url');
        await gql.query.fill('query Me($limit: Int) { me(limit: $limit) { name } }');
        await gql.variables.fill('{"limit": {{limit}}}');
        await gql.section('Headers').click();
        await addHeader(gql.panel, 'Authorization', 'Bearer {{token}}');
        await gql.run.click();
        await expect(gql.result.getByText('"name": "Ada"')).toBeVisible();
        expect(requests[0].url).toBe(`${GQL_ORIGIN}/graphql?api_key=key-in-url`);
        expect(requests[0].headers.authorization).toBe('Bearer secret-token-1');
        expect(JSON.parse(requests[0].body).variables).toEqual({ limit: 5 });

        // Only the endpoint is kept, without the key
        const stored = await page.evaluate(() => ({ ...localStorage }));
        expect(JSON.parse(stored['api-graphql-url'])).toBe('{{gql_host}}/graphql?api_key=');
        const rest = Object.entries(stored).filter(([key]) => key !== 'api-envs').map(([, value]) => value).join('\n');
        for (const secret of ['key-in-url', 'secret-token-1', 'me(limit', 'Ada', '"limit"']) expect(rest).not.toContain(secret);

        mode = 'html';
        await gql.run.click();
        await expect(gql.result.getByRole('status').first()).toContainText('502 Bad Gateway');
        await expect(gql.result.getByText('The response isn’t a JSON object')).toBeVisible();

        mode = 'blocked';
        await gql.run.click();
        const failure = gql.result.getByRole('alert');
        await expect(failure).toContainText('No response: the request was blocked or the server couldn’t be reached');
        await expect(failure).toContainText(`the server has to allow requests from ${new URL(test.info().project.use.baseURL).origin}`);
        await expect(failure).toContainText('Because of Authorization, Content-Type, the browser first sends a preflight (OPTIONS) request');
    });
});

test.describe('API Tester: GraphQL subscriptions', () => {
    test('run over graphql-transport-ws, answer pings, and stop cleanly', async ({ page }) => {
        const server = await mockSubscriptionServer(page, [{ data: { tick: { n: 1 } } }, { data: { tick: { n: 2 } } }]);
        await openTester(page, withVars({ token: 'ws-secret' }));
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        const query = 'subscription Ticks($every: Int) {\n  tick(every: $every) { n }\n}';
        await gql.query.fill(query);
        await gql.variables.fill('{"every": 5}');
        await gql.section('Subscriptions').click();
        await gql.panel.getByRole('textbox', { name: 'Connection payload (JSON, optional)' }).fill('{"token": "{{token}}"}');
        await gql.run.click();

        const status = gql.result.getByRole('status').first();
        await expect(status).toContainText('Subscribed');
        await expect(page.getByRole('group', { name: 'Protocol' }).getByRole('button', { name: 'GraphQL (connected)' })).toBeVisible();
        expect(server.url).toBe('wss://gql.example.test/graphql');
        expect(server.protocols).toEqual(['graphql-transport-ws']);
        await expect.poll(() => server.messages.map(m => m.type)).toEqual(['connection_init', 'subscribe', 'pong']);
        expect(server.messages[0]).toEqual({ type: 'connection_init', payload: { token: 'ws-secret' } });
        expect(server.messages[1]).toEqual({ id: '1', type: 'subscribe', payload: { query, variables: { every: 5 }, operationName: 'Ticks' } });

        const log = gql.result.getByRole('region', { name: 'Subscription' });
        await expect(row(log, 'Received', 'next JSON 25 B {"data":{"tick":{"n":1}}}')).toBeVisible();
        await expect(row(log, 'Received', 'next JSON 25 B {"data":{"tick":{"n":2}}}')).toBeVisible();
        await expect(row(log, 'Sent', 'JSON 15 B {"type":"pong"}')).toBeVisible();

        await gql.form.getByRole('button', { name: 'Stop' }).click();
        await expect(status).toContainText('Stopped');
        await expect.poll(() => server.messages.at(-1)).toEqual({ id: '1', type: 'complete' });
        expect(server.closed?.code).toBe(1000);
        await expect(page.getByRole('group', { name: 'Protocol' }).getByRole('button', { name: 'GraphQL', exact: true })).toBeVisible();
        await expect(gql.run).toBeVisible();

        // The payload and its token aren't stored
        const stored = await page.evaluate(() => ({ ...localStorage }));
        const rest = Object.entries(stored).filter(([key]) => key !== 'api-envs').map(([, value]) => value).join('\n');
        for (const secret of ['ws-secret', 'Ticks', 'tick']) expect(rest).not.toContain(secret);
    });

    test('explain a server that refuses the connection', async ({ page }) => {
        await page.routeWebSocket(/^wss:\/\/gql\.example\.test\//, (ws) => {
            ws.onMessage(() => ws.close({ code: 4403, reason: 'Forbidden' }));
        });
        await openTester(page);
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        await gql.query.fill('subscription { tick { n } }');
        await gql.section('Subscriptions').click();
        await gql.panel.getByRole('textbox', { name: 'Connection payload (JSON, optional)' }).fill('[1]');
        await gql.run.click();
        await expect(gql.form.getByRole('alert')).toContainText('The connection payload must be a JSON object, such as {"token": "abc"}.');
        await gql.panel.getByRole('textbox', { name: 'Connection payload (JSON, optional)' }).fill('');
        await gql.run.click();

        await expect(gql.result.getByRole('status').first()).toContainText('Couldn’t subscribe');
        await expect(gql.result.getByText('4403: Forbidden: the server refused the connection, often for missing credentials in the connection payload.')).toBeVisible();
        await expect(gql.result.getByRole('alert')).toContainText('The connection ended before the server acknowledged it.');
    });
});

test.describe('API Tester: the GraphQL tab is readable and accessible', () => {
    // A loaded schema with types open, and a response with data and an error
    async function fill(page) {
        await mockGraphql(page, () => ({ body: '{"data":{"user":{"name":"Ada"}},"errors":[{"message":"Partial result","path":["user","posts"],"locations":[{"line":1,"column":9}],"extensions":{"code":"PARTIAL"}}]}' }));
        await openTester(page);
        const gql = gqlPage(page);
        await gql.url.fill(GQL_URL);
        await gql.loadSchema.click();
        await gql.typeHeads.filter({ hasText: /^type\s*Query/ }).click();
        await gql.typeHeads.filter({ hasText: /^type\s*User/ }).click();
        await gql.typeHeads.filter({ hasText: /^enum\s*Role/ }).click();
        await gql.query.fill('{ user(id: "1") { name posts { title } } }');
        await gql.variables.fill('{"broken": }');
        return gql;
    }

    for (const [theme, hue] of [['light'], ['dark'], ['light', 60], ['dark', 200]]) {
        test(`axe and text contrast, ${theme} theme${hue ? `, accent hue ${hue}` : ''}`, async ({ page }) => {
            await useTheme(page, theme, hue);
            const gql = await fill(page);
            await page.waitForTimeout(300);
            const check = async () => {
                const { violations } = await new AxeBuilder({ page }).include('main').withTags(AXE_TAGS).analyze();
                expect(violations, violations.map(v => `${v.id}: ${v.help}\n${v.nodes.slice(0, 5).map(n => `    ${n.target.join(' ')}`).join('\n')}`).join('\n')).toEqual([]);
                const low = await page.evaluate(findLowContrast, 3);
                expect(low, low.join('\n')).toEqual([]);
            };
            await check();
            await gql.variables.fill('');
            await gql.run.click();
            await expect(gql.result.getByRole('heading', { name: '1 error' })).toBeVisible();
            await page.waitForTimeout(300);
            await check();
        });
    }

    test.describe('at 375px', () => {
        test.use({ viewport: { width: 375, height: 740 } });
        test('fits without horizontal scrolling', async ({ page }) => {
            const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            const gql = await fill(page);
            await page.waitForTimeout(200);
            expect(await overflow()).toBeLessThanOrEqual(0);
            await gql.variables.fill('');
            await gql.run.click();
            await expect(gql.result.getByRole('heading', { name: '1 error' })).toBeVisible();
            expect(await overflow()).toBeLessThanOrEqual(0);
        });
    });
});
