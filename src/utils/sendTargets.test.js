import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getTool } from '../config/tools'
import { ROUTE_MAP } from '../routes'
import { sendTargets } from './sendTargets'

const tools = (text, options) => sendTargets(text, options).targets.map(t => t.tool)

describe('sendTargets', () => {
    it('puts the tools for the format first', () => {
        expect(sendTargets('{"a":1}').targets[0]).toEqual({ tool: '/formatters', mode: 'json' })
        expect(tools('[{"a":1},{"a":2}]').slice(0, 3)).toEqual(['/csv-json', '/sql', '/formatters'])
        expect(tools('id,name\n1,Ada\n2,Bob\n3,Cy').slice(0, 2)).toEqual(['/csv-json', '/sql'])
        expect(tools('https://example.com/?a=1').slice(0, 2)).toEqual(['/url', '/qrcode'])
        expect(tools('aGVsbG8gd29ybGQsIGhlbGxv')[0]).toBe('/base64')
        expect(tools('{"openapi":"3.0.0","info":{},"paths":{}}')[0]).toBe('/api-tester')
        expect(sendTargets('{"a":1}').label).toBe('JSON')
    })

    it('offers general tools for plain text, never the tool it comes from', () => {
        expect(sendTargets('just some words')).toEqual({ label: null, targets: [{ tool: '/inspect' }, { tool: '/diff' }, { tool: '/qrcode' }, { tool: '/base64', mode: 'encode' }, { tool: '/hash' }, { tool: '/privacy-scanner' }] })
        expect(tools('{"a":1}', { from: '/formatters' })).not.toContain('/formatters')
        expect(tools('pear\napple\nfig', { from: '/case' })).toContain('/list')
        expect(tools('x '.repeat(2000))).not.toContain('/qrcode')
    })

    it('offers nothing for empty or huge text', () => {
        for (const text of ['', '  \n', null, undefined, 'x'.repeat(5 * 1024 * 1024 + 1)]) expect(sendTargets(text).targets).toEqual([])
    })

    it('only names tools that exist and read smart input', () => {
        const source = fs.readFileSync(new URL('./sendTargets.js', import.meta.url), 'utf8')
        const paths = new Set([...source.matchAll(/\['(\/[\w-]+)'/g)].map(m => m[1]))
        expect(paths.size).toBeGreaterThan(20)
        const routes = fs.readFileSync(new URL('../routes.js', import.meta.url), 'utf8')
        for (const path of paths) {
            expect(getTool(path), path).toBeTruthy()
            expect(ROUTE_MAP[path], path).toBeTruthy()
            const component = new RegExp(`'${path}': (\\w+)`).exec(routes)[1]
            const file = new RegExp(`const ${component} = lazy\\(\\(\\) => import\\('\\./pages/(\\w+)'\\)`).exec(routes)[1]
            expect(fs.readFileSync(new URL(`../pages/${file}.jsx`, import.meta.url), 'utf8'), path).toContain('useSmartInput(')
        }
    })
})
