import { describe, expect, it } from 'vitest'
import { applyClientHints, parseUserAgent } from './userAgent'

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const flat = (r) => [r.browser.name, r.browser.version, r.engine.name, r.os.name, r.os.version, r.device.type, r.device.vendor, r.device.model, r.cpu.architecture]

// [what, string, browser, version, engine, os, os version, device type, vendor, model, cpu]
const REAL = [
    ['Chrome on Windows', CHROME_WIN, 'Chrome', '131.0.0.0', 'Blink', 'Windows', '10 or 11', null, null, null, 'amd64'],
    ['Edge', `${CHROME_WIN} Edg/131.0.2903.86`, 'Microsoft Edge', '131.0.2903.86', 'Blink', 'Windows', '10 or 11', null, null, null, 'amd64'],
    ['Opera', `${CHROME_WIN} OPR/116.0.0.0`, 'Opera', '116.0.0.0', 'Blink', 'Windows', '10 or 11', null, null, null, 'amd64'],
    ['Edge Legacy', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/64.0.3282.140 Safari/537.36 Edge/18.17763', 'Microsoft Edge', '18.17763', 'EdgeHTML', 'Windows', '10 or 11', null, null, null, 'amd64'],
    ['Internet Explorer 11', 'Mozilla/5.0 (Windows NT 6.1; WOW64; Trident/7.0; rv:11.0) like Gecko', 'Internet Explorer', '11.0', 'Trident', 'Windows', '7', null, null, null, 'amd64'],
    ['Safari on a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'Safari', '18.1', 'WebKit', 'macOS', '10.15.7', null, 'Apple', 'Mac', null],
    ['Firefox on Ubuntu', 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0', 'Firefox', '132.0', 'Gecko', 'Ubuntu', null, null, null, null, 'amd64'],
    ['ChromeOS', 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome', '131.0.0.0', 'Blink', 'ChromeOS', '14541.0.0', null, null, null, 'amd64'],
    ['Safari on an iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'Safari', '17.5', 'WebKit', 'iOS', '17.5', 'mobile', 'Apple', 'iPhone', null],
    ['Chrome on an iPhone is WebKit', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1', 'Chrome', '131.0.6778.73', 'WebKit', 'iOS', '17.7', 'mobile', 'Apple', 'iPhone', null],
    ['an iPad', 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1', 'Safari', '16.6', 'WebKit', 'iPadOS', '16.6', 'tablet', 'Apple', 'iPad', null],
    ['Instagram on an iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21G93 Instagram 350.0.0.25.88 (iPhone14,5; iOS 17_6; en_US; en; scale=3.00; 1170x2532; 633341523)', 'Instagram', '350.0.0.25.88', 'WebKit', 'iOS', '17.6', 'mobile', 'Apple', 'iPhone', null],
    ['Chrome on a Pixel', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36', 'Chrome', '129.0.0.0', 'Blink', 'Android', '14', 'mobile', 'Google', 'Pixel 8', null],
    ['Chrome’s reduced string, whose model is always K', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 'Chrome', '131.0.0.0', 'Blink', 'Android', '10', 'mobile', null, null, null],
    ['Samsung Internet', 'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', 'Samsung Internet', '25.0', 'Blink', 'Android', '14', 'mobile', 'Samsung', 'SM-S918B', null],
    ['an Android tablet (no “Mobile”)', 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', 'Chrome', '130.0.0.0', 'Blink', 'Android', '13', 'tablet', 'Samsung', 'SM-X700', null],
    ['a web view in an app', 'Mozilla/5.0 (Linux; Android 13; 2201117TG Build/TKQ1.221114.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.6668.100 Mobile Safari/537.36', 'Android WebView', '129.0.6668.100', 'Blink', 'Android', '13', 'mobile', 'Xiaomi', '2201117TG', null],
    ['the old Android browser', 'Mozilla/5.0 (Linux; U; Android 4.0.3; en-us; LG-L160L Build/IML74K) AppleWebkit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30', 'Android Browser', '4.0', 'WebKit', 'Android', '4.0.3', 'mobile', 'LG', 'LG-L160L', null],
    ['Firefox on Android', 'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0', 'Firefox', '132.0', 'Gecko', 'Android', '14', 'mobile', null, null, null],
    ['a model with brackets', 'Mozilla/5.0 (Linux; Android 12; moto g(60)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36', 'Chrome', '119.0.0.0', 'Blink', 'Android', '12', 'mobile', 'Motorola', 'moto g(60)', null],
    ['a VR headset', 'Mozilla/5.0 (Linux; Android 12; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/35.1 Chrome/130.0.0.0 VR Safari/537.36', 'Oculus Browser', '35.1', 'Blink', 'Android', '12', 'xr', 'Meta', 'Quest 3', null],
    ['a PlayStation 5', 'Mozilla/5.0 (PlayStation; PlayStation 5/9.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15', 'Safari', '15.4', 'WebKit', 'PlayStation', '5', 'console', 'Sony', 'PlayStation 5', null],
    ['a Nintendo Switch', 'Mozilla/5.0 (Nintendo Switch; WebApplet) AppleWebKit/609.4 (KHTML, like Gecko) NF/6.0.3.12.3 NintendoBrowser/5.1.0.23683', 'Nintendo Browser', '5.1.0.23683', 'WebKit', 'Nintendo', null, 'console', 'Nintendo', 'Switch', null],
    ['an LG TV', 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36 WebAppManager', 'Chrome', '94.0.4606.128', 'Blink', 'webOS', null, 'smarttv', 'LG', null, null],
    ['Opera Mini', 'Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; id) Presto/2.12.423 Version/12.16', 'Opera Mini', '36.2.2254', 'Presto', 'Android', null, null, null, null, null],
    ['KaiOS', 'Mozilla/5.0 (Mobile; Nokia 8110 4G; rv:48.0) Gecko/48.0 Firefox/48.0 KAIOS/2.5', 'Firefox', '48.0', 'Gecko', 'KaiOS', '2.5', 'mobile', 'Nokia', 'Nokia 8110 4G', null],
    ['an Electron app', 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.41.98 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36', 'Slack', '4.41.98', 'Blink', 'Windows', '10 or 11', null, null, null, 'amd64'],
]

describe('parseUserAgent', () => {
    for (const [what, ua, ...expected] of REAL) {
        it(`reads ${what}`, () => {
            const info = parseUserAgent(ua)
            expect(flat(info)).toEqual(expected)
            expect(info.bot).toBe(false)
        })
    }

    it('names crawlers and tools, and tells AI crawlers apart', () => {
        const bots = {
            'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)': ['Googlebot', '2.1', false],
            'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)': ['Googlebot', '2.1', false],
            'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)': ['GPTBot', '1.2', true],
            'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)': ['ClaudeBot', '1.0', true],
            'Mozilla/5.0 (compatible; AcmeCrawler/3.2; +https://acme.test)': ['AcmeCrawler', '3.2', false],
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36': ['Headless Chrome', '131.0.0.0', false],
            'Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.26100.2161': ['PowerShell', '5.1.26100.2161', false],
            'curl/8.7.1': ['curl', '8.7.1', false],
            'python-requests/2.32.3': ['Python Requests', '2.32.3', false],
            node: ['Node.js', null, false],
        }
        for (const [ua, [name, version, ai]] of Object.entries(bots)) {
            const info = parseUserAgent(ua)
            expect([info.browser.name, info.browser.version, info.bot, info.aiCrawler], ua).toEqual([name, version, true, ai])
        }
    })

    it('does not take a Cubot phone for a bot', () => {
        const info = parseUserAgent('Mozilla/5.0 (Linux; Android 9; CUBOT X19) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.88 Mobile Safari/537.36')
        expect(info).toMatchObject({ bot: false, browser: { name: 'Chrome' }, device: { vendor: 'Cubot', type: 'mobile' } })
    })

    it('says nothing about text that is no user agent', () => {
        for (const text of ['', 'hello world', '{"a":1}', null, undefined]) {
            expect(flat(parseUserAgent(text)).every(v => v === null), String(text)).toBe(true)
        }
    })

    it('stays fast on hostile input', () => {
        const started = performance.now()
        for (const part of ['(', 'Android;', 'Mozilla/5.0 (', 'a-', 'bot', '1.', '_', ' ', 'Version/1 ']) parseUserAgent(part.repeat(100_000))
        expect(performance.now() - started).toBeLessThan(2000)
    })
})

describe('applyClientHints', () => {
    const base = parseUserAgent(CHROME_WIN)
    const hints = (extra) => ({
        platform: 'Windows', platformVersion: '15.0.0', architecture: 'x86', bitness: '64', model: '',
        fullVersionList: [{ brand: 'Google Chrome', version: '131.0.6778.86' }, { brand: 'Chromium', version: '131.0.6778.86' }, { brand: 'Not_A Brand', version: '24.0.0.0' }],
        ...extra,
    })

    it('fills in what the frozen string hides', () => {
        expect(flat(applyClientHints(base, hints()))).toEqual(['Chrome', '131.0.6778.86', 'Blink', 'Windows', '11', null, null, null, 'amd64'])
        expect(base.os.version).toBe('10 or 11')
    })

    it('maps Windows platform versions', () => {
        const windows = (platformVersion) => applyClientHints(base, hints({ platformVersion })).os.version
        expect(['19.0.0', '13.0.0', '10.0.0', '1.0.0', '0.3.0', '0.1.0'].map(windows)).toEqual(['11', '11', '10', '10', '8.1', '7'])
    })

    it('reads other platforms, models and brands', () => {
        const mac = applyClientHints(parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), hints({ platform: 'macOS', platformVersion: '15.1.0', architecture: 'arm' }))
        expect([mac.os.version, mac.cpu.architecture]).toEqual(['15.1', 'arm64'])
        const phone = applyClientHints(parseUserAgent('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'), hints({ platform: 'Android', platformVersion: '15.0.0', model: 'Pixel 9', architecture: '', bitness: '' }))
        expect([phone.os.version, phone.device.vendor, phone.device.model]).toEqual(['15', 'Google', 'Pixel 9'])
        const brave = applyClientHints(base, hints({ fullVersionList: [{ brand: 'Brave', version: '131.0.0.0' }, { brand: 'Chromium', version: '131.0.0.0' }] }))
        expect(brave.browser.name).toBe('Brave')
    })

    it('ignores missing or odd hints', () => {
        for (const odd of [null, undefined, 'x', {}, { fullVersionList: 'x' }, { fullVersionList: [null] }]) expect(flat(applyClientHints(base, odd))).toEqual(flat(base))
    })
})
