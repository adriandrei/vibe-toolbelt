import { describe, expect, it } from 'vitest'
import {
    INTROSPECTION_QUERY, chooseOperation, connectionInitMessage, fieldSnippet, findOperations, formatErrorPath, graphqlBody, insertField,
    jsonMemberText, namedTypeOf, offsetOf, operationLabel, readGraphqlErrors, readGraphqlResponse, readVariables, rootOperationOf, subscribeMessage, graphqlWsCloseText,
    schemaFromIntrospection, searchSchema, tokenizeGraphql, typeRefToString,
} from './graphql'

const named = (kind, name) => ({ kind, name, ofType: null })
const nonNull = (ofType) => ({ kind: 'NON_NULL', name: null, ofType })
const list = (ofType) => ({ kind: 'LIST', name: null, ofType })
const scalar = (name) => named('SCALAR', name)
const arg = (name, type, defaultValue = null, description = null) => ({ name, description, type, defaultValue })
const field = (name, type, args = [], extra = {}) => ({ name, description: null, args, type, isDeprecated: false, deprecationReason: null, ...extra })

// A small schema, as a server's introspection response would describe it
const INTROSPECTION = {
    data: {
        __schema: {
            queryType: { name: 'Query' },
            mutationType: { name: 'Mutation' },
            subscriptionType: null,
            types: [
                { kind: 'OBJECT', name: '__Schema', description: 'internal', fields: [], inputFields: null, interfaces: [], enumValues: null, possibleTypes: null },
                {
                    kind: 'OBJECT', name: 'User', description: 'Someone who can sign in.', interfaces: [named('INTERFACE', 'Node')], inputFields: null, enumValues: null, possibleTypes: null,
                    fields: [
                        field('id', nonNull(scalar('ID'))),
                        field('name', scalar('String'), [], { description: 'Display name' }),
                        field('role', named('ENUM', 'Role')),
                        field('posts', nonNull(list(nonNull(named('OBJECT', 'Post')))), [arg('first', nonNull(scalar('Int')), '10', 'How many')]),
                        field('oldName', scalar('String'), [], { isDeprecated: true, deprecationReason: 'Use name.' }),
                    ],
                },
                { kind: 'OBJECT', name: 'Post', description: null, interfaces: [], inputFields: null, enumValues: null, possibleTypes: null, fields: [field('title', nonNull(scalar('String')))] },
                {
                    kind: 'OBJECT', name: 'Query', description: null, interfaces: [], inputFields: null, enumValues: null, possibleTypes: null,
                    fields: [
                        field('user', named('OBJECT', 'User'), [arg('id', nonNull(scalar('ID')))]),
                        field('users', nonNull(list(named('OBJECT', 'User'))), [arg('role', named('ENUM', 'Role')), arg('limit', nonNull(scalar('Int')))]),
                        field('search', list(named('UNION', 'SearchResult')), [arg('filter', nonNull(named('INPUT_OBJECT', 'UserInput'))), arg('tags', nonNull(list(scalar('String'))))]),
                        field('version', nonNull(scalar('String'))),
                    ],
                },
                {
                    kind: 'OBJECT', name: 'Mutation', description: null, interfaces: [], inputFields: null, enumValues: null, possibleTypes: null,
                    fields: [field('setRole', named('OBJECT', 'User'), [arg('id', nonNull(scalar('ID'))), arg('role', nonNull(named('ENUM', 'Role'))), arg('notify', nonNull(scalar('Boolean')))])],
                },
                {
                    kind: 'ENUM', name: 'Role', description: 'What someone may do.', fields: null, inputFields: null, interfaces: null, possibleTypes: null,
                    enumValues: [
                        { name: 'ADMIN', description: 'Everything', isDeprecated: false, deprecationReason: null },
                        { name: 'READER', description: null, isDeprecated: false, deprecationReason: null },
                    ],
                },
                { kind: 'INPUT_OBJECT', name: 'UserInput', description: null, fields: null, interfaces: null, enumValues: null, possibleTypes: null, inputFields: [arg('name', scalar('String'))] },
                { kind: 'UNION', name: 'SearchResult', description: null, fields: null, inputFields: null, interfaces: null, enumValues: null, possibleTypes: [named('OBJECT', 'User'), named('OBJECT', 'Post')] },
                { kind: 'INTERFACE', name: 'Node', description: null, inputFields: null, interfaces: [], enumValues: null, possibleTypes: [named('OBJECT', 'User')], fields: [field('id', nonNull(scalar('ID')))] },
                { kind: 'SCALAR', name: 'ID', description: null, fields: null, inputFields: null, interfaces: null, enumValues: null, possibleTypes: null },
            ],
        },
    },
}
const { schema: SCHEMA } = schemaFromIntrospection(INTROSPECTION)
const TYPES = new Map(SCHEMA.types.map(t => [t.name, t]))
const fieldOf = (typeName, name) => TYPES.get(typeName).fields.find(f => f.name === name)

describe('tokenizeGraphql', () => {
    it('keeps strings, block strings and spreads whole, and skips comments and commas', () => {
        const source = 'query Q { a(s: "}{", t: """ { \\""" } """) # { comment\n ...F, b }'
        const tokens = tokenizeGraphql(source)
        expect(tokens.map(t => (t.kind === 'string' ? source.slice(t.start, t.end) : t.value ?? source.slice(t.start, t.end)))).toEqual([
            'query', 'Q', '{', 'a', '(', 's', ':', '"}{"', 't', ':', '""" { \\""" } """', ')', '...', 'F', 'b', '}',
        ])
    })

    it('reads numbers and tolerates unknown characters', () => {
        expect(tokenizeGraphql('a(n: -1.5e3) ~ %').map(t => t.kind)).toEqual(['name', 'punct', 'name', 'punct', 'number', 'punct'])
    })
})

describe('findOperations', () => {
    it('finds an anonymous query shorthand', () => {
        expect(findOperations('{ a { b } }')).toEqual([{ type: 'query', name: null, start: 0, end: 11 }])
    })

    it('finds named operations of each type, skipping fragments', () => {
        const source = 'query A { ...F }\nfragment F on T { b }\nmutation B($x: Int) { c(x: $x) { d } }\nsubscription C { e }'
        const ops = findOperations(source)
        expect(ops.map(operationLabel)).toEqual(['query A', 'mutation B', 'subscription C'])
        expect(ops.map(op => source.slice(op.start, op.end))).toEqual([
            'query A { ...F }',
            'mutation B($x: Int) { c(x: $x) { d } }',
            'subscription C { e }',
        ])
    })

    it('is not fooled by braces in default values, strings, block strings or comments', () => {
        const source = 'query A($in: In = {a: {b: 1}}) @live { a(s: "}") # } {\n b(t: """ } { """) }\nquery B { c }'
        expect(findOperations(source).map(operationLabel)).toEqual(['query A', 'query B'])
    })

    it('finds the operation in the introspection query', () => {
        expect(findOperations(INTROSPECTION_QUERY).map(operationLabel)).toEqual(['query IntrospectionQuery'])
    })
})

describe('chooseOperation', () => {
    const ops = (source) => findOperations(source)

    it('runs a lone operation, named or anonymous', () => {
        expect(chooseOperation(ops('{ a }'), null)).toMatchObject({ operationName: null })
        expect(chooseOperation(ops('query Me { a }'), 'Other')).toMatchObject({ operationName: 'Me' })
    })

    it('needs a choice among several operations', () => {
        const source = 'query A { a } mutation B { b }'
        expect(chooseOperation(ops(source), 'B')).toMatchObject({ operationName: 'B', operation: { type: 'mutation' } })
        expect(chooseOperation(ops(source), null).error).toBe('This document has several operations: choose the one to run.')
    })

    it('explains documents that break the operation rules', () => {
        expect(chooseOperation(ops(''), null).error).toContain('The query has no operation')
        expect(chooseOperation(ops('query A { a } { b }'), 'A').error).toContain('has to name each of them')
        expect(chooseOperation(ops('query A { a } query A { b }'), 'A').error).toBe('Each operation needs its own name, and “A” is used twice.')
    })
})

describe('variables and the request body', () => {
    it('readVariables accepts nothing, null or an object, kept as written', () => {
        expect(readVariables('  ')).toEqual({ json: 'null' })
        expect(readVariables(' null ')).toEqual({ json: 'null' })
        expect(readVariables('{ "id": 12345678901234567890 }')).toEqual({ json: '{ "id": 12345678901234567890 }' })
    })

    it('readVariables explains invalid variables', () => {
        expect(readVariables('{"id": }').error).toMatch(/^The variables aren’t valid JSON: /)
        expect(readVariables('[1, 2]').error).toBe('The variables must be a JSON object, such as {"id": 1}.')
        expect(readVariables('"id"').error).toBe('The variables must be a JSON object, such as {"id": 1}.')
    })

    it('graphqlBody is JSON with the query, the exact variables and the operation name', () => {
        const query = 'query A($id: ID!) {\n  user(id: $id) { name }\n}'
        const body = graphqlBody(query, '{ "id": 12345678901234567890 }', 'A')
        expect(JSON.parse(body)).toEqual({ query, variables: { id: Number('12345678901234567890') }, operationName: 'A' })
        expect(body).toContain('"variables":{ "id": 12345678901234567890 }')
        expect(JSON.parse(graphqlBody('{ a }', 'null', null))).toEqual({ query: '{ a }', variables: null, operationName: null })
    })
})

describe('introspection', () => {
    it('asks for descriptions, deprecated fields and deep type references', () => {
        expect(INTROSPECTION_QUERY).toContain('fields(includeDeprecated: true)')
        expect(INTROSPECTION_QUERY).toContain('enumValues(includeDeprecated: true)')
        expect(INTROSPECTION_QUERY.match(/ofType/g)).toHaveLength(7)
    })

    it('typeRefToString and namedTypeOf unwrap lists and non-null types', () => {
        const ref = nonNull(list(nonNull(scalar('ID'))))
        expect(typeRefToString(ref)).toBe('[ID!]!')
        expect(namedTypeOf(ref)).toBe('ID')
        expect(typeRefToString(null)).toBe('?')
    })

    it('schemaFromIntrospection builds the explorer tree, root types first', () => {
        expect(SCHEMA.roots).toEqual({ query: 'Query', mutation: 'Mutation', subscription: null })
        expect(SCHEMA.types.map(t => t.name)).toEqual(['Query', 'Mutation', 'ID', 'Node', 'Post', 'Role', 'SearchResult', 'User', 'UserInput'])
        const user = TYPES.get('User')
        expect(user).toMatchObject({ kind: 'OBJECT', description: 'Someone who can sign in.', interfaces: ['Node'] })
        expect(user.fields.map(f => `${f.name}: ${f.type}`)).toEqual(['id: ID!', 'name: String', 'role: Role', 'posts: [Post!]!', 'oldName: String'])
        expect(fieldOf('User', 'name').description).toBe('Display name')
        expect(fieldOf('User', 'oldName')).toMatchObject({ deprecated: true, deprecationReason: 'Use name.' })
        expect(fieldOf('User', 'posts').args).toEqual([
            { name: 'first', description: 'How many', type: 'Int!', namedType: 'Int', defaultValue: '10', required: false },
        ])
        expect(fieldOf('Query', 'user').args[0]).toMatchObject({ name: 'id', type: 'ID!', required: true })
        expect(TYPES.get('Role').enumValues.map(v => v.name)).toEqual(['ADMIN', 'READER'])
        expect(TYPES.get('SearchResult').possibleTypes).toEqual(['User', 'Post'])
        expect(TYPES.get('UserInput').inputFields.map(f => f.name)).toEqual(['name'])
    })

    it('schemaFromIntrospection explains a response without a schema', () => {
        expect(schemaFromIntrospection({ data: null, errors: [{ message: 'Introspection is disabled' }] }).error).toContain('introspection may be turned off')
    })

    it('rootOperationOf names root types only', () => {
        expect(rootOperationOf(SCHEMA, 'Query')).toBe('query')
        expect(rootOperationOf(SCHEMA, 'Mutation')).toBe('mutation')
        expect(rootOperationOf(SCHEMA, 'User')).toBeNull()
    })

    it('searchSchema keeps matching types whole, and only the matching fields of others', () => {
        const results = searchSchema(SCHEMA, 'user')
        expect(results.map(r => r.type.name)).toEqual(['Query', 'User', 'UserInput'])
        expect([...results[0].fields]).toEqual(['user', 'users'])
        expect(results[1].fields).toBeNull()
        expect(searchSchema(SCHEMA, 'display').map(r => [r.type.name, [...r.fields]])).toEqual([['User', ['name']]])
        expect(searchSchema(SCHEMA, '  ')).toHaveLength(SCHEMA.types.length)
    })
})

describe('inserting fields', () => {
    it('fieldSnippet adds required arguments with placeholders, and a selection set for objects', () => {
        expect(fieldSnippet(fieldOf('User', 'name'), TYPES)).toEqual({ text: 'name', selection: [4, 4] })
        expect(fieldSnippet(fieldOf('User', 'posts'), TYPES, '  ')).toEqual({ text: 'posts {\n    \n  }', selection: [12, 12] })
        // The caret goes inside the quotes of the first placeholder
        expect(fieldSnippet(fieldOf('Query', 'user'), TYPES)).toEqual({ text: 'user(id: "") {\n  \n}', selection: [10, 10] })
        // Numbers, enums, booleans, lists and input objects get values that parse; the first is selected
        expect(fieldSnippet(fieldOf('Query', 'users'), TYPES)).toEqual({ text: 'users(limit: 0) {\n  \n}', selection: [13, 14] })
        expect(fieldSnippet(fieldOf('Mutation', 'setRole'), TYPES).text).toBe('setRole(id: "", role: ADMIN, notify: false) {\n  \n}')
        expect(fieldSnippet(fieldOf('Query', 'search'), TYPES).text).toBe('search(filter: {}, tags: []) {\n  \n}')
    })

    it('insertField wraps a root field in an operation in an empty editor', () => {
        const { text, selection } = insertField('', 0, 0, fieldOf('Query', 'user'), 'Query', SCHEMA, TYPES)
        expect(text).toBe('query {\n  user(id: "") {\n    \n  }\n}')
        expect(text.slice(0, selection[0])).toBe('query {\n  user(id: "')
        expect(insertField('', 0, 0, fieldOf('Mutation', 'setRole'), 'Mutation', SCHEMA, TYPES).text).toMatch(/^mutation \{\n {2}setRole\(/)
    })

    it('insertField inserts at the caret inside an operation, with its indentation', () => {
        const query = 'query {\n  user(id: "1") {\n    \n  }\n}'
        const caret = query.indexOf('\n  }')
        const { text, selection } = insertField(query, caret, caret, fieldOf('User', 'posts'), 'User', SCHEMA, TYPES)
        expect(text).toBe('query {\n  user(id: "1") {\n    posts {\n      \n    }\n  }\n}')
        expect(text.slice(selection[0], selection[0] + 7)).toBe('\n    }\n')
    })

    it('insertField puts a field after another one on its own line', () => {
        const query = 'query {\n  user(id: "1") {\n    name\n  }\n}'
        const caret = query.indexOf('name') + 4
        const first = insertField(query, caret, caret, fieldOf('User', 'id'), 'User', SCHEMA, TYPES)
        expect(first.text).toBe('query {\n  user(id: "1") {\n    name\n    id\n  }\n}')
        const second = insertField(first.text, first.selection[0], first.selection[1], fieldOf('User', 'posts'), 'User', SCHEMA, TYPES)
        expect(second.text).toBe('query {\n  user(id: "1") {\n    name\n    id\n    posts {\n      \n    }\n  }\n}')
    })

    it('insertField replaces the selection', () => {
        const query = '{\n  version\n}'
        const start = query.indexOf('version')
        expect(insertField(query, start, start + 7, fieldOf('User', 'name'), 'User', SCHEMA, TYPES).text).toBe('{\n  name\n}')
    })

    it('insertField starts a new operation for a root field outside the existing ones', () => {
        const query = 'query A { version }'
        const { text } = insertField(query, query.length, query.length, fieldOf('Mutation', 'setRole'), 'Mutation', SCHEMA, TYPES)
        expect(text).toBe('query A { version }\n\nmutation {\n  setRole(id: "", role: ADMIN, notify: false) {\n    \n  }\n}')
        expect(insertField(query, 0, 0, fieldOf('Query', 'version'), 'Query', SCHEMA, TYPES).text).toBe('query {\n  version\n}\n\nquery A { version }')
    })
})

describe('responses', () => {
    it('jsonMemberText returns a member’s exact text', () => {
        const text = '{ "data" : {"id":12345678901234567890,"s":"}\\"]"} , "errors":[{"message":"x"}], "extensions": null }'
        expect(jsonMemberText(text, 'data')).toBe('{"id":12345678901234567890,"s":"}\\"]"}')
        expect(jsonMemberText(text, 'errors')).toBe('[{"message":"x"}]')
        expect(jsonMemberText(text, 'extensions')).toBe('null')
        expect(jsonMemberText(text, 'missing')).toBeNull()
        expect(jsonMemberText('[1]', 'data')).toBeNull()
        expect(jsonMemberText('{"a\\"b": 1, "data": true}', 'data')).toBe('true')
        expect(jsonMemberText('{}', 'data')).toBeNull()
    })

    it('formatErrorPath and readGraphqlErrors make errors readable', () => {
        expect(formatErrorPath(['user', 'posts', 0, 'title'])).toBe('user.posts[0].title')
        expect(formatErrorPath(undefined)).toBe('')
        expect(readGraphqlErrors([
            { message: 'Not found', path: ['user'], locations: [{ line: 2, column: 3 }, { line: 0, column: 1 }], extensions: { code: 'NOT_FOUND' } },
            { error: 'odd server' },
        ])).toEqual([
            { message: 'Not found', path: 'user', locations: [{ line: 2, column: 3 }], extensions: { code: 'NOT_FOUND' } },
            { message: '{"error":"odd server"}', path: '', locations: [], extensions: null },
        ])
        expect(readGraphqlErrors(null)).toEqual([])
    })

    it('offsetOf finds a line and column, whatever the line breaks', () => {
        const text = 'ab\ncd\r\nef\rgh'
        expect(offsetOf(text, 1, 1)).toBe(0)
        expect(text[offsetOf(text, 2, 2)]).toBe('d')
        expect(text[offsetOf(text, 3, 1)]).toBe('e')
        expect(text[offsetOf(text, 4, 2)]).toBe('h')
        expect(offsetOf(text, 2, 99)).toBe(text.indexOf('\r'))
        expect(offsetOf(text, 9, 1)).toBe(text.length)
    })
})

describe('readGraphqlResponse', () => {
    it('keeps data exact, reads errors, and re-indents the whole body', () => {
        const text = '{"data":{"user":{"id":12345678901234567890}},"errors":[{"message":"Partial","path":["user","posts"]}],"extensions":{"cost":3}}'
        const response = readGraphqlResponse(text, 'application/graphql-response+json; charset=utf-8')
        expect(response.dataText).toBe('{"user":{"id":12345678901234567890}}')
        expect(response.extensionsText).toBe('{"cost":3}')
        expect(response.errors).toEqual([{ message: 'Partial', path: 'user.posts', locations: [], extensions: null }])
        expect(response.prettyText).toContain('"id": 12345678901234567890')
        expect(response.parseError).toBeNull()
    })

    it('tells data: null from a missing data member', () => {
        expect(readGraphqlResponse('{"data":null,"errors":[{"message":"x"}]}').dataText).toBe('null')
        expect(readGraphqlResponse('{"errors":[{"message":"x"}]}').dataText).toBeNull()
    })

    it('reports bodies that aren’t a JSON object', () => {
        expect(readGraphqlResponse('<html>Bad gateway</html>', 'text/html')).toMatchObject({ json: null, parseError: null, prettyText: null, errors: [] })
        expect(readGraphqlResponse('{"data": ', 'application/json').parseError).toMatch(/\S/)
        expect(readGraphqlResponse('[1, 2]', 'application/json')).toMatchObject({ json: null, dataText: null, prettyText: '[\n  1,\n  2\n]' })
    })
})

describe('subscription messages', () => {
    it('connectionInitMessage adds an optional payload object, kept as written', () => {
        expect(connectionInitMessage('  ')).toEqual({ text: '{"type":"connection_init"}' })
        expect(connectionInitMessage('{ "token": "abc", "n": 12345678901234567890 }')).toEqual({
            text: '{"type":"connection_init","payload":{ "token": "abc", "n": 12345678901234567890 }}',
        })
        expect(connectionInitMessage(' null ')).toEqual({ text: '{"type":"connection_init"}' })
        expect(connectionInitMessage('[1]').error).toBe('The connection payload must be a JSON object, such as {"token": "abc"}.')
        expect(connectionInitMessage('{bad').error).toMatch(/^The connection payload isn’t valid JSON: \S/)
    })

    it('subscribeMessage wraps the request body', () => {
        const body = graphqlBody('subscription S { tick }', 'null', 'S')
        expect(JSON.parse(subscribeMessage(1, body))).toEqual({ id: '1', type: 'subscribe', payload: { query: 'subscription S { tick }', variables: null, operationName: 'S' } })
    })

    it('graphqlWsCloseText explains the protocol’s close codes only', () => {
        expect(graphqlWsCloseText(4406)).toContain('doesn’t speak graphql-transport-ws')
        expect(graphqlWsCloseText(4403)).toContain('Forbidden')
        expect(graphqlWsCloseText(1000)).toBeNull()
    })
})
