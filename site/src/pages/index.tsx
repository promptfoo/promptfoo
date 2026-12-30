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
import { SITE_CONSTANTS } from '../constants';
import styles from './index.module.css';

const SHARE_IMAGE = 'https://www.promptfoo.dev/img/meta/agent-testing.png';

type HostedAccess = { onHostedAccess: () => void };

function HomepageActions({ onHostedAccess }: HostedAccess) {
  return (
    <>
      <div className={styles.startPath}>
        <a className="button button--primary button--lg" href="#start">
          Get started
        </a>
        <span>In Claude Code or Codex</span>
      </div>
      <div className={styles.startPath}>
        <a className="button button--secondary button--lg" href="#invoice-example">
          Run the example
        </a>
        <span>No coding agent or API key needed</span>
      </div>
      <div className={styles.hostedAccess}>
        OpenAI enterprise API customer?{' '}
        <button type="button" aria-haspopup="dialog" onClick={onHostedAccess}>
          Get hosted access
        </button>
      </div>
    </>
  );
}

function HomepageHeader({ onHostedAccess }: HostedAccess) {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <Link className={styles.announcement} to="/blog/promptfoo-joining-openai/">
            Promptfoo is part of OpenAI&nbsp;<span aria-hidden="true">→</span>
          </Link>
          <h1 className={styles.heroTitle}>Catch agent failures before you ship</h1>
          <p className={styles.heroSubtitle}>
            Promptfoo is an open-source tool for testing and red teaming AI agents.{' '}
            <span>Find prompt injections, data leaks, and unsafe tool calls.</span>
          </p>
          <div className={styles.heroButtons}>
            <HomepageActions onHostedAccess={onHostedAccess} />
          </div>
        </div>
      </div>
    </header>
  );
}

function CopyCodeBox({ command, label }: { command: string; label: string }) {
  const code = React.useRef<HTMLElement>(null);
  const timer = React.useRef(0);
  const [status, setStatus] = React.useState('');

  React.useEffect(() => () => window.clearTimeout(timer.current), []);

  function show(message: string) {
    setStatus(message);
    // Start the timer again so a second click keeps its confirmation for the full time.
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(''), 2500);
  }

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      show('Copied');
    } catch {
      if (code.current) {
        window.getSelection()?.selectAllChildren(code.current);
      }
      show('Copy the selected text.');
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
      <span role="status" className={status === 'Copied' ? styles.srOnly : undefined}>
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
          {children}&nbsp;<span aria-hidden="true">→</span>
        </Link>
      </strong>
    </p>
  );
}

const TOUR_STEPS = [
  {
    id: '#redteam',
    caption: 'Red Teaming',
    image: '/img/redteam-vulnerability-report-hero.png',
    image2x: '/img/redteam-vulnerability-report-hero@2x.png',
    description: (
      <>
        <p className={styles.walkthroughHeading}>See which attacks work</p>
        <p>
          Can a document trick your agent into calling a tool? Promptfoo generates attacks and shows
          you the request and response for each one.
        </p>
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
          Run the same inputs through two models. Compare answers side by side and save failures as
          regression tests.
        </p>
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
];

function HomepageWalkthrough() {
  const isDarkTheme = useColorMode().colorMode === 'dark';
  const tour = React.useRef<HTMLElement>(null);
  // Apply deep links after hydration. The server always renders the first step.
  const [selectedStep, setSelectedStep] = React.useState('');

  React.useEffect(() => {
    const isStep = (hash: string) => TOUR_STEPS.some((step) => step.id === hash);
    // The tour follows links to its steps. Section links such as #start and fragments that other
    // scripts use, such as #manage-cookies, leave the selected step alone.
    const applyHash = (hash: string, previous = '') => {
      if (isStep(hash)) {
        setSelectedStep(hash);
        // The tour sits below the start section, so bring the linked step into view.
        tour.current?.scrollIntoView();
      } else if (!hash && isStep(previous)) {
        // Going back from a step link to the bare address returns to the first step.
        setSelectedStep('');
      }
    };
    // Take both fragments from the event. The consent script removes #manage-cookies from the
    // address while this event is being handled, so the address can already be without it.
    const onHashChange = (event: HashChangeEvent) => {
      const here = window.location.href;
      applyHash(new URL(event.newURL || here, here).hash, new URL(event.oldURL || here, here).hash);
    };
    applyHash(window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const selected = TOUR_STEPS.find((step) => step.id === selectedStep) ?? TOUR_STEPS[0];
  const image = isDarkTheme && selected.imageDark ? selected.imageDark : selected.image;
  const image2x = isDarkTheme && selected.image2xDark ? selected.image2xDark : selected.image2x;

  return (
    <section id="solution" ref={tour} className={styles.walkthroughSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>What you can test</h2>
        <div className={styles.walkthroughContainer}>
          <div className={styles.walkthroughTabs}>
            {TOUR_STEPS.map((step) => (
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

const AGENT_SKILLS_GUIDE = '/docs/integrations/agent-skill/';
const FIRST_EVAL_PROMPT = 'Create a Promptfoo eval for this app, run it, and show me what fails.';

function AgentStart() {
  return (
    <section className={styles.startSection} aria-labelledby="start">
      <div className="container">
        <h2 id="start" tabIndex={-1} className={styles.sectionTitle}>
          Start in your coding agent
        </h2>
        <p className={styles.sectionSubtitle}>
          Add the Promptfoo plugin to Claude Code or Codex, then ask for an eval. The agent writes
          the YAML, runs it, and goes through the failures with you.
        </p>
        <div className={styles.startPanel}>
          <div>
            <h3>1. Add the plugin</h3>
            <p>In Claude Code:</p>
            <CopyCodeBox
              label="Copy Claude Code marketplace command"
              command="/plugin marketplace add promptfoo/promptfoo"
            />
            <CopyCodeBox
              label="Copy Claude Code install command"
              command="/plugin install promptfoo@promptfoo"
            />
            <p>For Codex, in a terminal:</p>
            <CopyCodeBox
              label="Copy Codex marketplace command"
              command="codex plugin marketplace add promptfoo/promptfoo"
            />
            <CopyCodeBox
              label="Copy Codex install command"
              command="codex plugin add promptfoo@promptfoo"
            />
          </div>
          <div>
            <h3>2. Ask for an eval</h3>
            <CopyCodeBox label="Copy prompt" command={FIRST_EVAL_PROMPT} />
            <p>
              You don’t need to install Promptfoo first. The skills check for Node.js and help
              install the CLI when it is missing.
            </p>
            <p>Evals call the model or app under test, so have its API key or URL ready.</p>
            <p>
              The <Link to={AGENT_SKILLS_GUIDE}>agent skills guide</Link> covers other agents,
              target connections, and red team setup.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

const INVOICE_EVAL = 'invoice-access.yaml';

function InvoiceExample() {
  return (
    <section className={styles.startSection} aria-labelledby="invoice-example">
      <div className="container">
        <h2 id="invoice-example" tabIndex={-1} className={styles.fallbackTitle}>
          No coding agent? Run an example by hand
        </h2>
        <p className={styles.sectionSubtitle}>
          In this simulation, you ask a support agent for two invoices. Only one is yours.
        </p>
        <div className={styles.startPanel}>
          <div>
            <h3>Run the example</h3>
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
              Requires <Link to="/docs/installation/">a supported version of Node.js</Link>. No API
              key needed.
            </p>
          </div>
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
              else’s $57.00 total. With the ownership check, it replies “Access denied.” The failed
              test makes the command exit with code&nbsp;100, which fails a CI job.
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
              <span className={styles.watchNow}>
                Watch the video&nbsp;<span aria-hidden="true">→</span>
              </span>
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
              <span className={styles.watchNow}>
                Open the course&nbsp;<span aria-hidden="true">→</span>
              </span>
            </div>
          </a>
        </div>
      </div>
    </section>
  );
}

function FinalCTA({ onHostedAccess }: HostedAccess) {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Run your first eval</h2>
        <div className={styles.finalCTAButtons}>
          <HomepageActions onHostedAccess={onHostedAccess} />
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
  const openHostedSetup = () => setupDialog.current?.showModal();

  return (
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
        <HomepageHeader onHostedAccess={openHostedSetup} />
        <HomepageAdoption />
        <AgentStart />
        <InvoiceExample />
        <HomepageWalkthrough />
        <CommunitySection />
        <AsSeenOnSection />
        <FinalCTA onHostedAccess={openHostedSetup} />
      </main>
      <HostedPromptfooSetup dialog={setupDialog} />
    </Layout>
  );
}
