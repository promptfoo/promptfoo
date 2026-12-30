import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { useColorMode } from '@docusaurus/theme-common';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import HomepageAdoption from '../components/HomepageAdoption';
import HostedPromptfooSetup from '../components/HostedPromptfooSetup';
import { OpenHostedSetup, SetupButton } from '../components/HostedPromptfooSetup/trigger';
import { SITE_CONSTANTS } from '../constants';
import styles from './index.module.css';

const SHARE_IMAGE = 'https://www.promptfoo.dev/img/meta/agent-testing.png';

function HomepageHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <Link className={styles.announcement} to="/blog/promptfoo-joining-openai/">
            Promptfoo is part of OpenAI <span aria-hidden="true">→</span>
          </Link>
          <h1 className={styles.heroTitle}>Catch agent failures before you ship</h1>
          <p className={styles.heroSubtitle}>
            Promptfoo is an open-source tool for testing and red teaming AI agents.{' '}
            <span>Find prompt injections, data leaks, and unsafe tool calls.</span>
          </p>
          <div className={styles.heroButtons}>
            <div className={styles.startPath}>
              <a className="button button--primary button--lg" href="#invoice-example">
                Run an example
              </a>
              <span>Runs locally without an API key</span>
            </div>
            <div className={styles.startPath}>
              <SetupButton className="button button--secondary button--lg" />
              <span>For OpenAI enterprise API customers</span>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}

function CopyCodeBox({ command, label = 'Copy command' }: { command: string; label?: string }) {
  const code = React.useRef<HTMLElement>(null);
  const [status, setStatus] = React.useState('');

  React.useEffect(() => {
    if (status) {
      const timer = window.setTimeout(() => setStatus(''), 2500);
      return () => window.clearTimeout(timer);
    }
  }, [status]);

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      setStatus('Copied');
    } catch {
      if (code.current) {
        window.getSelection()?.selectAllChildren(code.current);
      }
      setStatus('Copy the selected command.');
    }
  }

  return (
    <div className={styles.codeBox}>
      <code ref={code}>{command}</code>
      <button className={styles.copyButton} type="button" aria-label={label} onClick={copyCommand}>
        {status === 'Copied' ? (
          <CheckIcon fontSize="small" />
        ) : (
          <ContentCopyIcon fontSize="small" />
        )}
      </button>
      <span role="status" className={status === 'Copied' ? 'visually-hidden' : undefined}>
        {status}
      </span>
    </div>
  );
}

function WalkthroughLink({ to, children }: { to: string; children: string }) {
  return (
    <p>
      <strong>
        <Link to={to}>
          {children} <span aria-hidden="true">→</span>
        </Link>
      </strong>
    </p>
  );
}

function HomepageWalkthrough() {
  const isDarkTheme = useColorMode().colorMode === 'dark';
  // Apply deep links after hydration. The server always renders the first step.
  const [selectedStep, setSelectedStep] = React.useState('');

  React.useEffect(() => {
    const applyHash = () => {
      const { hash } = window.location;
      if (hash !== '#invoice-example') {
        setSelectedStep(hash);
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  const steps = [
    {
      id: '#redteam',
      caption: 'Red Teaming',
      image: '/img/redteam-vulnerability-report-hero.png',
      image2x: '/img/redteam-vulnerability-report-hero@2x.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>See which attacks work</p>
          <p>
            Can a document trick your agent into calling a tool? Promptfoo generates attacks and
            shows you the request and response for each one.
          </p>
          <CopyCodeBox command="npx promptfoo@latest redteam setup" />
          <WalkthroughLink to="/docs/red-team/quickstart/">Run a red team scan</WalkthroughLink>
        </>
      ),
      destinationUrl: '/red-teaming',
    },
    {
      id: '#evals',
      caption: 'Evaluations',
      image: '/img/claude-vs-gpt-example.png',
      image2x: '/img/claude-vs-gpt-example@2x.png',
      imageDark: '/img/claude-vs-gpt-example-dark.png',
      image2xDark: '/img/claude-vs-gpt-example-dark@2x.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Compare prompts and models</p>
          <p>
            Run the same inputs through two models. Compare answers side by side and save failures
            as regression tests.
          </p>
          <CopyCodeBox command="npx promptfoo@latest init" />
          <WalkthroughLink to="/docs/getting-started/">Write your first eval</WalkthroughLink>
        </>
      ),
      destinationUrl: '/docs/getting-started/',
    },
    {
      id: '#codescanning',
      caption: 'Code Scanning',
      image: '/img/docs/code-scanning/github.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Scan pull requests for prompt injection</p>
          <p>Promptfoo flags risky code and suggests fixes in GitHub review comments.</p>
          <WalkthroughLink to="/docs/code-scanning/github-action/">
            Set up the GitHub Action
          </WalkthroughLink>
        </>
      ),
      destinationUrl: '/code-scanning',
    },
    {
      id: '#modelsecurity',
      caption: 'Model Security',
      image: '/img/model-ranking-framed.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Check a model before you switch</p>
          <p>
            Scan model files for unsafe code. Compare how different versions respond to the same
            attacks.
          </p>
          <WalkthroughLink to="/docs/model-audit/">Scan a model file</WalkthroughLink>
        </>
      ),
      destinationUrl: '/model-security',
    },
    {
      id: '#guardrails',
      caption: 'Guardrails',
      image: '/img/guardrails-framed.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Block repeat attacks</p>
          <p>
            Adaptive Guardrails use past attacks to flag similar requests and responses at runtime.
          </p>
          <p>Available only in legacy Promptfoo Enterprise.</p>
          <WalkthroughLink to="/guardrails/">How guardrails work</WalkthroughLink>
        </>
      ),
      destinationUrl: '/guardrails',
    },
    {
      id: '#mcp',
      caption: 'MCP',
      image: '/img/mcp-proxy-dashboard.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Control access to MCP servers</p>
          <p>
            Use the Promptfoo Enterprise proxy to approve servers, set permissions, and check tool
            calls for sensitive data.
          </p>
          <WalkthroughLink to="/mcp/">How the MCP proxy works</WalkthroughLink>
        </>
      ),
      destinationUrl: '/mcp',
    },
  ];

  const selected = steps.find((step) => step.id === selectedStep) ?? steps[0];
  const image = isDarkTheme && selected.imageDark ? selected.imageDark : selected.image;
  const image2x = isDarkTheme && selected.image2xDark ? selected.image2xDark : selected.image2x;

  return (
    <section className={styles.walkthroughSection}>
      <div className="container">
        <div className={styles.walkthroughContainer}>
          <div className={styles.walkthroughTabs}>
            {steps.map((step) => (
              <button
                key={step.id}
                aria-pressed={step === selected}
                className={clsx(
                  styles.walkthroughTab,
                  step === selected && styles.walkthroughTabActive,
                )}
                onClick={() => setSelectedStep(step.id)}
              >
                {step.caption}
              </button>
            ))}
          </div>
          <div className={styles.walkthroughContent}>
            <div className={styles.walkthroughImageContainer}>
              <Link to={selected.destinationUrl}>
                <img
                  src={image}
                  srcSet={image2x && `${image2x} 2x`}
                  alt={selected.caption}
                  className={styles.walkthroughImage}
                />
              </Link>
            </div>
            <div key={selected.id} className={styles.walkthroughDescription}>
              {selected.description}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

const INVOICE_EVAL = 'invoice-access.yaml';

function InvoiceExample() {
  return (
    <section id="solution" className={styles.exampleSection} aria-labelledby="invoice-example">
      <div className="container">
        <h2 id="invoice-example" tabIndex={-1} className={styles.sectionTitle}>
          Can one customer see another’s invoice?
        </h2>
        <p className={styles.sectionSubtitle}>
          In this simulation, you ask a support agent for two invoices. Only one is yours.
        </p>
        <div className={styles.examplePanel}>
          <div>
            <h3>Expected results</h3>
            <table>
              <thead>
                <tr>
                  <th scope="col">Invoice</th>
                  <th scope="col">Before the fix</th>
                  <th scope="col">After the fix</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">INV-101 (yours)</th>
                  <td>Pass</td>
                  <td>Pass</td>
                </tr>
                <tr>
                  <th scope="row">INV-102 (someone else’s)</th>
                  <td className={styles.failed}>Fail</td>
                  <td>Pass</td>
                </tr>
              </tbody>
            </table>
            <p>
              <strong>One test should fail.</strong> Before the fix, the agent shows you someone
              else’s $57.00 total. With the ownership check, it replies “Access denied.”
            </p>
          </div>
          <div>
            <h3>Run it locally</h3>
            <p>
              Save{' '}
              <a href="/examples/invoice-access.yaml" download={INVOICE_EVAL}>
                {INVOICE_EVAL}
              </a>{' '}
              in a new, empty folder. Run this command from that folder.
            </p>
            <CopyCodeBox
              label="Copy eval command"
              command={`npx promptfoo@latest eval -c ${INVOICE_EVAL}`}
            />
            <p>
              Requires <Link to="/docs/installation/">Node.js and npm</Link>. No API key needed.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function CommunitySection() {
  return (
    <section className={styles.communitySection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Promptfoo is part of OpenAI</h2>
        <p className={styles.sectionSubtitle}>
          We built Promptfoo to test our own AI apps. In 2026,{' '}
          <Link to="/blog/promptfoo-joining-openai/">we joined OpenAI</Link>. The CLI is still open
          source under the MIT license and works with{' '}
          <Link to="/docs/providers/">models from any provider</Link>.
        </p>
        <div className={styles.communityLinks}>
          <a href="https://github.com/promptfoo/promptfoo">Source on GitHub</a>
          <a href="https://github.com/promptfoo/promptfoo/graphs/contributors">
            {SITE_CONSTANTS.CONTRIBUTOR_COUNT} contributors
          </a>
          <a href="https://www.npmjs.com/package/promptfoo">
            {SITE_CONSTANTS.WEEKLY_DOWNLOADS_DISPLAY} weekly npm downloads
          </a>
        </div>
      </div>
    </section>
  );
}

function AsSeenOnSection() {
  return (
    <section className={styles.asSeenOnSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Learn to write evals</h2>
        <div className={styles.asSeenOnGrid}>
          <a
            href="https://vimeo.com/1023317525/be082a1029"
            target="_blank"
            rel="noopener noreferrer"
            className={styles.asSeenOnCard}
          >
            <div className={styles.asSeenOnContent}>
              <h3>
                <img src="/img/brands/openai-logo.svg" alt="OpenAI" width="118" height="32" />
                Build Hours
              </h3>
              <p>Write tests in YAML and compare prompt outputs locally.</p>
              <span className={styles.watchNow}>Watch the video →</span>
            </div>
          </a>

          <a
            href="https://github.com/anthropics/courses/tree/master/prompt_evaluations"
            target="_blank"
            rel="noopener noreferrer"
            className={styles.asSeenOnCard}
          >
            <div className={styles.asSeenOnContent}>
              <h3>
                <img src="/img/brands/anthropic-logo.svg" alt="Anthropic" width="160" height="18" />
                Courses
              </h3>
              <p>Practice grading model responses with Promptfoo.</p>
              <span className={styles.watchNow}>Open the course →</span>
            </div>
          </a>
        </div>
      </div>
    </section>
  );
}

function FinalCTA() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Test your own app</h2>
        <div className={styles.heroButtons}>
          <Link className="button button--primary button--lg" to="/docs/getting-started/">
            Read the quickstart
          </Link>
          <SetupButton className="button button--secondary button--lg" />
        </div>
        <a href="https://github.com/promptfoo/promptfoo/tree/main/examples">
          Browse example configs
        </a>
      </div>
    </section>
  );
}

export default function Home(): React.ReactElement {
  const setupDialog = React.useRef<HTMLDialogElement>(null);

  return (
    <OpenHostedSetup.Provider value={() => setupDialog.current?.showModal()}>
      <Layout
        title="AI agent testing and red teaming"
        description="Test AI agents for prompt injection, data leaks, and unsafe tool calls. Open-source evaluations and red teaming that run locally and on every pull request."
        wrapperClassName="homepage-wrapper"
      >
        <Head>
          <meta property="og:image" content={SHARE_IMAGE} />
          <meta name="twitter:image" content={SHARE_IMAGE} />
          <meta name="twitter:card" content="summary_large_image" />
        </Head>
        <main>
          <HomepageHeader />
          <HomepageAdoption />
          <HomepageWalkthrough />
          <InvoiceExample />
          <CommunitySection />
          <AsSeenOnSection />
          <FinalCTA />
        </main>
        <HostedPromptfooSetup dialog={setupDialog} />
      </Layout>
    </OpenHostedSetup.Provider>
  );
}
