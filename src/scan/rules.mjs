// High-precision static-analysis rules. Every rule is written to fire on a real
// problem, not a smell: a literal eval('x') or a placeholder password must NOT match.
// Precision beats recall here, because a scanner people distrust gets turned off.

const JS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'];
const WEB = [...JS, '.html', '.htm', '.vue', '.svelte'];

// Values that look like secrets but are not. Keeps the generic-secret rule honest.
const PLACEHOLDER = [
  'process.env', '${', '<', 'example', 'changeme', 'change-me', 'change_me', 'your_', 'your-',
  'yourpassword', 'placeholder', 'redacted', 'dummy', 'sample', 'password', 'passw0rd', 'secret',
  'token', 'apikey', 'api_key', '123456', '12345678', 'null', 'none', 'todo', 'fixme', 'xxxx',
  '****', 'n/a', 'test', 'foobar', 'hunter2', 'string', 'value', 'enter_',
];

const looksPlaceholder = (value) => {
  const v = String(value).toLowerCase();
  if (PLACEHOLDER.some((p) => v.includes(p))) return true;
  if (/^[a-z]+$/.test(v)) return true;          // a single lowercase word is almost never a real key
  if (/^(x+|\*+|\.+|-+|_+)$/.test(v)) return true;
  return false;
};

export const RULES = [
  {
    id: 'js/eval-with-non-literal',
    severity: 'high',
    cwe: 'CWE-95',
    title: 'eval() on a non-literal argument',
    description: 'eval() with anything other than a constant string can execute attacker-controlled code.',
    langs: JS,
    patterns: [/\beval\s*\(\s*(?:[A-Za-z_$][\w$.]*|[^)]*\$\{)/g],
  },
  {
    id: 'js/function-constructor',
    severity: 'medium',
    cwe: 'CWE-95',
    title: 'Dynamic code via the Function constructor',
    description: 'new Function(...) compiles a string into code at runtime, the same risk class as eval().',
    langs: JS,
    patterns: [/\bnew\s+Function\s*\(/g],
  },
  {
    id: 'js/command-injection',
    severity: 'critical',
    cwe: 'CWE-78',
    title: 'Shell command built from a variable',
    description: 'exec/execSync/spawn with an interpolated or concatenated command string allows OS command injection. Pass an argv array or validate input.',
    langs: JS,
    patterns: [
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*`[^`]*\$\{/g,
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*['"][^'"]*['"]\s*\+/g,
      /\b(?:exec|execSync|spawn|spawnSync)\s*\(\s*[A-Za-z_$][\w$.]*\s*\+/g,
    ],
  },
  {
    id: 'js/sql-injection',
    severity: 'high',
    cwe: 'CWE-89',
    title: 'SQL query built by string concatenation',
    description: 'A query() or execute() call whose SQL is interpolated or concatenated is open to SQL injection. Use parameterised queries.',
    langs: JS,
    patterns: [
      /\.(?:query|execute)\s*\(\s*`[^`]*\$\{/g,
      /\.(?:query|execute)\s*\(\s*['"][^'"]*['"]\s*\+/g,
      /\.(?:query|execute)\s*\(\s*[A-Za-z_$][\w$.]*\s*\+/g,
    ],
  },
  {
    id: 'js/weak-hash',
    severity: 'medium',
    cwe: 'CWE-327',
    title: 'Weak hash algorithm',
    description: 'MD5 and SHA-1 are broken for security use. Use SHA-256 or stronger, and a password hash (bcrypt/scrypt/argon2) for passwords.',
    langs: JS,
    patterns: [/createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)/gi],
  },
  {
    id: 'js/tls-verification-disabled',
    severity: 'high',
    cwe: 'CWE-295',
    title: 'TLS certificate verification disabled',
    description: 'rejectUnauthorized:false or NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate checking and enables man-in-the-middle attacks.',
    langs: [...JS, '.json', '.env', '.sh', '.yml', '.yaml'],
    patterns: [/rejectUnauthorized\s*:\s*false/g, /NODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b/g],
  },
  {
    id: 'web/dangerous-innerhtml',
    severity: 'medium',
    cwe: 'CWE-79',
    title: 'Assignment to innerHTML / dangerouslySetInnerHTML',
    description: 'Writing unsanitised HTML can introduce DOM XSS. Use textContent, or sanitise the HTML first.',
    langs: WEB,
    patterns: [/\.innerHTML\s*=\s*[^=]/g, /dangerouslySetInnerHTML/g],
  },
  {
    id: 'secret/aws-access-key',
    severity: 'critical',
    cwe: 'CWE-798',
    title: 'AWS access key ID',
    description: 'An AWS access key ID is committed. Rotate it immediately and move it to a secret store.',
    secret: true,
    patterns: [/\bAKIA[0-9A-Z]{16}\b/g],
  },
  {
    id: 'secret/private-key',
    severity: 'critical',
    cwe: 'CWE-798',
    title: 'Private key material',
    description: 'A PEM private key block is committed. Rotate the key and remove it from history.',
    secret: true,
    patterns: [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g],
  },
  {
    id: 'secret/github-token',
    severity: 'high',
    cwe: 'CWE-798',
    title: 'GitHub token',
    description: 'A GitHub personal access or app token is committed. Revoke it and use a secret.',
    secret: true,
    patterns: [/\bgh[pousr]_[A-Za-z0-9]{36,251}\b/g],
  },
  {
    id: 'secret/slack-token',
    severity: 'high',
    cwe: 'CWE-798',
    title: 'Slack token',
    description: 'A Slack token is committed. Revoke it and use a secret.',
    secret: true,
    patterns: [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
  },
  {
    id: 'secret/hardcoded-credential',
    severity: 'high',
    cwe: 'CWE-798',
    title: 'Hard-coded credential',
    description: 'A password, secret, API key or token is assigned a literal value. Load it from the environment or a secret store.',
    secret: true,
    captureGroup: 1,
    reject: (value) => looksPlaceholder(value),
    patterns: [/\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*['"]([^'"]{8,})['"]/gi],
  },
];

export const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
export const severityRank = (s) => SEVERITY_ORDER.indexOf(s);
