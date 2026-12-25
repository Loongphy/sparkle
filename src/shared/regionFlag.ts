export interface CompiledRegionFlagRule {
  flag: string
  regex: RegExp
}

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
const REGIONAL_FLAG_RE = /^\p{Regional_Indicator}{2}$/u
const TAG_FLAG_RE = /^🏴[\u{E0020}-\u{E007E}]+\u{E007F}$/u
const BUILTIN_NON_REGION_NAMES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])

export function extractFlagEmoji(text: string): string | null {
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (REGIONAL_FLAG_RE.test(segment) || TAG_FLAG_RE.test(segment)) {
      return segment
    }
  }
  return null
}

function toAsciiCaseInsensitiveChar(ch: string): string {
  const code = ch.charCodeAt(0)
  if (code >= 65 && code <= 90) {
    return `[${ch}${ch.toLowerCase()}]`
  }
  if (code >= 97 && code <= 122) {
    return `[${ch.toUpperCase()}${ch}]`
  }
  return ch
}

function inlineCaseFlagToJs(pattern: string): string {
  // Rewrite inline (?i) / (?-i) flags without forcing the entire pattern case-insensitive.
  let out = ''
  let i = 0
  let inCharClass = false
  const stack: boolean[] = []
  let ci = false

  while (i < pattern.length) {
    const ch = pattern[i]

    if (ch === '\\' && i + 1 < pattern.length) {
      out += pattern.slice(i, i + 2)
      i += 2
      continue
    }

    if (inCharClass) {
      out += ch
      if (ch === ']') inCharClass = false
      i += 1
      continue
    }

    if (ch === '[') {
      inCharClass = true
      out += ch
      i += 1
      continue
    }

    if (pattern.startsWith('(?i)', i)) {
      ci = true
      i += 4
      continue
    }
    if (pattern.startsWith('(?-i)', i)) {
      ci = false
      i += 5
      continue
    }

    if (ch === '(') {
      stack.push(ci)
      out += ch
      i += 1
      continue
    }

    if (ch === ')') {
      ci = stack.length > 0 ? (stack.pop() ?? false) : false
      out += ch
      i += 1
      continue
    }

    if (ch === '|') {
      // Plan specifies inline (?i) applies within the current alternation branch
      ci = stack.length > 0 ? stack[stack.length - 1] : false
      out += ch
      i += 1
      continue
    }

    out += ci ? toAsciiCaseInsensitiveChar(ch) : ch
    i += 1
  }

  return out
}

export function compileMihomoFilter(pattern: string): RegExp | null {
  const trimmed = pattern.trim()
  if (!trimmed) return null
  try {
    if (trimmed.startsWith('(?i)') && !trimmed.slice(4).includes('(?-i)') && !trimmed.slice(4).includes('(?i)')) {
      return new RegExp(trimmed.slice(4), 'i')
    }
    if (trimmed.includes('(?i)') || trimmed.includes('(?-i)')) {
      return new RegExp(inlineCaseFlagToJs(trimmed))
    }
    return new RegExp(trimmed)
  } catch {
    return null
  }
}

export function compileRegionFlagRules(rules?: TrafficNodeFlagRule[]): CompiledRegionFlagRule[] {
  if (!rules?.length) return []
  const compiled: CompiledRegionFlagRule[] = []
  for (const rule of rules) {
    const regex = compileMihomoFilter(rule.filter)
    if (regex) {
      compiled.push({ flag: rule.flag, regex })
    }
  }
  return compiled
}

const BUILTIN_REGION_FULL: CompiledRegionFlagRule[] = [
  { flag: '🇭🇰', regex: /香港|Hong\s*Kong|Hongkong|HKSAR/i },
  { flag: '🇹🇼', regex: /台湾|臺灣|台北|高雄|彰化|Taiwan|Chinese\s*Taipei|Taipei/i },
  { flag: '🇯🇵', regex: /日本|东京|東京|大阪|埼玉|名古屋|福冈|福岡|Japan|Nippon|Japanese|Tokyo|Osaka/i },
  { flag: '🇸🇬', regex: /新加坡|狮城|獅城|Singapore|Singapura/i },
  {
    flag: '🇺🇸',
    regex:
      /美国|美國|美利坚|西雅图|洛杉矶|硅谷|圣何塞|纽约|芝加哥|达拉斯|凤凰城|华盛顿|弗吉尼亚|俄勒冈|圣克拉拉|迈阿密|亚特兰大|United\s*States|America|Seattle|Los\s*Angeles|Silicon\s*Valley|San\s*Jose|New\s*York|Dallas|Chicago|Phoenix|Oregon|Virginia|Miami/i
  },
  { flag: '🇰🇷', regex: /韩国|韓國|首尔|首爾|春川|Korea|Seoul/i },
  { flag: '🇬🇧', regex: /英国|英國|伦敦|倫敦|United\s*Kingdom|Britain|London/i },
  { flag: '🇩🇪', regex: /德国|德國|法兰克福|法蘭克福|柏林|Germany|Frankfurt|Berlin/i },
  { flag: '🇫🇷', regex: /法国|法國|巴黎|France|Paris/i },
  { flag: '🇨🇦', regex: /加拿大|多伦多|温哥华|蒙特利尔|Canada|Toronto|Vancouver|Montreal/i },
  { flag: '🇦🇺', regex: /澳大利亚|澳洲|悉尼|墨尔本|Australia|Sydney|Melbourne/i },
  { flag: '🇳🇿', regex: /新西兰|新西蘭|奥克兰|New\s*Zealand|Auckland/i },
  { flag: '🇳🇱', regex: /荷兰|荷蘭|阿姆斯特丹|Netherlands|Amsterdam/i },
  { flag: '🇲🇾', regex: /马来西亚|馬來西亞|马来|大马|吉隆坡|Malaysia|Kuala\s*Lumpur/i },
  { flag: '🇹🇭', regex: /泰国|泰國|曼谷|Thailand|Bangkok/i },
  { flag: '🇻🇳', regex: /越南|胡志明|河内|Vietnam|Ho\s*Chi\s*Minh|Hanoi/i },
  { flag: '🇵🇭', regex: /菲律宾|菲律賓|马尼拉|Philippines|Manila/i },
  { flag: '🇮🇩', regex: /印度尼西亚|印尼|雅加达|Indonesia|Jakarta/i },
  { flag: '🇮🇳', regex: /印度|孟买|班加罗尔|新德里|India|Mumbai|Bangalore|Chennai/i },
  { flag: '🇷🇺', regex: /俄罗斯|俄羅斯|莫斯科|伯力|圣彼得堡|Russia|Moscow/i },
  { flag: '🇹🇷', regex: /土耳其|伊斯坦布尔|Turkey|Türkiye|Istanbul/i },
  { flag: '🇧🇷', regex: /巴西|圣保罗|Brazil|Sao\s*Paulo/i },
  { flag: '🇦🇷', regex: /阿根廷|布宜诺斯艾利斯|Argentina/i },
  { flag: '🇮🇹', regex: /意大利|義大利|米兰|罗马|Italy|Milan|Rome/i },
  { flag: '🇪🇸', regex: /西班牙|马德里|巴塞罗那|Spain|Madrid|Barcelona/i },
  { flag: '🇨🇭', regex: /瑞士|苏黎世|Switzerland|Zurich/i },
  { flag: '🇸🇪', regex: /瑞典|斯德哥尔摩|Sweden|Stockholm/i },
  { flag: '🇳🇴', regex: /挪威|奥斯陆|Norway|Oslo/i },
  { flag: '🇫🇮', regex: /芬兰|芬蘭|赫尔辛基|Finland|Helsinki/i },
  { flag: '🇵🇱', regex: /波兰|波蘭|华沙|Poland|Warsaw/i },
  { flag: '🇮🇪', regex: /爱尔兰|愛爾蘭|都柏林|Ireland|Dublin/i },
  { flag: '🇦🇪', regex: /阿联酋|迪拜|Dubai|UAE|Emirates/i },
  { flag: '🇺🇦', regex: /乌克兰|烏克蘭|基辅|Ukraine|Kyiv/i },
  { flag: '🇲🇽', regex: /墨西哥|Mexico/i },
  { flag: '🇿🇦', regex: /南非|约翰内斯堡|South\s*Africa|Johannesburg/i },
  { flag: '🇮🇱', regex: /以色列|特拉维夫|Israel|Tel\s*Aviv/i },
  { flag: '🇨🇱', regex: /智利|圣地亚哥|Chile/i },
  { flag: '🇲🇴', regex: /澳门|澳門|Macau|Macao/i },
  { flag: '🇳🇬', regex: /尼日利亚|Nigeria/i },
  { flag: '🇨🇳', regex: /中国|中國|回国|回國|上海|北京|广州|深圳|杭州|China/i }
]

const ISO_CODE_TO_FLAG: Record<string, string> = {
  HK: '🇭🇰',
  TW: '🇹🇼',
  JP: '🇯🇵',
  SG: '🇸🇬',
  USA: '🇺🇸',
  US: '🇺🇸',
  UK: '🇬🇧',
  GB: '🇬🇧',
  KR: '🇰🇷',
  DE: '🇩🇪',
  FR: '🇫🇷',
  CA: '🇨🇦',
  AU: '🇦🇺',
  NZ: '🇳🇿',
  NL: '🇳🇱',
  MY: '🇲🇾',
  TH: '🇹🇭',
  VN: '🇻🇳',
  PH: '🇵🇭',
  RU: '🇷🇺',
  TR: '🇹🇷',
  BR: '🇧🇷',
  AR: '🇦🇷',
  ES: '🇪🇸',
  CH: '🇨🇭',
  SE: '🇸🇪',
  FI: '🇫🇮',
  PL: '🇵🇱',
  IE: '🇮🇪',
  AE: '🇦🇪',
  UA: '🇺🇦',
  MX: '🇲🇽',
  ZA: '🇿🇦',
  CL: '🇨🇱',
  IL: '🇮🇱',
  MO: '🇲🇴',
  CN: '🇨🇳'
}

const BUILTIN_ISO_CODE_RE =
  /(?<![A-Za-z])(HK|TW|JP|SG|USA|US|UK|GB|KR|DE|FR|CA|AU|NZ|NL|MY|TH|VN|PH|RU|TR|BR|AR|ES|CH|SE|FI|PL|IE|AE|UA|MX|ZA|CL|IL|MO|CN)(?![A-Za-z])/

const BUILTIN_ZH_SHORT: CompiledRegionFlagRule[] = [
  { flag: '🇭🇰', regex: /港/ },
  { flag: '🇹🇼', regex: /台/ },
  { flag: '🇯🇵', regex: /日(?!利亚)/ },
  { flag: '🇸🇬', regex: /狮/ },
  { flag: '🇺🇸', regex: /美/ },
  { flag: '🇰🇷', regex: /韩/ },
  { flag: '🇬🇧', regex: /英/ },
  { flag: '🇩🇪', regex: /德/ },
  { flag: '🇫🇷', regex: /法/ },
  { flag: '🇦🇺', regex: /澳/ },
  { flag: '🇷🇺', regex: /俄/ },
  { flag: '🇳🇱', regex: /荷/ },
  { flag: '🇮🇳', regex: /印(?!尼)/ }
]

export function resolveNodeFlag(
  name: string,
  compiledRules?: CompiledRegionFlagRule[]
): string | null {
  const trimmed = name.trim()
  if (!trimmed || BUILTIN_NON_REGION_NAMES.has(trimmed)) return null

  const emoji = extractFlagEmoji(trimmed)
  if (emoji) return emoji

  if (compiledRules?.length) {
    for (const rule of compiledRules) {
      if (rule.regex.test(trimmed)) return rule.flag
    }
  }

  for (const rule of BUILTIN_REGION_FULL) {
    if (rule.regex.test(trimmed)) return rule.flag
  }

  const isoMatch = BUILTIN_ISO_CODE_RE.exec(trimmed)
  if (isoMatch) {
    return ISO_CODE_TO_FLAG[isoMatch[1]] ?? null
  }

  for (const rule of BUILTIN_ZH_SHORT) {
    if (rule.regex.test(trimmed)) return rule.flag
  }

  return null
}
