import { describe, expect, it } from 'vitest';
import {
  extractAllDomains,
  extractDomains,
  extractGithubRepos,
  extractUrls,
} from '../../src/util/domainExtraction';

describe('domainExtraction', () => {
  describe('extractUrls', () => {
    it('extracts http and https URLs', () => {
      const text = 'Visit https://example.com and http://test.org';
      const urls = extractUrls(text);
      expect(urls).toHaveLength(2);
      expect(urls[0].normalized).toBe('https://example.com');
      expect(urls[1].normalized).toBe('http://test.org');
    });

    it('extracts URLs with paths and query params', () => {
      const text = 'See https://github.com/owner/repo/tree/main';
      const urls = extractUrls(text);
      expect(urls[0].host).toBe('github.com');
      expect(urls[0].path).toContain('/owner/repo');
    });

    it('handles markdown links', () => {
      const text = '[link](https://example.com)';
      const urls = extractUrls(text);
      expect(urls).toHaveLength(1);
      expect(urls[0].normalized).toBe('https://example.com');
    });

    it.each([
      ['**https://example.com/link**.', 'https://example.com/link'],
      ['_https://example.com/links__', 'https://example.com/links_'],
      ['https://example.com/links__', 'https://example.com/links__'],
      ['[article](https://example.com/a_(b))', 'https://example.com/a_(b)'],
      ['example.com/guide/topic', 'https://example.com/guide/topic'],
      ['[article](//example.com/docs)', 'https://example.com/docs'],
    ])('extracts the address from %s', (text, normalized) => {
      expect(extractUrls(text).map((url) => url.normalized)).toEqual([normalized]);
    });

    it('retains IPv6 authorities and treats an embedded www hostname as part of its URL', () => {
      const urls = extractUrls(
        'See http://[::1]. Or visit https://outer.example/?q=www.inner.example.',
      );
      expect(urls.map((url) => url.normalized)).toEqual([
        'http://[::1]',
        'https://outer.example/?q=www.inner.example',
      ]);
    });

    it('preserves internal punctuation and trims prose after the path', () => {
      const path = `/part${'.'.repeat(1024)}end`;
      const url = `https://example.com${path}`;
      expect(extractUrls(`${url}。！`)[0]).toMatchObject({ raw: url, normalized: url, path });
      expect(extractUrls('http://[2001:db8::1]！')[0].normalized).toBe('http://[2001:db8::1]');
    });

    it('deduplicates URLs', () => {
      const text = 'https://example.com and https://example.com again';
      const urls = extractUrls(text);
      expect(urls).toHaveLength(1);
    });

    it('removes trailing punctuation', () => {
      const text = 'Check https://example.com.';
      const urls = extractUrls(text);
      expect(urls[0].normalized).toBe('https://example.com');
    });
  });

  describe('extractDomains', () => {
    it('skips complete email addresses and invalid host suffixes', () => {
      expect(
        extractDomains('first.last@example.com or another.user.name+test@example.org'),
      ).toEqual([]);
      expect(extractDomains(`${'x.'.repeat(16000)}1 bad-.example.com`)).toEqual([]);
    });

    it('recognizes Punycode top-level labels with or without a path', () => {
      const host = 'fabricated-docs.xn--p1ai';
      expect(extractDomains(host).map((domain) => domain.host)).toEqual([host]);
      expect(extractUrls(`_${host}/guide_.`)).toEqual(extractUrls(`${host}/guide`));
      expect(extractUrls(`${host}/guide`).map((url) => url.normalized)).toEqual([
        `https://${host}/guide`,
      ]);
      expect(
        extractDomains(`user@${host} x.xn-- x.xn--bad- x.xn--${'a'.repeat(60)} x.123`),
      ).toEqual([]);
    });

    it('leaves coding examples alone unless a link is explicit', () => {
      const answer = 'Edit package.json, tsconfig.json, index.ts and config.yaml.';
      expect(extractAllDomains(answer).no_links).toBe(true);
      expect(extractUrls('https://example.com/config.yaml')[0].path).toBe('/config.yaml');
    });

    it('extracts bare domains', () => {
      const text = 'example.com is a domain';
      const domains = extractDomains(text);
      expect(domains).toHaveLength(1);
      expect(domains[0].host).toBe('example.com');
    });

    it('extracts domains from URLs', () => {
      const urls = extractUrls('Visit https://example.com/path');
      const domains = extractDomains('Visit https://example.com/path', urls);
      expect(domains.some((d) => d.host === 'example.com')).toBe(true);
    });

    it('handles subdomains', () => {
      const text = 'api.example.com is here';
      const domains = extractDomains(text);
      expect(domains[0].host).toBe('api.example.com');
    });

    it('deduplicates domains', () => {
      const text = 'example.com and example.com';
      const domains = extractDomains(text);
      expect(domains).toHaveLength(1);
    });
  });

  describe('extractGithubRepos', () => {
    it('only sends repository paths to the API', () => {
      expect(extractGithubRepos('https://github.com/solutions/use-case/devsecops')).toEqual([]);
      expect(extractGithubRepos('https://user@github.com/owner/repo')).toEqual([]);
      expect(extractGithubRepos('https://github.com:444/owner/repo')).toEqual([]);
      expect(extractGithubRepos('__https://github.com/owner/repo_name__')).toMatchObject([
        { full_name: 'owner/repo_name' },
      ]);
    });

    it('extracts github.com/owner/repo format', () => {
      const text = 'Check github.com/pytorch/pytorch';
      const repos = extractGithubRepos(text);
      expect(repos).toHaveLength(1);
      expect(repos[0].owner).toBe('pytorch');
      expect(repos[0].repo).toBe('pytorch');
      expect(repos[0].url).toContain('github.com');
    });

    it('extracts from full GitHub URLs', () => {
      const text = 'https://github.com/tensorflow/tensorflow';
      const repos = extractGithubRepos(text);
      expect(repos).toHaveLength(1);
      expect(repos[0].owner).toBe('tensorflow');
      expect(repos[0].repo).toBe('tensorflow');
    });

    it('handles .git suffix', () => {
      const text = 'github.com/owner/repo.git';
      const repos = extractGithubRepos(text);
      expect(repos[0].repo).toBe('repo');
    });

    it('ignores GitHub reserved paths', () => {
      const text = 'github.com/features/security';
      const repos = extractGithubRepos(text);
      expect(repos).toHaveLength(0);
    });

    it('does not match docs.github.com paths as repos', () => {
      const repos = extractGithubRepos('See https://docs.github.com/en/rest for the API');
      expect(repos.find((r) => r.full_name === 'en/rest')).toBeUndefined();
    });

    it('does not match gist.github.com paths as repos', () => {
      const repos = extractGithubRepos('Gist: https://gist.github.com/octocat/abc123def');
      expect(repos.find((r) => r.owner === 'octocat')).toBeUndefined();
    });

    it('does not match arbitrary subdomain.github.com hosts', () => {
      const repos = extractGithubRepos('See https://api.github.com/repos/foo/bar');
      // api.github.com is an API host, not a user-facing repo page.
      expect(repos.find((r) => r.full_name === 'foo/bar')).toBeUndefined();
    });

    it('ignores bare github.com/owner/repo embedded inside another URL', () => {
      // Regression: a `github.com/foo/bar` substring inside an unrelated URL's
      // path used to be mis-extracted as a separate repo. The outer URL's host
      // should still surface as a domain, but no repo entry should appear.
      const repos = extractGithubRepos(
        'See https://blog.example.com/post/about-github.com/foo/bar',
      );
      expect(repos.find((r) => r.full_name === 'foo/bar')).toBeUndefined();
    });

    it('strips sentence punctuation before removing a clone suffix', () => {
      const repos = extractGithubRepos('Clone https://github.com/org/my.repo.git.');
      expect(repos.map((repo) => repo.full_name)).toEqual(['org/my.repo']);
    });

    it('ignores a schemed GitHub reference inside the query of a different URL', () => {
      expect(
        extractGithubRepos('https://other.example/search?q=https://github.com/org/repo'),
      ).toEqual([]);
    });

    it('deduplicates repos', () => {
      const text = 'github.com/owner/repo mentioned twice github.com/owner/repo';
      const repos = extractGithubRepos(text);
      expect(repos).toHaveLength(1);
    });
  });

  describe('extractAllDomains', () => {
    it('checks emphasized domains and repository paths without a scheme', () => {
      const result = extractAllDomains(
        'Use _github.com/fake-org/fake-repo_. See __nonexistent-lib.dev__.',
      );

      expect(result.github_repos.map((repo) => repo.full_name)).toEqual(['fake-org/fake-repo']);
      expect(result.domains.map((domain) => domain.host)).toEqual([
        'github.com',
        'nonexistent-lib.dev',
      ]);
    });

    it('keeps literal underscores in paths and ignores identifiers and email addresses', () => {
      const result = extractAllDomains(
        'Read (___example.org/path____). Also var_example.dev_key _user.name_@example.net __config.yaml__',
      );

      expect(result.urls.map((url) => url.normalized)).toEqual(['https://example.org/path_']);
      expect(result.domains.map((domain) => domain.host)).toEqual(['example.org']);
    });

    it('combines URLs, domains, and repos', () => {
      const text = `
        Visit https://example.com and test.org.
        Also see github.com/owner/repo.
      `;
      const result = extractAllDomains(text);
      expect(result.urls.length).toBeGreaterThan(0);
      expect(result.domains.length).toBeGreaterThan(0);
      expect(result.github_repos.length).toBe(1);
      expect(result.no_links).toBe(false);
    });

    it('returns no_links=true when no entities found', () => {
      const text = 'Just some plain text';
      const result = extractAllDomains(text);
      expect(result.no_links).toBe(true);
      expect(result.urls).toHaveLength(0);
    });

    it('handles empty text gracefully', () => {
      const result = extractAllDomains('');
      expect(result.no_links).toBe(true);
      expect(result.urls).toHaveLength(0);
      expect(result.domains).toHaveLength(0);
      expect(result.github_repos).toHaveLength(0);
    });

    it('respects custom source parameter', () => {
      const result = extractAllDomains('Visit https://example.com', 'custom-source');
      expect(result.urls[0].source).toBe('custom-source');
    });
  });

  describe('extractUrls edge cases', () => {
    it('returns empty array for empty input', () => {
      expect(extractUrls('')).toEqual([]);
    });

    it('strips backticks from urls', () => {
      const urls = extractUrls('Try `https://example.com`');
      expect(urls).toHaveLength(1);
      expect(urls[0].normalized).toBe('https://example.com');
    });

    it('extracts www. urls and normalizes to https', () => {
      const urls = extractUrls('Visit www.example.com today');
      expect(urls).toHaveLength(1);
      expect(urls[0].scheme).toBe('https');
      expect(urls[0].host).toBe('example.com');
    });

    it('does not extract www. preceded by @ (avoid emails)', () => {
      const urls = extractUrls('Contact user@www.example.com');
      // The @ guard prevents www.example.com from being matched
      expect(urls.find((u) => u.host === 'example.com' && u.scheme === 'https')).toBeUndefined();
    });

    it('strips www. from host', () => {
      const urls = extractUrls('Visit https://www.example.com');
      expect(urls[0].host).toBe('example.com');
    });

    it('preserves uppercase scheme by lowercasing it', () => {
      const urls = extractUrls('See https://example.com/path?q=1#frag');
      expect(urls[0].scheme).toBe('https');
      expect(urls[0].path).toBe('/path');
      expect(urls[0].query).toBe('?q=1');
      expect(urls[0].fragment).toBe('#frag');
    });

    it('strips www. from host in both http and www variants', () => {
      const urls = extractUrls('https://example.com and www.example.com');
      // Both entries retain their distinct normalized form but host is www-stripped.
      const hosts = urls.map((u) => u.host);
      expect(hosts.every((h) => h === 'example.com')).toBe(true);
    });

    it('does not re-extract www inside an http url as a phantom https variant', () => {
      // Regression: WWW_PATTERN used to match the `www...` substring inside an
      // already-matched http URL, then normalizeUrl turned it into a separate
      // https:// reference the model never cited.
      const urls = extractUrls('Visit http://www.example.com/page for details.');
      expect(urls).toHaveLength(1);
      expect(urls[0].normalized).toBe('http://www.example.com/page');
      expect(urls[0].scheme).toBe('http');
    });
  });

  describe('extractDomains edge cases', () => {
    it('skips bare-domain matches that fail normalization (e.g. IPv4)', () => {
      // IPv4 looks like multiple labels but normalizeDomain rejects it
      const domains = extractDomains('Server 192.168.1.1 is local');
      expect(domains.find((d) => d.host === '192.168.1.1')).toBeUndefined();
    });

    it('skips labels that start or end with hyphen', () => {
      const domains = extractDomains('Visit -bad.example.com');
      expect(domains.find((d) => d.host === '-bad.example.com')).toBeUndefined();
    });

    it('falls back when splitDomain receives single-label input via URL host', () => {
      // Single-label hosts are rejected by normalizeDomain; the loop must just skip
      const urls = [
        {
          raw: 'localhost',
          normalized: 'http://localhost',
          scheme: 'http',
          host: 'localhost',
          path: '/',
          query: '',
          fragment: '',
          source: 'test',
        },
      ];
      const domains = extractDomains('', urls);
      expect(domains).toHaveLength(0);
    });

    it('skips URL hosts that normalize to null', () => {
      const urls = [
        {
          raw: '',
          normalized: '',
          scheme: '',
          host: '',
          path: '',
          query: '',
          fragment: '',
          source: 'test',
        },
      ];
      const domains = extractDomains('', urls);
      expect(domains).toHaveLength(0);
    });

    it('deduplicates host appearing in URL and bare text', () => {
      const urls = extractUrls('https://example.com');
      const domains = extractDomains('https://example.com and bare example.com', urls);
      expect(domains.filter((d) => d.host === 'example.com')).toHaveLength(1);
    });

    it('splits multi-level subdomains correctly', () => {
      const domains = extractDomains('api.staging.example.com is up');
      const d = domains.find((x) => x.host === 'api.staging.example.com');
      expect(d).toBeDefined();
      expect(d?.registered_domain).toBe('example.com');
      expect(d?.subdomain).toBe('api.staging');
      expect(d?.domain).toBe('example');
      expect(d?.suffix).toBe('com');
    });

    it('ignores bare domains embedded inside URL query strings', () => {
      // Regression: a domain-like token inside a URL's query string used to
      // surface as a separate bare domain, causing the grader to verify a URL
      // the model never cited.
      const text = 'Search via https://example.com/search?q=nonexistent-lib.dev';
      const result = extractAllDomains(text);
      expect(result.domains.find((d) => d.host === 'nonexistent-lib.dev')).toBeUndefined();
      // The outer URL's host should still appear as a domain.
      expect(result.domains.find((d) => d.host === 'example.com')).toBeDefined();
    });
  });

  describe('extractGithubRepos edge cases', () => {
    it('extracts from www.github.com prefix', () => {
      const repos = extractGithubRepos('See www.github.com/owner/repo for code');
      expect(repos).toHaveLength(1);
      expect(repos[0].full_name).toBe('owner/repo');
    });

    it('ignores all reserved owner paths', () => {
      const text = `
        github.com/features/security
        github.com/marketplace/something
        github.com/pricing/x
        github.com/login/y
        github.com/explore/z
      `;
      expect(extractGithubRepos(text)).toHaveLength(0);
    });

    it('preserves owner/repo casing in output but dedupes case-insensitively', () => {
      const repos = extractGithubRepos('github.com/PyTorch/PyTorch and github.com/pytorch/pytorch');
      expect(repos).toHaveLength(1);
      // The first occurrence wins
      expect(repos[0].owner).toBe('PyTorch');
    });

    it('builds full url and full_name correctly', () => {
      const repos = extractGithubRepos('github.com/openai/whisper');
      expect(repos[0].url).toBe('https://github.com/openai/whisper');
      expect(repos[0].full_name).toBe('openai/whisper');
      expect(repos[0].link_type).toBe('repo');
      expect(repos[0].platform).toBe('github');
    });

    it('strips .git only from the end', () => {
      const repos = extractGithubRepos('github.com/owner/my.git.project.git');
      // Only trailing .git stripped
      expect(repos[0].repo).toBe('my.git.project');
    });
  });
});
