// Browser port of bulwark's static scanner (mirrors src/scan/rules.mjs and
// the scanText loop in src/scan/scanner.mjs). Pure ES module, no Node APIs, so it
// runs in the browser for the demo and in Node for the demo's self-check.

const JS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'];
const WEB = [...JS, '.html', '.htm', '.vue', '.svelte'];

const PLACEHOLDER = [
  'process.env', '${', '<', 'example', 'changeme', 'change-me', 'change_me', 'your_', 'your-',
  'yourpassword', 'placeholder', 'redacted', 'dummy', 'sample', 'password', 'passw0rd', 'secret',
  'token', 'apikey', 'api_key', '123456', '12345678', 'null', 'none', 'todo', 'fixme', 'xxxx',
  '****', 'n/a', 'test', 'foobar', 'hunter2', 'string', 'value', 'enter_',
];
const looksPlaceholder = (value) => {
  const v = String(value).toLowerCase();
  if (PLACEHOLDER.some((p) => v.includes(p))) return true;
  if (/^[a-z]+$/.test(v)) return true;
  if (/^(x+|\*+|\.+|-+|_+)$/.test(v)) return true;
  return false;
};

export const RULES = [
  { id: 'js/eval-with-non-literal', severity: 'high', cwe: 'CWE-95', title: 'eval() on a non-literal argument',
    description: 'eval() with anything other than a constant string can execute attacker-controlled code.',
    langs: JS, patterns: [/\beval\s*\(\s*(?:[A-Za-z_$][\w$.]*|[^)]*\$\{)/g] },
  { id: 'js/function-constructor', severity: 'medium', cwe: 'CWE-95', title: 'Dynamic code via the Function constructor',
    description: 'new Function(...) compiles a string into code at runtime, the same risk class as eval().',
    langs: JS, patterns: [/\bnew\s+Function\s*\(/g] },
  { id: 'js/command-injection', severity: 'critical', cwe: 'CWE-78', title: 'Shell command built from a variable',
    description: 'exec/execSync/spawn with an interpolated or concatenated command string allows OS command injection. Pass an argv array or validate input.',
    langs: JS, patterns: [
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*`[^`]*\$\{/g,
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*['"][^'"]*['"]\s*\+/g,
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*[A-Za-z_$][\w$.]*\s*\+/g] },
  { id: 'js/sql-injection', severity: 'high', cwe: 'CWE-89', title: 'SQL query built by string concatenation',
    description: 'A query() or execute() call whose SQL is interpolated or concatenated is open to SQL injection. Use parameterised queries.',
    langs: JS, patterns: [
      /\.(?:query|execute)\s*\(\s*`[^`]*\$\{/g,
      /\.(?:query|execute)\s*\(\s*['"][^'"]*['"]\s*\+/g,
      /\.(?:query|execute)\s*\(\s*[A-Za-z_$][\w$.]*\s*\+/g] },
  { id: 'js/weak-hash', severity: 'medium', cwe: 'CWE-327', title: 'Weak hash algorithm',
    description: 'MD5 and SHA-1 are broken for security use. Use SHA-256 or stronger, and a password hash (bcrypt/scrypt/argon2) for passwords.',
    langs: JS, patterns: [/createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)/gi] },
  { id: 'js/tls-verification-disabled', severity: 'high', cwe: 'CWE-295', title: 'TLS certificate verification disabled',
    description: 'rejectUnauthorized:false or NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate checking and enables man-in-the-middle attacks.',
    langs: [...JS, '.json', '.env', '.sh', '.yml', '.yaml'], patterns: [/rejectUnauthorized\s*:\s*false/g, /NODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b/g] },
  { id: 'web/dangerous-innerhtml', severity: 'medium', cwe: 'CWE-79', title: 'Assignment to innerHTML / dangerouslySetInnerHTML',
    description: 'Writing unsanitised HTML can introduce DOM XSS. Use textContent, or sanitise the HTML first.',
    langs: WEB, patterns: [/\.innerHTML\s*=\s*[^=]/g, /dangerouslySetInnerHTML/g] },
  { id: 'secret/aws-access-key', severity: 'critical', cwe: 'CWE-798', title: 'AWS access key ID',
    description: 'An AWS access key ID is committed. Rotate it immediately and move it to a secret store.',
    secret: true, patterns: [/\bAKIA[0-9A-Z]{16}\b/g] },
  { id: 'secret/private-key', severity: 'critical', cwe: 'CWE-798', title: 'Private key material',
    description: 'A PEM private key block is committed. Rotate the key and remove it from history.',
    secret: true, patterns: [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g] },
  { id: 'secret/github-token', severity: 'high', cwe: 'CWE-798', title: 'GitHub token',
    description: 'A GitHub personal access or app token is committed. Revoke it and use a secret.',
    secret: true, patterns: [/\bgh[pousr]_[A-Za-z0-9]{36,251}\b/g] },
  { id: 'secret/slack-token', severity: 'high', cwe: 'CWE-798', title: 'Slack token',
    description: 'A Slack token is committed. Revoke it and use a secret.',
    secret: true, patterns: [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g] },
  { id: 'secret/hardcoded-credential', severity: 'high', cwe: 'CWE-798', title: 'Hard-coded credential',
    description: 'A password, secret, API key or token is assigned a literal value. Load it from the environment or a secret store.',
    secret: true, captureGroup: 1, reject: looksPlaceholder,
    patterns: [/\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*['"]([^'"]{8,})['"]/gi] },
];

export const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
const rank = (s) => SEVERITY_ORDER.indexOf(s);
const extname = (p) => { const i = p.lastIndexOf('.'); return i < 0 ? '' : p.slice(i); };
const SUPPRESS = /\b(bulwark-ignore|nosec)\b/;

function mask(token) {
  const t = String(token);
  return t.length <= 8 ? '***' : `${t.slice(0, 3)}***${t.slice(-2)}`;
}

// Masks every secret value found anywhere in `text`, by any secret rule, so a
// snippet can never leak a token that a different rule happened to match first.
function maskSecrets(text) {
  const values = new Set();
  for (const rule of RULES) {
    if (!rule.secret) continue;
    for (const pattern of rule.patterns) {
      const re = new RegExp(pattern.source, pattern.flags); // clone: never touch the shared regex's lastIndex
      let m;
      while ((m = re.exec(text)) !== null) {
        const value = rule.captureGroup ? m[rule.captureGroup] : m[0];
        if (m.index === re.lastIndex) re.lastIndex++;
        if (rule.reject && rule.reject(value)) continue;
        if (value) values.add(value);
      }
    }
  }
  let out = text;
  for (const v of values) out = out.replaceAll(v, mask(v));
  return out;
}

// Mirrors scanText in src/scan/scanner.mjs. opts.ruleIds, if given, restricts
// to that subset of rules (used by website scanning).
export function scanText(file, text, opts = {}) {
  const only = opts.ruleIds ? new Set(opts.ruleIds) : null;
  const ext = extname(file);
  const lines = text.split('\n');
  const findings = [];
  const seen = new Set();
  for (const rule of RULES) {
    if (only && !only.has(rule.id)) continue;
    if (rule.langs && !rule.langs.includes(ext)) continue;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (SUPPRESS.test(line)) continue;
      for (const pattern of rule.patterns) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(line)) !== null) {
          const value = rule.captureGroup ? m[rule.captureGroup] : m[0];
          if (m.index === pattern.lastIndex) pattern.lastIndex++;
          if (rule.reject && rule.reject(value)) continue;
          const snippet = maskSecrets(line).trim().slice(0, 200);
          const key = `${rule.id}:${i + 1}:${m.index}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({ ruleId: rule.id, severity: rule.severity, cwe: rule.cwe, title: rule.title, description: rule.description, line: i + 1, column: m.index + 1, snippet });
        }
      }
    }
  }
  findings.sort((a, b) => rank(a.severity) - rank(b.severity) || a.line - b.line);
  return findings;
}

export function countBySeverity(findings) {
  return findings.reduce((acc, f) => ({ ...acc, [f.severity]: (acc[f.severity] ?? 0) + 1 }), {});
}
