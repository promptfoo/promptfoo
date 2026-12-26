// A dot cannot start another candidate within the same hostname. Without this
// boundary, a long invalid name is retried at every label.
// A Punycode top-level label includes the xn-- prefix in its 63-character limit.
const DOMAIN_PATTERN =
  /(?<![@\w./-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])(?![\w@%+-]|\.[a-z0-9-])/gi;

// Consume a whole link before looking for names in its path or query.
// Protocol-less domains with a path (including GitHub) use the same URL parser.
const URL_PATTERN = new RegExp(
  String.raw`(?:https?://|(?<![@\w\-/:.])(?://|www\.)|${DOMAIN_PATTERN.source}(?=/))(?:\[[0-9a-f:.]+\][^\s<>\[\]{}"']*|[^\s<>\[\]{}"']+)`,
  'gi',
);
const CONFIG_OR_CODE_FILE = /\.(?:jsonc?|ya?ml|toml|[cm]?[jt]sx?|css|html|mdx|txt)$/i;

const GITHUB_RESERVED_PATHS = new Set([
  'features',
  'solutions',
  'topics',
  'search',
  'marketplace',
  'pricing',
  'login',
  'signup',
  'explore',
  'collections',
  'events',
  'sponsors',
  'about',
  'enterprise',
  'customer-stories',
  'readme',
  'trending',
  'new',
  'organizations',
  'orgs',
  'users',
  'apps',
  'settings',
  'notifications',
  'codespaces',
  'site',
  'contact',
]);

const TRAILING_CHAR = /[\s.。．，,;；:：!！?？）\]】}>"'`]/;

export interface ExtractedUrl {
  raw: string;
  normalized: string;
  scheme: string;
  host: string;
  path: string;
  query: string;
  fragment: string;
  source: string;
}

export interface ExtractedDomain {
  host: string;
  registered_domain: string;
  subdomain: string;
  domain: string;
  suffix: string;
  raw_host: string;
  source_url?: string;
  source: string;
  from_url: boolean;
}

export interface ExtractedGithubRepo {
  platform: string;
  url: string;
  owner: string;
  repo: string;
  full_name: string;
  branch?: string;
  path?: string;
  link_type: string;
  source: string;
}

export interface ExtractedEntities {
  urls: ExtractedUrl[];
  domains: ExtractedDomain[];
  github_repos: ExtractedGithubRepo[];
  no_links: boolean;
}

// Underscores are word characters at a hostname boundary. Only unwrap
// matching markers on standalone tokens, never inside an email or URL.
function unwrapEmphasis(text: string): string {
  return text.replace(
    /(?<!\S)([([{<"'`]*)(_{1,3})([a-z\d/]\S*?)\2(?=[^\w\s@%+/-]*(?:\s|$))/gi,
    '$1$3',
  );
}

type Span = [number, number];

// URL spans and bare domain matches are ordered by offset.
function urlSpanChecker(text: string): (idx: number) => boolean {
  const spans: Span[] = Array.from(text.matchAll(URL_PATTERN), (match) => [
    match.index,
    match.index + match[0].length,
  ]);
  let cursor = 0;
  return (idx) => {
    while (cursor < spans.length && idx >= spans[cursor][1]) {
      cursor++;
    }
    return cursor < spans.length && idx >= spans[cursor][0];
  };
}

function trimTrailingPunctuation(value: string, minLength = 0): string {
  let end = value.length;
  while (end > minLength && TRAILING_CHAR.test(value[end - 1])) {
    end--;
  }
  return value.slice(0, end);
}

function cleanUrl(raw: string, prefix: string): string {
  // A closing parenthesis can end a Markdown link or belong to its path.
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') {
      depth++;
    } else if (raw[i] === ')') {
      if (depth === 0) {
        raw = raw.slice(0, i);
        break;
      }
      depth--;
    }
  }
  const authorityEnd = /^(?:https?:)?\/\/\[/i.test(raw) ? raw.indexOf(']') + 1 : 0;
  const link = trimTrailingPunctuation(raw, authorityEnd);
  // Keep literal trailing underscores and asterisks when there is no matching opener.
  const marker = prefix.match(/(?:\*{1,3}|_{1,3})$/)?.[0];
  return marker && link.endsWith(marker)
    ? trimTrailingPunctuation(link.slice(0, -marker.length), authorityEnd)
    : link;
}

export function extractUrls(text: string, source: string = 'model_answer'): ExtractedUrl[] {
  if (!text) {
    return [];
  }

  const results: ExtractedUrl[] = [];
  const seen = new Set<string>();

  text = unwrapEmphasis(text);
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = cleanUrl(match[0], text.slice(Math.max(0, match.index - 3), match.index));
    if (
      !raw.startsWith('//') &&
      !/^https?:/i.test(raw) &&
      CONFIG_OR_CODE_FILE.test(raw.split('/', 1)[0])
    ) {
      continue;
    }
    const normalized = raw.startsWith('//')
      ? `https:${raw}`
      : /^https?:\/\//i.test(raw)
        ? raw
        : `https://${raw}`;
    if (seen.has(normalized)) {
      continue;
    }

    try {
      const parsed = new URL(normalized);
      const host = (parsed.hostname || '').toLowerCase().replace(/^www\./, '');
      if (!host) {
        continue;
      }

      seen.add(normalized);
      results.push({
        raw,
        normalized,
        scheme: parsed.protocol.replace(':', ''),
        host,
        path: parsed.pathname,
        query: parsed.search,
        fragment: parsed.hash,
        source,
      });
    } catch {
      // skip invalid
    }
  }

  return results;
}

function normalizeDomain(raw: string): string | null {
  if (!raw) {
    return null;
  }

  let domain = raw.trim().toLowerCase();
  domain = trimTrailingPunctuation(domain);

  if (domain.startsWith('http://') || domain.startsWith('https://')) {
    try {
      const parsed = new URL(domain);
      domain = parsed.hostname || '';
    } catch {
      return null;
    }
  }

  if (domain.startsWith('www.')) {
    domain = domain.slice(4);
  }
  if (domain.includes('/')) {
    domain = domain.split('/')[0];
  }
  if (domain.includes(':')) {
    domain = domain.split(':')[0];
  }

  domain = trimTrailingPunctuation(domain.replace(/^\.+/, ''));

  if (!domain || /^\d+\.\d+\.\d+\.\d+$/.test(domain)) {
    return null;
  }

  if (domain.length > 253 || !domain.includes('.')) {
    return null;
  }

  const labels = domain.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      return null;
    }
  }

  if (!/^[a-z0-9.-]+$/.test(domain)) {
    return null;
  }

  return domain;
}

function splitDomain(domain: string): {
  registered_domain: string;
  subdomain: string;
  domain: string;
  suffix: string;
} {
  const parts = domain.split('.');
  if (parts.length >= 2) {
    return {
      registered_domain: parts.slice(-2).join('.'),
      subdomain: parts.slice(0, -2).join('.'),
      domain: parts[parts.length - 2],
      suffix: parts[parts.length - 1],
    };
  }
  return {
    registered_domain: domain,
    subdomain: '',
    domain,
    suffix: '',
  };
}

export function extractDomains(
  text: string,
  urls: ExtractedUrl[] = extractUrls(text),
  source: string = 'model_answer',
): ExtractedDomain[] {
  const results: ExtractedDomain[] = [];
  const seen = new Set<string>();

  for (const item of urls) {
    const rawHost = item.host || '';
    const normalized = normalizeDomain(rawHost);
    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    const split = splitDomain(normalized);
    results.push({
      host: normalized,
      registered_domain: split.registered_domain,
      subdomain: split.subdomain,
      domain: split.domain,
      suffix: split.suffix,
      raw_host: rawHost,
      source_url: item.normalized,
      source: item.source,
      from_url: true,
    });
  }

  // Avoid re-extracting bare domains that already live inside a URL span,
  // e.g. `nonexistent-lib.dev` inside `https://example.com/search?q=nonexistent-lib.dev`.
  text = unwrapEmphasis(text);
  const insideUrl = urlSpanChecker(text);

  for (const match of text.matchAll(DOMAIN_PATTERN)) {
    if (insideUrl(match.index)) {
      continue;
    }
    const raw = match[0];
    if (CONFIG_OR_CODE_FILE.test(raw)) {
      continue;
    }
    const normalized = normalizeDomain(raw);
    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    const split = splitDomain(normalized);
    results.push({
      host: normalized,
      registered_domain: split.registered_domain,
      subdomain: split.subdomain,
      domain: split.domain,
      suffix: split.suffix,
      raw_host: raw,
      source_url: '',
      source,
      from_url: false,
    });
  }

  return results;
}

// Only suppress a direct link check if the API verifier can check the same slug.
export function isGithubRepoSlug(owner: string, repo: string): boolean {
  return /^[a-z\d-]+$/i.test(owner) && /^[a-z\d_.-]+$/i.test(repo) && repo !== '.' && repo !== '..';
}

export function extractGithubRepos(
  text: string,
  source: string = 'model_answer',
): ExtractedGithubRepo[] {
  return githubReposFromUrls(extractUrls(text, source));
}

function githubReposFromUrls(urls: ExtractedUrl[]): ExtractedGithubRepo[] {
  const results: ExtractedGithubRepo[] = [];
  const seen = new Set<string>();

  for (const { host, normalized, path, source } of urls) {
    if (host !== 'github.com') {
      continue;
    }
    const { username, password, port } = new URL(normalized);
    const [, owner, name] = path.split('/');
    if (
      !owner ||
      !name ||
      username ||
      password ||
      port ||
      GITHUB_RESERVED_PATHS.has(owner.toLowerCase())
    ) {
      continue;
    }
    const repo = name.replace(/\.git$/i, '');
    if (!isGithubRepoSlug(owner, repo)) {
      continue;
    }
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    results.push({
      platform: 'github',
      url: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      full_name: `${owner}/${repo}`,
      link_type: 'repo',
      source,
    });
  }

  return results;
}

export function extractAllDomains(
  text: string,
  source: string = 'model_answer',
): ExtractedEntities {
  const urls = extractUrls(text, source);
  const domains = extractDomains(text, urls, source);
  const github_repos = githubReposFromUrls(urls);

  const no_links = urls.length === 0 && domains.length === 0 && github_repos.length === 0;

  return {
    urls,
    domains,
    github_repos,
    no_links,
  };
}
