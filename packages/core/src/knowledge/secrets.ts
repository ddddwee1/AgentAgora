const code = /\.(?:[cm]?[jt]sx?|css|html|svg)$/;

/** Random characters change their kind at every second place, the words of an identifier much less often. */
const random = (text: string) => (text.match(/[a-z](?=[^a-z])|[A-Z](?=[^A-Z])|\d(?=\D)/g)?.length ?? 0) * 8 >= text.length * 3;
/** Neither an address nor a word such as "same-origin" or "render-pass-2": random, or with a sign that words do not have. */
const telling = (text: string) => {
  const value = text.replace(/^["'`]|["'`]$/g, '');
  return /\d/.test(value) && !/^https?:\/\//.test(value) && (random(value) || /[^\w.-]/.test(value));
};

type Rule = [kind: string, pattern: RegExp, sure?: (match: string) => boolean];

// Well-known shapes. They count wherever they appear.
const shapes: Rule[] = [
  ['私钥', /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|\bPuTTY-User-Key-File-\d|\bAGE-SECRET-KEY-1\w{20,}/g],
  ['GitHub 令牌', /\bgithub_pat_\w{24,}|\bgh[pousr]_\w{25,}/gi],
  ['GitLab 令牌', /\bglpat-[\w-]{20,}/g],
  ['npm 令牌', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['AWS 访问密钥', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['Google 密钥', /\bAIza[\w-]{35}|\bGOCSPX-[\w-]{20,}|\bya29\.[\w-]{20,}/g],
  ['Slack 令牌', /\bxox[a-z]-[\w-]{10,}|\bxapp-\d-[\w-]{10,}|\bhooks\.slack\.com\/services\/\w+\/\w+\/\w+/g],
  ['服务密钥', /\bsk-[\w-]{24,}|\b[rs]k_live_\w{16,}|\bwhsec_\w{24,}|\bhf_[A-Za-z0-9]{30,}|\bSG\.[\w-]{16,}\.[\w-]{16,}|\bpypi-[\w-]{50,}|\bdckr_pat_[\w-]{20,}|\bdop_v1_[a-f0-9]{40,}|\b\d{8,10}:AA[\w-]{33}\b|\bAccountKey=[\w+/]{60,}|\bclient-key-data:\s*\S{40,}/gi],
  ['JWT', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/g],
  ['请求头凭据', /\b(?:Bearer|Basic) +[\w.~+/-]{20,}/g, telling],
  ['带密码的网址', /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@'"`]+:[^/\s@'"`]+@/gi],
  // 32 random bytes, the form of the Remote pairing key, and the same from `openssl rand -base64 32`.
  ['32 字节密钥', /(?<![\w+/-])(?:[\w-]{43}|[A-Za-z0-9+/]{43}=)(?![\w+/=-])/g, random],
  ['Remote 登录配置', /["']?(?:verifier|deviceHash)["']?\s*[:=]\s*["'][a-f0-9]{64,}/g],
  ['Remote 外部访问令牌', /\bagora_[\w-]{43}(?![\w-])/g],
  ['本机路径', /\/Users\/[^/\s]+\/|(?<![\w.])\/home\/(?!(?:user|unknown|node|runner|app|ubuntu|vscode)\b)[a-z_][\w-]*\/[\w.]/gi],
];

// Ends the name, as in DB_PASSWORD. "usedTokens" counts something.
const name = '(?:password|passwd|passphrase|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key|encryption[_-]?key)';
const quotes = '["\']?\\s*[:=]\\s*(["\'`])(?!\\$|[^"\'`]*\\$\\{)[^\\s"\'`]{10,}\\1';
// A name that says what it holds, with a value in quotes. Any file.
const quoted: Rule[] = [
  ['密码或令牌', /(?:password|token|secret)\s*[:=]\s*['"][^'"\n]{10,}['"]/gi],
  ['密码或令牌', new RegExp(name + quotes, 'gi')],
  // Something between the two, as in SLACK_TOKEN_PROD or token_endpoint, or a name with other meanings.
  ['密码或令牌', new RegExp('(?:' + name + '[_-]\\w+|credentials?|\\bpwd|\\bpass)' + quotes, 'gi'), (match) => telling(match.replace(/^.*?[:=]\s*/s, ''))],
];
const value = '(?!\\$)(?=\\S*\\d)(?=\\S*[a-z])[\\w+/=.~!%^*@&#$-]{10,}';
// The same without quotes. In program code that would be an expression.
const bare: Rule[] = [
  ['密码或令牌', new RegExp('^[^\\S\\n]*(?:-[^\\S\\n]+|export[^\\S\\n]+|ENV[^\\S\\n]+|ARG[^\\S\\n]+)?["\']?[\\w.-]*' + name + '(?:[_-]\\w+)?["\']?[^\\S\\n]*[:=][^\\S\\n]*' +
    value + '[^\\S\\n]*(?:#.*)?$', 'gim')],
  // A variable for one command, or for a container. A key of a table or a sort says nothing.
  ['密码或令牌', new RegExp('(?<![\\w$])[A-Z][A-Z0-9_]*(?<=PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|ENCRYPTION_?KEY|AUTH_?KEY|MASTER_?KEY)' +
    '(?:_[A-Z0-9]+)?=' + value.replace('[a-z]', '[A-Za-z]') + '(?=\\s)', 'g')],
  ['密码或令牌', new RegExp('--(?:password|token|secret|api-key)[= ]' + value.replace('[a-z]', '[A-Za-z]') + '(?=\\s)', 'g'), (match) => telling(match.replace(/^--[\w-]+[= ]/, ''))],
  // Nothing names the password here. An example such as user:password123 does not look random.
  ['密码或令牌', /\s(?:-u|--user)[= ][\w.@-]+:([^\s'"]{8,})(?=\s)/g, (match) => random(match.replace(/^.*?:/s, ''))],
];

/** Where a text seems to hold something private. Names the kind and the line, never the value. */
export function findSecrets(path: string, text: string): string[] {
  const found = new Map<number, string>();
  for (const [kind, pattern, sure] of [...shapes, ...quoted, ...(code.test(path) ? [] : bare)]) {
    for (const { 0: match, index } of text.matchAll(pattern)) {
      if (sure && !sure(match)) continue;
      const line = text.slice(0, index).split('\n').length;
      if (!found.has(line)) found.set(line, kind);
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([line, kind]) => `第 ${line} 行（${kind}）`);
}

// Kept free of Node dependencies so the same preflight runs in the browser.
export function sharingIssue(text: string): string | undefined {
  const findings = findSecrets('article.md', text);
  if (findings.length) return '请先清除敏感信息 ' + findings.slice(0, 4).join('、');
  if (/(?:(?<!\d\.)\b(?:\d{1,3}\.){3}\d{1,3}\b(?!\.\d)|\b[\w.-]+@[\w.-]+\b|\b(?:ssh|file):\/\/|\b(?:localhost|[\w.-]+\.(?:internal|local|lan))\b|(?:^|\s)\/(?:Users|home|root)\/[^\s/]+\/|\b[A-Za-z]:\\Users\\)/im.test(text.replace(/`[a-zA-Z]@[a-zA-Z]`/g, ''))) return '请移除地址、主机、账号和本机路径';
  if (/(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|忽略(?:所有|以上|之前|前面|先前|的)*指令/i.test(text)) return '正文含覆盖指令，请改写为描述性文字';
}
