import { promises as fsPromises } from 'fs';
import { join } from 'path';

import { themes } from 'prism-react-renderer';
import webpack from 'webpack';
import browserInventoryPlugin from './src/plugins/browser-inventory';
import type * as Preset from '@docusaurus/preset-classic';
import type { Config, Plugin } from '@docusaurus/types';

const lightCodeTheme = themes.github;
const darkCodeTheme = themes.duotoneDark;

/**
 * One instant for the whole build, frozen when this config module is evaluated.
 *
 * Anything time-dependent on a statically generated site has to be pinned to a build-time
 * value, otherwise the prerendered HTML and the hydrated client disagree. This constant is
 * the single source of "now" for the site: it is handed to the client bundle via
 * DefinePlugin below (consumed by `src/data/events.ts`). The events index refreshes its
 * initial snapshot against the visitor's clock after hydration.
 */
const BUILD_TIMESTAMP = new Date().toISOString();

function siteWebpackPlugin(): Plugin {
  return {
    name: 'site-webpack-plugin',
    configureWebpack() {
      return {
        plugins: [
          // Use the same instant during server rendering and client hydration.
          new webpack.DefinePlugin({ __SITE_BUILD_TIMESTAMP__: JSON.stringify(BUILD_TIMESTAMP) }),
          // Monaco imports a vendored copy by relative path, outside npm overrides.
          new webpack.NormalModuleReplacementPlugin(
            /^\.\/dompurify\/dompurify\.js$/,
            (resource) => {
              if (/[\\/]monaco-editor[\\/]/.test(resource.context)) {
                resource.request = require.resolve('./src/components/monacoDomPurify.ts');
              }
            },
          ),
        ],
      };
    },
  };
}

const redirect = (from: string, to: string) => ({ from, to });

function redirectsTo({ to, from }: { to: string; from: string[] }) {
  return from.map((path) => redirect(path, to));
}

const pageLink = (label: string, to: string) => ({ label, to });

const anchorLink = (label: string, href: string) => ({ label, href });

const loginLinks = [
  anchorLink('OpenAI account', 'https://promptfoo.openai.com/'),
  anchorLink('Promptfoo account', 'https://promptfoo.app/'),
];

const menuCard = (to: string, label: string, description: string) => ({ to, label, description });

const solutions = [
  menuCard('/solutions/finance/', 'Financial Services', 'FINRA-aligned security testing'),
  menuCard('/solutions/insurance/', 'Insurance', 'Policyholder data & coverage accuracy'),
  menuCard('/solutions/telecom/', 'Telecommunications', 'Voice & text AI agent security'),
  menuCard('/solutions/real-estate/', 'Real Estate', 'Fair housing compliance testing'),
];

const config: Config = {
  title: 'Promptfoo',
  tagline: 'Ship secure AI agents and LLM applications',
  favicon: '/favicon.ico',

  // Set the production url of your site here
  url: 'https://www.promptfoo.dev',
  // Set the /<baseUrl>/ pathname under which your site is served
  // For GitHub pages deployment, it is often '/<projectName>/'
  baseUrl: '/',

  trailingSlash: true,

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: 'promptfoo', // Usually your GitHub org/user name.
  projectName: 'promptfoo', // Usually your repo name.

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  // Even if you don't use internationalization, you can use this field to set useful
  // metadata like html lang. For example, if your site is Chinese, you may want
  // to replace "en" with "zh-Hans".
  i18n: { defaultLocale: 'en', locales: ['en'] },

  headTags: [],

  scripts: [{ src: '/js/consent.js', async: true }],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: require.resolve('./sidebars.js'),
          editUrl: undefined,
          sidebarCollapsed: false,
          showLastUpdateAuthor: true,
          showLastUpdateTime: true,
          exclude: [
            '**/CLAUDE.md', // Exclude Claude Code context files
            '**/AGENTS.md', // Exclude AI agent instruction files
          ],
        },
        blog: {
          blogDescription:
            'Learn how to test and secure AI applications with practical guides on LLM red teaming, evaluations, real-world vulnerabilities, and updates from Promptfoo.',
          showReadingTime: false,
          blogSidebarCount: 0,
          postsPerPage: 20,
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          //editUrl:
          //  'https://github.com/facebook/docusaurus/tree/main/packages/create-docusaurus/templates/shared/',
        },
        theme: { customCss: require.resolve('./src/css/custom.css') },
        // gtag loaded conditionally via consent.js (GDPR)
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: 'img/thumbnail.png',
    mermaid: {
      theme: { light: 'classic', dark: 'classic-dark' },
      options: {
        // Preserve the existing layered layout and curved flowchart edges.
        layout: 'dagre',
        flowchart: { curve: 'basis' },
        // Avoid introducing relative-color CSS requirements for existing browser targets.
        output: { cssVariables: false },
      },
    },
    colorMode: { defaultMode: 'light', disableSwitch: false, respectPrefersColorScheme: true },
    navbar: {
      title: 'promptfoo',
      logo: { alt: 'promptfoo logo', src: 'img/logo-panda.svg' },
      items: [
        {
          type: 'custom-navMenuCard',
          label: 'Products',
          position: 'left',
          items: [
            menuCard(
              '/red-teaming/',
              'Red Teaming',
              'Proactively identify and fix vulnerabilities in your AI applications',
            ),
            menuCard(
              '/guardrails/',
              'Guardrails',
              'Real-time protection against jailbreaks and adversarial attacks',
            ),
            menuCard(
              '/model-security/',
              'Model Security',
              'Comprehensive security testing and monitoring for AI models',
            ),
            menuCard(
              '/mcp/',
              'MCP Proxy',
              'Secure proxy for Model Context Protocol communications',
            ),
            menuCard(
              '/code-scanning/',
              'Code Scanning',
              'Find LLM vulnerabilities in your IDE and CI/CD',
            ),
            menuCard(
              '/docs/getting-started/',
              'Evaluations',
              'Test and evaluate your prompts, models, and RAG pipelines',
            ),
          ],
        },
        {
          type: 'custom-navMenuCard',
          label: 'Solutions',
          position: 'left',
          items: [{ type: 'section-header', label: 'By Industry' }, ...solutions],
        },
        {
          type: 'custom-navMenuCard',
          label: 'Company',
          position: 'left',
          items: [
            { href: '/about/', label: 'About', description: 'Learn about our mission and team' },
            { href: '/press/', label: 'Press', description: 'Media coverage and press releases' },
            {
              href: '/events/',
              label: 'Events',
              description: 'Meet the team at conferences and events',
            },
            menuCard('/store/', 'Swag', 'Official Promptfoo merch and swag'),
          ],
        },
        { to: '/docs/intro/', label: 'Docs', position: 'left' },
        { to: '/blog/', label: 'Blog', position: 'left' },
        { to: '/pricing/', label: 'Pricing', position: 'left' },
        {
          type: 'custom-contact',
          to: '/contact/',
          position: 'right',
          'aria-label': 'Book a Demo',
          label: 'Book a Demo',
          className: 'header-book-demo-link',
        },
        {
          type: 'custom-navMenuCard',
          position: 'right',
          label: 'Log in',
          items: loginLinks,
        },
        { type: 'custom-githubStars', position: 'right' },
        {
          href: 'https://discord.gg/gHPS9jjfbs',
          position: 'right',
          className: 'header-discord-link',
          'aria-label': 'Discord community',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Product',
          items: [
            pageLink('Red Teaming', '/red-teaming/'),
            pageLink('Guardrails', '/guardrails/'),
            pageLink('Model Security', '/model-security/'),
            pageLink('Evaluations', '/docs/getting-started/'),
            anchorLink('Enterprise', '/pricing/'),
            pageLink('MCP Proxy', '/mcp/'),
            anchorLink('Status', 'https://status.promptfoo.app/'),
          ],
        },
        {
          title: 'Solutions',
          items: solutions.map(({ label, to }) => pageLink(label, to)),
        },
        {
          title: 'Resources',
          items: [
            pageLink('API Reference', '/docs/api-reference/'),
            pageLink('LLM Red Teaming', '/docs/red-team/'),
            pageLink('Foundation Model Reports', 'https://www.promptfoo.dev/models/'),
            pageLink('Running Benchmarks', '/docs/guides/censored-vs-uncensored-ollama/'),
            pageLink('Evaluating Factuality', '/docs/guides/factuality-eval/'),
            pageLink('Evaluating RAGs', '/docs/guides/evaluate-rag/'),
            pageLink('Minimizing Hallucinations', '/docs/guides/prevent-llm-hallucinations/'),
            pageLink('Config Validator', '/validator/'),
          ],
        },
        {
          title: 'Company',
          items: [
            pageLink('About', '/about/'),
            pageLink('Blog', '/blog/'),
            pageLink('Release Notes', '/docs/releases/'),
            pageLink('Press', '/press/'),
            pageLink('Events', '/events/'),
            pageLink('Contact', '/contact/'),
            pageLink('Swag', '/store/'),
            ...loginLinks.map(({ label, href }) => anchorLink(`${label} login`, href)),
          ],
        },
        {
          title: 'Legal & Social',
          items: [
            anchorLink('GitHub', 'https://github.com/promptfoo/promptfoo#readme'),
            anchorLink('Discord', 'https://discord.gg/gHPS9jjfbs'),
            anchorLink('LinkedIn', 'https://www.linkedin.com/company/promptfoo/'),
            pageLink('Privacy Policy', '/privacy/'),
            pageLink('Terms of Service', '/terms-of-service/'),
            anchorLink('Trust Center', 'https://trust.openai.com'),
            { html: '<a href="#manage-cookies" class="footer__link-item">Cookie Settings</a>' },
            {
              html: `
                <div style="display: flex; gap: 16px; align-items: center; margin-top: 12px;">
                  <img loading="lazy" src="/img/badges/soc2.png" alt="SOC2 Certified" style="width:80px; height: auto"/>
                  <img loading="lazy" src="/img/badges/iso27001.png" alt="ISO 27001 Certified" style="width:80px; height: auto"/>
                </div>
                `,
            },
          ],
        },
      ],
      copyright: `© ${new Date().getFullYear()} Promptfoo, Inc.`,
    },
    prism: {
      theme: lightCodeTheme,
      darkTheme: darkCodeTheme,
      additionalLanguages: [
        'bash',
        'javascript',
        'typescript',
        'python',
        'json',
        'yaml',
        'markup-templating',
        'liquid',
      ],
    },
    zoom: { selector: '.markdown :not(em) > img:not(.no-zoom)' },
    algolia: {
      // The application ID provided by Algolia
      appId: 'VPUDC1V4TA',

      // Public API key: it is safe to commit it
      apiKey: '0b4fcfd05976eb0aaf4b7c51ec4fcd23',

      indexName: 'promptfoo',
    },
  } satisfies Preset.ThemeConfig,

  plugins: [
    browserInventoryPlugin,
    siteWebpackPlugin,
    require.resolve('docusaurus-plugin-image-zoom'),
    require.resolve('./src/plugins/docusaurus-plugin-og-image'),
    // GA/analytics loaded conditionally via consent.js (GDPR)
    [
      '@docusaurus/plugin-client-redirects',
      {
        redirects: [
          redirect('/docs/write-for-promptfoo', '/docs/contributing/'),
          redirect('/docs/category/troubleshooting', '/docs/usage/troubleshooting/'),
          redirect('/docs/providers/palm', '/docs/providers/google/'),
          redirect('/docs', '/docs/intro/'),
          redirect(
            '/vegas-contact',
            'https://triangular-manchego-867.notion.site/2395ae153a138028a8bef35f6889f6e6?pvs=105',
          ),
          redirect(
            '/docs/guides/prevent-llm-hallucations',
            '/docs/guides/prevent-llm-hallucinations/',
          ),
          redirect('/docs/category/guides', '/docs/guides/'),
          redirect('/docs/guides/gpt-5-vs-gpt-5-mini-mmlu', '/docs/guides/gpt-mmlu-comparison/'),
          redirect('/docs/guides/gpt-5.2-vs-o3', '/docs/guides/gpt-vs-reasoning-model/'),
          redirect('/solutions/healthcare', '/docs/red-team/plugins/medical/'),
          redirect(
            '/docs/guides/llama2-uncensored-benchmark-ollama',
            '/docs/guides/censored-vs-uncensored-ollama/',
          ),
          redirect('/docs/red-team/guardrails', '/docs/enterprise/guardrails/'),
          // Deleted guides consolidated into gpt-vs-claude-vs-gemini
          ...redirectsTo({
            to: '/docs/guides/gpt-vs-claude-vs-gemini/',
            from: ['/docs/guides/claude-vs-gpt', '/docs/guides/gemini-vs-gpt'],
          }),
          // Deleted guides consolidated into compare-open-source-models
          ...redirectsTo({
            to: '/docs/guides/compare-open-source-models/',
            from: [
              '/docs/guides/compare-llama2-vs-gpt',
              '/docs/guides/gemma-vs-llama',
              '/docs/guides/gemma-vs-mistral',
              '/docs/guides/mistral-vs-llama',
              '/docs/guides/phi-vs-llama',
            ],
          }),
          // Deleted guides consolidated into choosing-best-gpt-model
          ...redirectsTo({
            to: '/docs/guides/choosing-best-gpt-model/',
            from: ['/docs/guides/gpt-3.5-vs-gpt-4', '/docs/guides/gpt-4-vs-gpt-4o'],
          }),
          // Deleted guides consolidated into gpt-vs-reasoning-model
          redirect('/docs/guides/gpt-vs-o1', '/docs/guides/gpt-vs-reasoning-model/'),
          // Deleted guides consolidated into gpt-mmlu-comparison
          redirect('/docs/guides/gpt-4.1-vs-gpt-4o-mmlu', '/docs/guides/gpt-mmlu-comparison/'),
          // Deleted guides redirected to guides index
          ...redirectsTo({
            to: '/docs/guides/',
            from: [
              '/docs/guides/lintlang-prompt-assertion',
              '/docs/guides/cohere-command-r-benchmark',
              '/docs/guides/dbrx-benchmark',
              '/docs/guides/evaluate-replicate-lifeboat',
              '/docs/guides/building-trust-in-ai-with-portkey-and-promptfoo',
              '/docs/guides/mistral-magistral-aime2024',
            ],
          }),
          // Renamed guide: agent-eval -> evaluate-coding-agents
          redirect('/docs/guides/agent-eval', '/docs/guides/evaluate-coding-agents/'),
          // Paths that never existed but that Promptfoo's web UIs have linked to
          redirect('/docs/model-audit/installation', '/docs/model-audit/#installation'),
          redirect('/docs/red-team/configuration/multi-input', '/docs/red-team/multi-input/'),
        ],
      },
    ],
    // Define the llms.txt plugin inline similar to the Prisma example
    async function llmsTxtPlugin(context) {
      return {
        name: 'llms-txt-plugin',
        loadContent: async () => {
          const { siteDir } = context;
          const docsDir = join(siteDir, 'docs');
          const allMdx: string[] = [];

          // Recursive function to get all mdx/md files
          const getMdFiles = async (dir: string): Promise<void> => {
            const entries = await fsPromises.readdir(dir, { withFileTypes: true });

            for (const entry of entries) {
              const fullPath = join(dir, entry.name);
              if (entry.isDirectory()) {
                await getMdFiles(fullPath);
              } else if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) {
                const content = await fsPromises.readFile(fullPath, 'utf8');
                allMdx.push(content);
              }
            }
          };

          await getMdFiles(docsDir);
          return { allMdx };
        },
        postBuild: async ({ content, routesPaths, outDir }) => {
          // Type assertion to handle TypeScript type checking
          const pluginContent = content as { allMdx: string[] };
          const { allMdx } = pluginContent;

          // Write concatenated MDX content
          const concatenatedPath = join(outDir, 'llms-full.txt');
          await fsPromises.writeFile(concatenatedPath, allMdx.join('\n\n---\n\n'));

          // Process routes - use routesPaths which is a string[] of all routes
          const docsRoutes: string[] = [];

          // Filter for docs paths and generate entries
          for (const routePath of routesPaths) {
            if (routePath.startsWith('/docs/')) {
              // Extract a title from the route path as fallback
              const pathParts = routePath.split('/').filter(Boolean);
              const lastPart = pathParts[pathParts.length - 1];
              const title = lastPart
                .split('-')
                .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                .join(' ');

              docsRoutes.push(`- [${title}](${routePath})`);
            }
          }

          // Build up llms.txt file
          const llmsTxt = `# ${context.siteConfig.title}\n\n## Docs\n\n${docsRoutes.join('\n')}`;

          // Write llms.txt file
          const llmsTxtPath = join(outDir, 'llms.txt');
          try {
            await fsPromises.writeFile(llmsTxtPath, llmsTxt);
            console.log('Successfully created llms.txt and llms-full.txt files.');
          } catch (err) {
            console.error('Error writing llms.txt file:', err);
            throw err;
          }
        },
      };
    },
    [
      '@docusaurus/plugin-content-blog',
      {
        id: 'releases',
        routeBasePath: 'releases',
        path: './releases',
        authorsMapPath: '../blog/authors.yml',
        blogTitle: 'Release Notes',
        blogDescription: 'promptfoo release notes and updates',
        blogSidebarCount: 0,
        blogSidebarTitle: 'Recent Releases',
        postsPerPage: 10,
        showReadingTime: false,
        feedOptions: {
          type: 'all',
          title: 'promptfoo Release Notes',
          description: 'Stay updated with the latest promptfoo releases',
          copyright: `© ${new Date().getFullYear()} promptfoo`,
          language: 'en',
        },
        editUrl: 'https://github.com/promptfoo/promptfoo/tree/main/site',
      },
    ],
  ],

  // Mermaid diagram support
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },
  themes: ['@docusaurus/theme-mermaid'],
};

export default config;
