import { describe, expect, it } from 'vitest'
import { looksLikeApiDescription } from './apiDescription'
import { apiDescriptionKind, readApiDescription } from './apiImport'
import { mergeEnvironment, mergeRequests } from './apiMerge'

const OPENAPI = `
openapi: 3.1.0
info: { title: Pet Store, version: '1' }
servers:
  - url: https://{region}.api.example.com/v1/
    variables: { region: { default: eu } }
security:
  - bearerAuth: []
tags: [{ name: pets }]
paths:
  /pets:
    parameters:
      - { name: X-Tenant, in: header, required: true, schema: { type: string }, example: acme }
    get:
      summary: List pets
      tags: [pets]
      parameters:
        - { name: status, in: query, required: true, schema: { type: string, enum: [available, sold] } }
        - { name: ids, in: query, required: true, schema: { type: array, items: { type: integer } }, example: [1, 2] }
        - { name: limit, in: query, schema: { type: integer, default: 20 } }
      responses:
        '200': { description: ok, content: { application/json: { schema: { type: array } } } }
    post:
      operationId: createPet
      tags: [pets]
      security: [{ apiKey: [] }]
      requestBody:
        content:
          application/xml: { schema: { $ref: '#/components/schemas/Pet' } }
          application/json: { schema: { $ref: '#/components/schemas/Pet' } }
      responses: { '201': { description: made } }
  /pets/{pet-id}/photos/{n}:
    get:
      security: []
      parameters:
        - { name: pet-id, in: path, required: true, schema: { type: string, format: uuid } }
        - { name: n, in: path, required: true, schema: { type: integer, minimum: 3 } }
      responses: { default: { description: any } }
    delete:
      security: [{ basic: [] }]
      responses: { '204': { description: gone } }
components:
  securitySchemes:
    bearerAuth: { type: http, scheme: bearer }
    basic: { type: http, scheme: basic }
    apiKey: { type: apiKey, in: header, name: X-API-Key }
  schemas:
    Pet:
      type: object
      properties:
        id: { type: integer, readOnly: true }
        name: { type: string, examples: [Rex] }
        born: { type: string, format: date }
        owner: { oneOf: [{ type: 'null' }, { $ref: '#/components/schemas/Owner' }] }
        parent: { $ref: '#/components/schemas/Pet' }
        tags: { type: array, items: { type: string } }
    Owner:
      allOf:
        - { type: object, properties: { email: { type: string, format: email } } }
        - { type: object, properties: { vip: { type: boolean } } }
`

const byName = (result, name) => result.requests.find(r => r.name === name)
const vars = (result) => Object.fromEntries(result.variables.map(v => [v.key, v.value]))

describe('OpenAPI 3', () => {
    it('turns operations into requests with variables for what changes', async () => {
        const result = await readApiDescription(OPENAPI)
        expect(result).toMatchObject({ kind: 'openapi', format: 'OpenAPI 3.1.0', name: 'Pet Store', hasOptional: true, warnings: [] })
        expect(result.requests.map(r => r.name)).toEqual(['List pets', 'createPet', 'GET /pets/{pet-id}/photos/{n}', 'DELETE /pets/{pet-id}/photos/{n}'])
        const list = byName(result, 'List pets')
        expect(list).toMatchObject({ folder: 'pets', optional: ['limit'] })
        expect(list.request).toEqual({
            method: 'GET', url: '{{baseUrl}}/pets?status=available&ids=1&ids=2',
            headers: [{ key: 'Accept', value: 'application/json' }, { key: 'X-Tenant', value: 'acme' }],
            bodyType: 'none', body: '', form: [], auth: { type: 'bearer', username: '', password: '', token: '{{bearerToken}}' },
        })
        expect(vars(result)).toEqual({ baseUrl: 'https://eu.api.example.com/v1', bearerToken: '', apiKey: '', 'pet-id': '00000000-0000-4000-8000-000000000000', n: '3', username: '', password: '' })
    })

    it('builds a JSON body from the schema, without read-only or endless parts', async () => {
        const { request } = byName(await readApiDescription(OPENAPI), 'createPet')
        expect(request.bodyType).toBe('json')
        expect(JSON.parse(request.body)).toEqual({ name: 'Rex', born: '2025-01-31', owner: { email: 'user@example.com', vip: true }, tags: ['string'] })
        expect(request.headers).toContainEqual({ key: 'X-API-Key', value: '{{apiKey}}' })
        expect(request.auth.type).toBe('none')
    })

    it('respects "no security" and basic auth', async () => {
        const result = await readApiDescription(OPENAPI)
        expect(byName(result, 'GET /pets/{pet-id}/photos/{n}').request).toMatchObject({ url: '{{baseUrl}}/pets/{{pet-id}}/photos/{{n}}', auth: { type: 'none' } })
        expect(byName(result, 'DELETE /pets/{pet-id}/photos/{n}').request.auth).toMatchObject({ type: 'basic', username: '{{username}}', password: '{{password}}' })
    })

    it('can include optional parameters', async () => {
        const result = await readApiDescription(OPENAPI, { includeOptional: true })
        expect(byName(result, 'List pets').request.url).toBe('{{baseUrl}}/pets?status=available&ids=1&ids=2&limit=20')
        expect(byName(result, 'List pets').optional).toEqual([])
    })

    it('handles forms, uploads, vendor JSON types and outside references', async () => {
        const op = (content) => ({ requestBody: { content }, responses: {} })
        const doc = {
            openapi: '3.0.3', info: { title: 'T' }, servers: [{ url: '/api' }],
            paths: {
                '/form': { post: op({ 'application/x-www-form-urlencoded': { example: { q: 'a b&c', n: 1 } } }) },
                '/upload': { post: op({ 'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, title: { type: 'string', example: 'Hi' } } } } }) },
                '/vendor': { post: op({ 'application/vnd.api+json': { examples: { one: { value: { a: 1 } } } } }) },
                '/outside': { post: op({ 'application/json': { schema: { $ref: 'other.yaml#/Pet' } } }) },
            },
        }
        const { requests, warnings, variables } = await readApiDescription(JSON.stringify(doc))
        const [form, upload, vendor, outside] = requests.map(r => r.request)
        expect(form).toMatchObject({ bodyType: 'form', body: 'q=a%20b%26c&n=1' })
        expect(upload).toMatchObject({ bodyType: 'multipart', form: [{ key: 'title', value: 'Hi' }] })
        expect(vendor.headers).toEqual([{ key: 'Content-Type', value: 'application/vnd.api+json' }])
        expect(JSON.parse(vendor.body)).toEqual({ a: 1 })
        expect(outside.url).toBe('{{baseUrl}}/outside')
        expect(variables[0]).toEqual({ key: 'baseUrl', value: '/api' })
        expect(warnings.join('\n')).toMatch(/doesn’t name a server[\s\S]*File fields[\s\S]*other files/)
    })
})

describe('Swagger 2.0', () => {
    it('reads host, body and form parameters, and API keys', async () => {
        const doc = {
            swagger: '2.0', info: { title: 'Old' }, host: 'api.example.com', basePath: '/v2/', schemes: ['http', 'https'], consumes: ['application/json'], produces: ['application/json'],
            securityDefinitions: { key: { type: 'apiKey', in: 'query', name: 'api_key' }, oauth: { type: 'oauth2', flow: 'implicit' } },
            paths: {
                '/a/{id}': { put: { security: [{ key: [] }], parameters: [{ name: 'id', in: 'path', required: true, type: 'integer' }, { name: 'body', in: 'body', schema: { $ref: '#/definitions/A' } }] } },
                '/b': { post: { security: [{ oauth: [] }], consumes: ['application/x-www-form-urlencoded'], parameters: [{ name: 'x', in: 'formData', type: 'string', default: 'y' }] }, get: { parameters: [{ name: 's', in: 'query', required: true, type: 'array', items: { type: 'string', enum: ['p'] }, collectionFormat: 'multi' }] } },
            },
            definitions: { A: { type: 'object', properties: { n: { type: 'number', example: 2.5 } } } },
        }
        const result = await readApiDescription(JSON.stringify(doc))
        const [put, get, post] = result.requests.map(r => r.request)
        expect(result.format).toBe('Swagger 2.0')
        expect(vars(result)).toEqual({ baseUrl: 'https://api.example.com/v2', id: '1', key: '', accessToken: '' })
        expect(put.url).toBe('{{baseUrl}}/a/{{id}}?api_key={{key}}')
        expect(JSON.parse(put.body)).toEqual({ n: 2.5 })
        expect(get.url).toBe('{{baseUrl}}/b?s=p')
        expect(post).toMatchObject({ bodyType: 'form', body: 'x=y', auth: { type: 'bearer', token: '{{accessToken}}' } })
    })
})

const POSTMAN = {
    info: { name: 'My API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
    event: [{ listen: 'prerequest', script: { exec: ['console.log(1)'] } }],
    variable: [{ key: 'base url', value: 'https://api.example.com' }, { key: 'off', value: 'x', disabled: true }],
    item: [
        {
            name: 'Users', item: [
                {
                    name: 'Get user', request: {
                        method: 'GET', header: [{ key: 'X-A', value: '1' }, { key: 'X-Off', value: '2', disabled: true }],
                        url: { raw: '{{base url}}/users/:id/posts/:post?q=1', variable: [{ key: 'id', value: 'a b' }, { key: 'post', value: '' }] },
                    },
                },
                { name: 'Sign in', request: { method: 'POST', auth: { type: 'noauth' }, url: 'https://api.example.com/login', body: { mode: 'raw', raw: '{"id":"{{$guid}}"}', options: { raw: { language: 'json' } } } } },
            ],
        },
        { name: 'Form', request: { method: 'POST', auth: { type: 'apikey', apikey: { key: 'k', value: 'v', in: 'query' } }, url: { protocol: 'https', host: ['x', 'test'], path: ['f'] }, body: { mode: 'urlencoded', urlencoded: [{ key: 'a', value: 'b c' }, { key: 'z', value: '1', disabled: true }] } } },
        { name: 'Upload', request: { method: 'POST', auth: { type: 'awsv4' }, url: 'https://x.test', body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file', src: 'a.png' }, { key: 't', value: 'v', type: 'text' }] } } },
        { name: 'Query', request: { method: 'POST', url: 'https://x.test/graphql', body: { mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{"a":1}' } } } },
        { name: 'Query', request: 'https://x.test/plain' },
    ],
}

describe('Postman', () => {
    it('reads folders, inherited auth, path variables and bodies', async () => {
        const result = await readApiDescription(JSON.stringify(POSTMAN))
        const [user, login, form, upload, graphql, plain] = result.requests
        expect(result).toMatchObject({ kind: 'postman', name: 'My API', variables: [{ key: 'base_url', value: 'https://api.example.com' }] })
        expect(user).toMatchObject({ name: 'Get user', folder: 'Users' })
        expect(user.request).toMatchObject({ url: '{{base_url}}/users/a%20b/posts/{{post}}?q=1', headers: [{ key: 'X-A', value: '1' }], auth: { type: 'bearer', token: '{{token}}' } })
        expect(login.request).toMatchObject({ auth: { type: 'none' }, bodyType: 'json', body: '{"id":"{{$guid}}"}' })
        expect(form.request).toMatchObject({ url: 'https://x.test/f?k=v', bodyType: 'form', body: 'a=b%20c' })
        expect(upload.request).toMatchObject({ bodyType: 'multipart', form: [{ key: 't', value: 'v' }], auth: { type: 'none' } })
        expect(JSON.parse(graphql.request.body)).toEqual({ query: '{ me { id } }', variables: { a: 1 } })
        expect(plain).toMatchObject({ name: 'Query (2)', request: { method: 'GET', url: 'https://x.test/plain' } })
        expect(result.warnings).toHaveLength(4)
    })

    it('reads environments', async () => {
        const result = await readApiDescription(JSON.stringify({ name: 'Staging', values: [{ key: 'host', value: 'h', enabled: true }, { key: 'no', value: 'x', enabled: false }], _postman_variable_scope: 'environment' }))
        expect(result).toMatchObject({ kind: 'postman-env', name: 'Staging', requests: [], variables: [{ key: 'host', value: 'h' }] })
    })
})

describe('what is not an API description', () => {
    it('is refused with a reason', async () => {
        await expect(readApiDescription('  ')).rejects.toThrow('empty')
        await expect(readApiDescription('{"a":')).rejects.toThrow('valid JSON')
        await expect(readApiDescription('a: [1')).rejects.toThrow('valid YAML')
        await expect(readApiDescription('{"a":1}')).rejects.toThrow('isn’t an OpenAPI')
        await expect(readApiDescription('{"id":"1","order":[],"requests":[]}')).rejects.toThrow('Collection v2.1')
        await expect(readApiDescription('{"openapi":"3.0.0","paths":{}}')).rejects.toThrow('no operations')
    })

    it('is told apart from raw text', () => {
        expect(looksLikeApiDescription(OPENAPI)).toBe(true)
        expect(looksLikeApiDescription(JSON.stringify(POSTMAN))).toBe(true)
        expect(looksLikeApiDescription('{\n  "openapi": "3.0.1",')).toBe(true)
        expect(looksLikeApiDescription('{"openapi":true}')).toBe(false)
        expect(looksLikeApiDescription('We use openapi: 3.0')).toBe(false)
        expect(apiDescriptionKind({ info: {}, item: 1 })).toBeNull()
        expect(apiDescriptionKind(null)).toBeNull()
    })
})

it('survives odd and very deep documents', async () => {
    const odd = { openapi: '3.0.0', info: null, servers: 'x', security: [null], paths: { '/x': null, '/y': { get: { parameters: [null, { $ref: '#/nope' }, { $ref: '#/a' }], requestBody: 5, responses: [] } } }, a: { $ref: '#/a' } }
    expect((await readApiDescription(JSON.stringify(odd))).requests).toHaveLength(1)
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { $ref: `#/components/schemas/S${i}` }]))
    const schemas = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`S${i}`, { type: 'object', properties: wide }]))
    const started = performance.now()
    const deep = await readApiDescription(JSON.stringify({ openapi: '3.0.0', paths: { '/z': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } } } } }, components: { schemas } }))
    expect(deep.requests[0].request.body.length).toBeLessThan(1_000_000)
    expect(performance.now() - started).toBeLessThan(2000)
})

describe('merging', () => {
    let n = 0
    const newId = () => `n${++n}`

    it('keeps values the user filled in when an API is imported again', () => {
        const envs = [{ id: 'default', name: 'Default', vars: [] }, { id: 'e1', name: 'API', vars: [{ id: 1, key: 'baseUrl', value: 'http://localhost' }, { id: 2, key: 'token', value: 'secret' }, { id: 3, key: 'id', value: '' }] }]
        const merged = mergeEnvironment(envs, 'API', [{ key: 'baseUrl', value: 'https://prod' }, { key: 'token', value: '' }, { key: 'id', value: '7' }, { key: 'extra', value: 'x' }], newId)
        expect(merged.id).toBe('e1')
        expect(merged.envs[1].vars.map(v => [v.key, v.value])).toEqual([['baseUrl', 'http://localhost'], ['token', 'secret'], ['id', '7'], ['extra', 'x']])
        const added = mergeEnvironment(envs, 'Other', [{ key: 'a', value: 'b' }], newId)
        expect(added.envs).toHaveLength(3)
        expect(added.envs[2]).toMatchObject({ id: added.id, name: 'Other', vars: [{ key: 'a', value: 'b' }] })
    })

    it('replaces only the group’s earlier import', () => {
        const saved = [{ id: 1, name: 'Mine' }, { id: 2, name: 'Old', group: 'API' }]
        const requests = [{ name: 'New', folder: 'f', request: { method: 'GET' } }]
        expect(mergeRequests(saved, 'API', requests, { replace: true, now: 5, newId }).map(r => r.name)).toEqual(['Mine', 'New'])
        expect(mergeRequests(saved, 'API', requests, { replace: false, now: 5, newId })).toHaveLength(3)
    })
})
