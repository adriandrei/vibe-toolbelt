// User-agent string parser for the User Agent page.
//
// parseUserAgent(ua) returns
//   { ua, browser: { name, version, major, type }, engine: { name, version },
//     os: { name, version }, device: { type, vendor, model },
//     cpu: { architecture }, bot, aiCrawler }
// with null for everything the string doesn't say. applyClientHints(info,
// hints) refines that with navigator.userAgentData's high-entropy values.
//
// The rules are ordered tables: the first match wins, so products that copy
// another one's tokens (Edge and Opera say "Chrome", Chrome says "Safari")
// come before the product they imitate.

const V = String.raw`[/ ]v?(\d[\w.]*)`

// ---------------------------------------------------------------- bots ---

// Crawlers that collect pages for AI models, and AI assistants that fetch
// pages for a user
const AI_CRAWLERS = [
    'GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'Claude-Web', 'anthropic-ai',
    'PerplexityBot', 'Perplexity-User', 'CCBot', 'Bytespider', 'Amazonbot', 'meta-externalagent', 'meta-externalfetcher',
    'FacebookBot', 'cohere-ai', 'cohere-training-data-crawler', 'Diffbot', 'DuckAssistBot', 'MistralAI-User', 'YouBot',
    'AI2Bot', 'Timpibot', 'ImagesiftBot', 'Google-CloudVertexBot', 'PanguBot', 'omgili', 'omgilibot',
]

// Other crawlers, link previewers and monitors, named as they name themselves
const CRAWLERS = [
    'Googlebot-Image', 'Googlebot-Video', 'Googlebot-News', 'Googlebot', 'Storebot-Google', 'GoogleOther', 'Google-InspectionTool',
    'AdsBot-Google', 'Mediapartners-Google', 'FeedFetcher-Google', 'APIs-Google', 'bingbot', 'BingPreview', 'adidxbot', 'msnbot',
    'DuckDuckBot', 'YandexBot', 'YandexImages', 'Baiduspider', 'Applebot', 'Yahoo! Slurp', 'PetalBot', 'SeznamBot', 'Sogou web spider',
    'Exabot', 'Qwantify', 'facebookexternalhit', 'facebookcatalog', 'Twitterbot', 'LinkedInBot', 'Slackbot-LinkExpanding', 'Slackbot',
    'Slack-ImgProxy', 'Discordbot', 'TelegramBot', 'WhatsApp', 'Pinterestbot', 'redditbot', 'SkypeUriPreview', 'AhrefsBot', 'SemrushBot',
    'MJ12bot', 'DotBot', 'rogerbot', 'Screaming Frog SEO Spider', 'archive.org_bot', 'ia_archiver', 'UptimeRobot', 'Pingdom.com_bot',
    'StatusCake', 'Chrome-Lighthouse', 'W3C_Validator', 'CensysInspect', 'Mastodon',
]

// Command-line tools and HTTP libraries: [name, pattern, type]
const CLIENTS = [
    ['curl', new RegExp(String.raw`^curl${V}`, 'i'), 'Command-line tool'],
    ['Wget', new RegExp(String.raw`^Wget2?${V}`, 'i'), 'Command-line tool'],
    ['HTTPie', new RegExp(String.raw`^HTTPie${V}`, 'i'), 'Command-line tool'],
    ['PowerShell', new RegExp(String.raw`\b(?:Windows)?PowerShell${V}`), 'Command-line tool'],
    ['k6', new RegExp(String.raw`^(?:Grafana )?k6${V}`, 'i'), 'Command-line tool'],
    ['Git', new RegExp(String.raw`^git${V}`), 'Command-line tool'],
    ['Postman', new RegExp(String.raw`\bPostmanRuntime${V}`), 'API client'],
    ['Insomnia', new RegExp(String.raw`^insomnia${V}`, 'i'), 'API client'],
    ['Bruno', new RegExp(String.raw`^bruno-runtime${V}`, 'i'), 'API client'],
    ['Python Requests', new RegExp(String.raw`^python-requests${V}`, 'i'), 'Library'],
    ['Python urllib', new RegExp(String.raw`^Python-urllib${V}`, 'i'), 'Library'],
    ['HTTPX', new RegExp(String.raw`^python-httpx${V}`, 'i'), 'Library'],
    ['aiohttp', new RegExp(String.raw`\baiohttp${V}`), 'Library'],
    ['Scrapy', new RegExp(String.raw`^Scrapy${V}`), 'Library'],
    ['Go http client', new RegExp(String.raw`^Go-http-client${V}`), 'Library'],
    ['OkHttp', new RegExp(String.raw`^okhttp${V}`, 'i'), 'Library'],
    ['axios', new RegExp(String.raw`^axios${V}`), 'Library'],
    ['node-fetch', new RegExp(String.raw`^node-fetch(?:${V})?`), 'Library'],
    ['undici', new RegExp(String.raw`^undici(?:${V})?`), 'Library'],
    ['Node.js', new RegExp(String.raw`^node(?:\.js)?(?:${V})?$`, 'i'), 'Library'],
    ['Deno', new RegExp(String.raw`^Deno${V}`), 'Library'],
    ['Bun', new RegExp(String.raw`^Bun${V}`), 'Library'],
    ['Apache HttpClient', new RegExp(String.raw`^Apache-HttpClient${V}`), 'Library'],
    ['Java', new RegExp(String.raw`^Java(?:-http-client)?${V}`), 'Library'],
    ['libwww-perl', new RegExp(String.raw`^libwww-perl${V}`), 'Library'],
    ['Guzzle', new RegExp(String.raw`^GuzzleHttp${V}`), 'Library'],
    ['Faraday', new RegExp(String.raw`^Faraday v?(\d[\w.]*)`), 'Library'],
    ['Ruby', /^Ruby$/, 'Library'],
    ['reqwest', new RegExp(String.raw`^reqwest${V}`), 'Library'],
    ['Dart', new RegExp(String.raw`^Dart${V}`), 'Library'],
]

// Names ending in "bot", "crawler" or "spider". Cubot is a phone maker.
const GENERIC_BOT = /\b((?!cubot\b)[\w.-]*(?:bot|crawler|spider))\b(?:\/v?(\d[\w.]*))?/i

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function findNamed(ua, names) {
    for (const name of names) {
        const match = new RegExp(String.raw`(?:^|[^\w-])${escape(name)}(?![\w-])(?:\/v?(\d[\w.]*))?`, 'i').exec(ua)
        if (match) return { name, version: match[1] ?? null }
    }
    return null
}

function detectAutomation(ua) {
    const ai = findNamed(ua, AI_CRAWLERS)
    if (ai) return { ...ai, type: 'Crawler', ai: true }
    const crawler = findNamed(ua, CRAWLERS)
    if (crawler) return { ...crawler, type: 'Crawler', ai: false }
    for (const [name, pattern, type] of CLIENTS) {
        const match = pattern.exec(ua)
        if (match) return { name, version: match[1] ?? null, type, ai: false }
    }
    const headless = new RegExp(String.raw`\b(HeadlessChrome|PhantomJS)${V}`).exec(ua)
    if (headless) return { name: headless[1] === 'PhantomJS' ? 'PhantomJS' : 'Headless Chrome', version: headless[2], type: 'Automated browser', ai: false }
    const generic = GENERIC_BOT.exec(ua)
    if (generic) return { name: generic[1], version: generic[2] ?? null, type: 'Crawler', ai: false }
    return null
}

// ------------------------------------------------------------ browsers ---

// [name, pattern with the version in group 1, type]
const IN_APP = 'In-app browser'
const BROWSERS = [
    // Apps that show pages in a web view
    ['Instagram', new RegExp(String.raw`\bInstagram${V}`), IN_APP],
    ['Facebook', /\bFBAV\/([\d.]+)/, IN_APP],
    ['Facebook', /\bFB(?:AN|_IAB)\b/, IN_APP],
    ['TikTok', /\b(?:musical_ly|TikTok|trill)[_/ ]([\d.]+)/i, IN_APP],
    ['TikTok', /\bBytedanceWebview\b/, IN_APP],
    ['Snapchat', new RegExp(String.raw`\bSnapchat${V}`), IN_APP],
    ['Pinterest', new RegExp(String.raw`\bPinterest(?: for \w+)?${V}`), IN_APP],
    ['LinkedIn', /\bLinkedInApp\b(?:\/([\d.]+))?/, IN_APP],
    ['WeChat', new RegExp(String.raw`\bMicroMessenger${V}`), IN_APP],
    ['LINE', new RegExp(String.raw`\bLine${V}`), IN_APP],
    ['KakaoTalk', new RegExp(String.raw`\bKAKAOTALK${V}`), IN_APP],
    ['X (Twitter)', /\bTwitter(?: for \w+|Android)?\b(?:\/([\d.]+))?/, IN_APP],
    ['Google app', new RegExp(String.raw`\bGSA${V}`), IN_APP],
    // Desktop apps built on Chromium
    ['Slack', new RegExp(String.raw`\bSlack(?:_SSB)?${V}`), 'Desktop app'],
    ['Discord', new RegExp(String.raw`\bdiscord${V}`, 'i'), 'Desktop app'],
    ['Microsoft Teams', new RegExp(String.raw`\bTeams${V}`), 'Desktop app'],
    ['Visual Studio Code', /\bCode\/(\d[\w.]*).*\bElectron\//, 'Desktop app'],
    ['Electron', new RegExp(String.raw`\bElectron${V}`), 'Desktop app'],
    // Chromium browsers with their own token
    ['Microsoft Edge', /\bEdg(?:e|A|iOS|W)?\/([\d.]+)/],
    ['Opera GX', new RegExp(String.raw`\bOPX${V}`)],
    ['Opera Mini', new RegExp(String.raw`\bOpera Mini${V}`)],
    ['Opera Touch', new RegExp(String.raw`\bOPT${V}`)],
    ['Opera', new RegExp(String.raw`\b(?:OPR|OPiOS)${V}`)],
    ['Opera', /^Opera\/.*\bVersion\/([\d.]+)/],
    ['Opera', new RegExp(String.raw`\bOpera${V}`)],
    ['Samsung Internet', new RegExp(String.raw`\bSamsungBrowser${V}`)],
    ['Vivaldi', new RegExp(String.raw`\bVivaldi${V}`)],
    ['Yandex Browser', new RegExp(String.raw`\bYaBrowser${V}`)],
    ['UC Browser', new RegExp(String.raw`\bUC ?Browser${V}`)],
    ['Brave', new RegExp(String.raw`\bBrave(?: Chrome)?${V}`)],
    ['DuckDuckGo', new RegExp(String.raw`\b(?:DuckDuckGo|Ddg)${V}`)],
    ['Whale', new RegExp(String.raw`\bWhale${V}`)],
    ['Mi Browser', new RegExp(String.raw`\bMiuiBrowser${V}`)],
    ['Huawei Browser', new RegExp(String.raw`\bHuaweiBrowser${V}`)],
    ['QQ Browser', new RegExp(String.raw`\bM?QQBrowser${V}`)],
    ['Vivo Browser', new RegExp(String.raw`\bVivoBrowser${V}`)],
    ['HeyTap Browser', new RegExp(String.raw`\bHeyTapBrowser${V}`)],
    ['Ecosia', /\bEcosia \w+@([\d.]+)/],
    ['Amazon Silk', new RegExp(String.raw`\bSilk${V}`)],
    ['Oculus Browser', new RegExp(String.raw`\bOculusBrowser${V}`)],
    ['Nintendo Browser', new RegExp(String.raw`\bNintendoBrowser${V}`)],
    // Gecko family
    ['Thunderbird', new RegExp(String.raw`\bThunderbird${V}`), 'Email client'],
    ['SeaMonkey', new RegExp(String.raw`\bSeaMonkey${V}`)],
    ['Pale Moon', new RegExp(String.raw`\bPaleMoon${V}`)],
    ['Waterfox', new RegExp(String.raw`\bWaterfox${V}`)],
    ['Firefox Focus', new RegExp(String.raw`\b(?:Focus|Klar)${V}`)],
    ['Firefox', new RegExp(String.raw`\b(?:Firefox|FxiOS)${V}`)],
    // Internet Explorer: 11 dropped the MSIE token
    ['Internet Explorer Mobile', new RegExp(String.raw`\bIEMobile${V}`)],
    ['Internet Explorer', /\bMSIE ([\d.]+)/],
    ['Internet Explorer', /\bTrident\/.*\brv:([\d.]+)/],
    // Text browsers and smaller engines
    ['Lynx', new RegExp(String.raw`^Lynx${V}`)],
    ['w3m', new RegExp(String.raw`^w3m${V}`)],
    ['Links', /^E?Links \(([\d.]+)/],
    ['Konqueror', new RegExp(String.raw`\bKonqueror${V}`)],
    ['GNOME Web', new RegExp(String.raw`\bEpiphany${V}`)],
    // Chrome itself, then Safari, which every WebKit and Chromium browser mentions
    ['Android WebView', /; wv\).*\bChrome\/([\d.]+)/, 'Web view'],
    ['Chromium', new RegExp(String.raw`\bChromium${V}`)],
    ['Chrome', new RegExp(String.raw`\b(?:Chrome|CriOS|CrMo)${V}`)],
    ['Android Browser', /\bAndroid\b.*\bVersion\/([\d.]+).*\bSafari\//],
    ['Safari', /\bVersion\/([\d.]+).*\bSafari\//],
    ['Safari', /\bMobile\/\w+ Safari\/([\d.]+)/],
    ['iOS web view', /\((?:iPhone|iPad|iPod)[^)]*\) AppleWebKit\/(?!.*\bSafari\/)/i, 'Web view'],
]

function detectBrowser(ua) {
    for (const [name, pattern, type] of BROWSERS) {
        const match = pattern.exec(ua)
        if (match) return { name, version: match[1] ?? null, type: type ?? null }
    }
    return { name: null, version: null, type: null }
}

// ------------------------------------------------------------- engines ---

function detectEngine(ua) {
    const find = (pattern) => pattern.exec(ua)?.[1] ?? null
    let version
    if ((version = find(/\bEdge\/([\d.]+)/))) return { name: 'EdgeHTML', version }
    if ((version = find(/\bTrident\/([\d.]+)/))) return { name: 'Trident', version }
    if (/\bMSIE \d/.test(ua)) return { name: 'Trident', version: null }
    if ((version = find(/\bPresto\/([\d.]+)/))) return { name: 'Presto', version }
    if ((version = find(/\bGoanna\/([\d.]+)/))) return { name: 'Goanna', version }
    const webkit = find(/\bAppleWebKit\/([\d.]+)/i)
    if (webkit) {
        // Chromium forked WebKit into Blink in version 28, and has said
        // AppleWebKit/537.36 ever since. Its real version is Chrome's.
        const chrome = find(/\b(?:HeadlessChrome|Chrome|Chromium)\/([\d.]+)/)
        if (chrome && parseInt(chrome, 10) >= 28) return { name: 'Blink', version: chrome }
        return { name: 'WebKit', version: webkit }
    }
    if ((version = find(/\bKHTML\/([\d.]+)/))) return { name: 'KHTML', version }
    if (/\bGecko\/[\d.]+/.test(ua)) return { name: 'Gecko', version: find(/\brv:([\d.]+)/) }
    return { name: null, version: null }
}

// --------------------------------------------------- operating systems ---

const WINDOWS_NT = {
    '10.0': '10 or 11', 6.4: '10', 6.3: '8.1', 6.2: '8', 6.1: '7', '6.0': 'Vista', 5.2: 'Server 2003 or XP x64', 5.1: 'XP', '5.0': '2000',
}

const LINUX_DISTROS = [
    'Ubuntu', 'Kubuntu', 'Debian', 'Fedora', 'Linux Mint', 'Arch Linux', 'Manjaro', 'openSUSE', 'SUSE', 'Red Hat', 'CentOS', 'Gentoo', 'Raspbian',
]

const dots = (version) => version?.replace(/_/g, '.') ?? null

function detectOS(ua) {
    let m
    // Consoles, TVs and phones that also say "Windows", "Linux" or "Android"
    if ((m = /\bPlayStation (?:(\d) (?:Pro )?|Portable|Vita )?(?:\/?([\d.]+))?/i.exec(ua))) return { name: 'PlayStation', version: m[1] ?? m[2] ?? null }
    if (/\bXbox\b/i.test(ua)) return { name: 'Xbox', version: null }
    if (/\bNintendo\b/i.test(ua)) return { name: 'Nintendo', version: null }
    if ((m = /\bWindows Phone(?: OS)? ([\d.]+)/.exec(ua))) return { name: 'Windows Phone', version: m[1] }
    if ((m = /\bKAIOS\/([\d.]+)/i.exec(ua))) return { name: 'KaiOS', version: m[1] }
    if ((m = /\b(?:OpenHarmony|HarmonyOS)(?:[ /]([\d.]+))?/.exec(ua))) return { name: 'HarmonyOS', version: m[1] ?? null }
    if ((m = /\bTizen[ /]([\d.]+)/.exec(ua))) return { name: 'Tizen', version: m[1] }
    if (/\bWeb0S\b/.test(ua)) return { name: 'webOS', version: null }
    if ((m = /\bRoku\/(?:DVP-)?([\d.]+)/.exec(ua))) return { name: 'Roku OS', version: m[1] }
    if ((m = /\bAppleTV[\w,]*\/([\d.]+)/.exec(ua))) return { name: 'tvOS', version: m[1] }
    if ((m = /\b(?:watchOS|Watch OS)[ /]([\d._]+)/i.exec(ua))) return { name: 'watchOS', version: dots(m[1]) }

    if (/\((?:iPhone|iPod|iPad)/.test(ua) || /\bCPU (?:iPhone )?OS \d/.test(ua)) {
        m = /\bOS (\d+(?:[_.]\d+)*)/.exec(ua)
        const version = dots(m?.[1])
        const tablet = /\(iPad/.test(ua) && (!version || parseInt(version, 10) >= 13)
        return { name: tablet ? 'iPadOS' : 'iOS', version }
    }
    if ((m = /\bAndroid(?:[ /-]([\d.]+))?/.exec(ua))) return { name: 'Android', version: m[1] ?? null }
    if ((m = /\bWindows NT ([\d.]+)/.exec(ua))) return { name: 'Windows', version: WINDOWS_NT[m[1]] ?? `NT ${m[1]}` }
    if ((m = /\bWindows (95|98|ME|CE)\b/.exec(ua))) return { name: 'Windows', version: m[1] }
    if ((m = /\bCrOS \S+ ([\d.]+)/.exec(ua))) return { name: 'ChromeOS', version: m[1] }
    if (/\bMacintosh\b|\bMac OS X\b|\bmacOS\b/.test(ua)) {
        m = /\b(?:Mac OS X|macOS) ?(\d+(?:[_.]\d+)*)?/.exec(ua)
        return { name: 'macOS', version: dots(m?.[1]) }
    }
    for (const name of LINUX_DISTROS) {
        m = new RegExp(String.raw`\b${name}\b(?:[/ -]([\d.]+))?`, 'i').exec(ua)
        if (m) return { name, version: m[1] ?? null }
    }
    if ((m = /\b(FreeBSD|OpenBSD|NetBSD|DragonFly)\b(?: ([\d.]+))?/.exec(ua))) return { name: m[1], version: m[2] ?? null }
    if (/\bSunOS\b/.test(ua)) return { name: 'Solaris', version: null }
    if (/\bLinux\b|\bX11\b/i.test(ua)) return { name: 'Linux', version: null }
    return { name: null, version: null }
}

// ------------------------------------------------------------- devices ---

// Maker from the model name Android puts in the string
const ANDROID_VENDORS = [
    ['Samsung', /^(?:SAMSUNG|SM-|GT-|SCH-|SGH-|SHV-|Galaxy)/i],
    ['Google', /^(?:Pixel|Nexus)/i],
    ['Xiaomi', /^(?:Xiaomi|Redmi|POCO|Mi |MI |MIX|M20\d\d|2\d{3,}[A-Z\d]+$)/],
    ['OnePlus', /^(?:ONEPLUS|OnePlus|HD19|IN20|KB20|LE21|NE22|PHB110|CPH24(?:47|49|51))/],
    ['OPPO', /^(?:OPPO|CPH\d)/],
    ['realme', /^(?:realme|RMX\d)/i],
    ['vivo', /^(?:vivo|V2\d{3}[A-Z]*$)/i],
    ['Motorola', /^(?:moto|XT\d{4})/i],
    ['HONOR', /^HONOR/i],
    ['Huawei', /^(?:HUAWEI|ANE-|ELE-|VOG-|LYA-|MAR-|CLT-|NOH-)/i],
    ['Sony', /^(?:Sony|Xperia|XQ-|SO-\d|BRAVIA)/i],
    ['LG', /^(?:LG-|LM-|LGE )/i],
    ['Nokia', /^(?:Nokia|TA-1\d{3})/i],
    ['ASUS', /^(?:ASUS|ZenFone)/i],
    ['Nothing', /^(?:Nothing|A06[35]$|A142P?$)/i],
    ['Fairphone', /^(?:Fairphone|FP\d$)/i],
    ['HTC', /^HTC/i],
    ['Lenovo', /^Lenovo/i],
    ['Infinix', /^Infinix/i],
    ['TECNO', /^TECNO/i],
    ['Amazon', /^(?:KF[A-Z]{3,}|AFT\w+|Kindle)/],
    ['Meta', /^(?:Quest|Oculus)/i],
    ['Cubot', /^CUBOT/i],
]

// "Linux; Android 14; Pixel 8 Build/UD1A" → "Pixel 8"
function androidModel(ua) {
    const comment = /\(([^()]*\bAndroid\b[^()]*(?:\([^()]*\)[^()]*)*)\)/.exec(ua)?.[1]
    if (!comment) return null
    const parts = comment.split(';').map(p => p.trim())
    const after = parts.slice(parts.findIndex(p => /^Android\b/.test(p)) + 1)
    for (const part of after) {
        const model = part.replace(/\s*Build\/.*$/, '').replace(/^SAMSUNG (?=\S)/, '').trim()
        // Skip locales (en-us), flags, and what isn't a model. Chrome sends
        // "K" for every device since it reduced its user-agent string.
        if (!model || model === 'K' || model === 'wv' || /^(?:Opera|HMSCore)\b/.test(model) || /^(?:[a-z]{2}(?:[-_][a-z]{2})?|U|Mobile|Tablet|TV|rv:.*|Linux|arm.*|aarch64)$/i.test(model)) continue
        return model
    }
    return null
}

function detectDevice(ua, os) {
    let m
    if (os.name === 'PlayStation') {
        m = /\bPlayStation (\d|Vita|Portable)/i.exec(ua)
        return { type: 'console', vendor: 'Sony', model: m ? `PlayStation ${m[1]}` : 'PlayStation' }
    }
    if (os.name === 'Xbox') {
        m = /\bXbox(?: (?:Series [XS]|One))?/i.exec(ua)
        return { type: 'console', vendor: 'Microsoft', model: m[0] }
    }
    if (os.name === 'Nintendo') {
        m = /\bNintendo ([\w ]+?)(?=[;)/]|$)/.exec(ua)
        return { type: 'console', vendor: 'Nintendo', model: m?.[1] ?? null }
    }
    if (os.name === 'tvOS') return { type: 'smarttv', vendor: 'Apple', model: 'Apple TV' }
    if (os.name === 'Roku OS') return { type: 'smarttv', vendor: 'Roku', model: null }
    if (os.name === 'webOS') return { type: 'smarttv', vendor: 'LG', model: null }
    if (os.name === 'watchOS') return { type: 'wearable', vendor: 'Apple', model: 'Apple Watch' }
    if (os.name === 'Tizen') return { type: /\bMobile\b/.test(ua) && !/\bTV\b/i.test(ua) ? 'mobile' : 'smarttv', vendor: 'Samsung', model: null }

    if ((m = /\((iPhone|iPad|iPod)/.exec(ua))) return { type: m[1] === 'iPad' ? 'tablet' : 'mobile', vendor: 'Apple', model: m[1] }
    if (/\bMacintosh\b/.test(ua)) return { type: null, vendor: 'Apple', model: 'Mac' }

    if (os.name === 'Android' || os.name === 'HarmonyOS') {
        const model = androidModel(ua)
        const vendor = model ? ANDROID_VENDORS.find(([, pattern]) => pattern.test(model))?.[0] ?? null : null
        let type = 'tablet'
        if (/\b(?:Smart-?TV|GoogleTV|Android TV|BRAVIA|CrKey|AFT\w+|TV)\b/i.test(ua)) type = 'smarttv'
        else if (/\b(?:Quest|OculusBrowser)\b/.test(ua) || /\bMobile VR\b/.test(ua)) type = 'xr'
        else if (/\bWatch\b|^SM-R\d/.test(model ?? '')) type = 'wearable'
        // Android browsers leave out "Mobile" on tablets
        else if (/\b(?:Mobile|Phone)\b/.test(ua)) type = 'mobile'
        else if (!/\bMozilla\/|\bTablet\b/.test(ua)) type = null // apps and libraries follow no such rule
        return { type, vendor, model }
    }
    if (os.name === 'KaiOS') {
        // "(Mobile; Nokia 8110 4G; rv:48.0)"
        const model = /\(Mobile; (?!rv:)([^;)]+)/.exec(ua)?.[1] ?? null
        return { type: 'mobile', vendor: /^Nokia\b/i.test(model ?? '') ? 'Nokia' : null, model }
    }
    if (os.name === 'Windows Phone') return { type: 'mobile', vendor: null, model: null }
    if (/\b(?:SMART-TV|SmartTV|HbbTV)\b/i.test(ua)) return { type: 'smarttv', vendor: null, model: null }
    if (/\bTablet\b(?! PC)/.test(ua)) return { type: 'tablet', vendor: null, model: null }
    if (/\bMobile\b/.test(ua) && !os.name) return { type: 'mobile', vendor: null, model: null }
    return { type: null, vendor: null, model: null }
}

// "Intel Mac OS X" says nothing: Macs with Apple silicon send it too
function detectCPU(ua) {
    if (/\b(?:aarch64|arm64|armv8\w*)\b/i.test(ua)) return 'arm64'
    if (/\barm(?:v[4-7]\w*)?\b/i.test(ua)) return 'arm'
    if (/\b(?:x86_64|x86-64|amd64|Win64|x64|WOW64)\b/i.test(ua)) return 'amd64'
    if (/\b(?:i[3-6]86|x86|ia32)\b/i.test(ua)) return 'ia32'
    if (/\bppc64\w*\b/i.test(ua)) return 'ppc64'
    if (/\b(?:ppc|PowerPC)\b/i.test(ua)) return 'ppc'
    if (/\briscv64\b/i.test(ua)) return 'riscv64'
    return null
}

// -------------------------------------------------------------- public ---

const majorOf = (version) => /^\d+/.exec(version ?? '')?.[0] ?? null

export function parseUserAgent(input) {
    // Servers cap headers at 8 to 16 KB; anything longer isn't a user agent
    const ua = String(input ?? '').trim().slice(0, 8192)
    const automation = detectAutomation(ua)
    const browser = automation ?? detectBrowser(ua)
    const os = detectOS(ua)
    return {
        ua,
        browser: { name: browser.name, version: browser.version, major: majorOf(browser.version), type: browser.type },
        engine: detectEngine(ua),
        os,
        device: detectDevice(ua, os),
        cpu: { architecture: detectCPU(ua) },
        bot: Boolean(automation),
        aiCrawler: Boolean(automation?.ai),
    }
}

// What getHighEntropyValues() is asked for
export const CLIENT_HINTS = ['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'formFactors']

const HINT_BRANDS = [
    ['Microsoft Edge', 'Microsoft Edge'], ['Opera GX', 'Opera GX'], ['Opera', 'Opera'], ['Brave', 'Brave'], ['Vivaldi', 'Vivaldi'], ['YaBrowser', 'Yandex Browser'],
    ['Samsung Internet', 'Samsung Internet'], ['DuckDuckGo', 'DuckDuckGo'], ['HeadlessChrome', 'Headless Chrome'], ['Android WebView', 'Android WebView'],
    ['Google Chrome', 'Chrome'], ['Chromium', 'Chromium'],
]

// Windows reports the version of its Universal API contract
// (learn.microsoft.com/microsoft-edge/web-platform/how-to-detect-win11)
function windowsFromHint(platformVersion) {
    const [major, minor] = platformVersion.split('.').map(Number)
    if (major >= 13) return '11'
    if (major >= 1) return '10'
    return { 3: '8.1', 2: '8', 1: '7' }[minor] ?? null
}

const trimVersion = (version) => version.replace(/(?:\.0)+$/, '') || version

/**
 * parseUserAgent()'s result with the values of userAgentData filled in:
 * `hints` is what getHighEntropyValues(CLIENT_HINTS) resolved to.
 */
export function applyClientHints(info, hints) {
    if (!hints || typeof hints !== 'object') return info
    const next = { ...info, browser: { ...info.browser }, engine: { ...info.engine }, os: { ...info.os }, device: { ...info.device }, cpu: { ...info.cpu } }

    const brands = Array.isArray(hints.fullVersionList) ? hints.fullVersionList : Array.isArray(hints.brands) ? hints.brands : []
    const versionOf = (brand) => brands.find(b => b?.brand === brand)?.version || null
    const known = HINT_BRANDS.find(([brand]) => versionOf(brand))
    // A plain "Chromium" is every Chromium browser; the string may know better
    if (known && (known[0] !== 'Chromium' || ['Chrome', 'Chromium', null].includes(info.browser.name))) {
        const version = versionOf(known[0])
        next.browser = { ...next.browser, name: known[1], version, major: majorOf(version) }
    }
    if (next.engine.name === 'Blink' && versionOf('Chromium')) next.engine.version = versionOf('Chromium')

    const platformVersion = typeof hints.platformVersion === 'string' ? hints.platformVersion : ''
    if (platformVersion) {
        if (hints.platform === 'Windows') next.os = { name: 'Windows', version: windowsFromHint(platformVersion) ?? next.os.version }
        else if (hints.platform === 'macOS') next.os = { name: 'macOS', version: trimVersion(platformVersion) }
        else if (hints.platform === 'Android') next.os = { name: 'Android', version: trimVersion(platformVersion) }
        else if (hints.platform === 'Chrome OS' || hints.platform === 'Chromium OS') next.os = { name: 'ChromeOS', version: platformVersion }
    }

    if (typeof hints.model === 'string' && hints.model) {
        next.device.model = hints.model
        next.device.vendor = ANDROID_VENDORS.find(([, pattern]) => pattern.test(hints.model))?.[0] ?? next.device.vendor
    }
    const form = Array.isArray(hints.formFactors) ? hints.formFactors : []
    if (form.includes('Tablet')) next.device.type = 'tablet'
    else if (form.includes('XR')) next.device.type = 'xr'
    else if (form.includes('Watch')) next.device.type = 'wearable'

    const cpu = { 'x86-64': 'amd64', 'x86-32': 'ia32', 'arm-64': 'arm64', 'arm-32': 'arm' }[`${hints.architecture}-${hints.bitness}`]
    if (cpu) next.cpu.architecture = cpu
    return next
}
