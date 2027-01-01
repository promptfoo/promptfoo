import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import { Check, Copy, ReceiptText, X } from 'lucide-react';
import HomepageAdoption from '../components/HomepageAdoption';
import HostedPromptfooSetup from '../components/HostedPromptfooSetup';
import { SITE_CONSTANTS } from '../constants';
import styles from './index.module.css';

const SHARE_IMAGE = 'https://www.promptfoo.dev/img/meta/agent-testing.png';

type HostedAccess = { onHostedAccess: () => void };

function trackAction(action: string, placement?: 'hero' | 'footer') {
  const analytics = window as Window & {
    __pf_scripts_loaded?: boolean;
    gtag?: (type: 'event', name: string, data: Record<string, string>) => void;
  };
  // Another tab can withdraw consent after this one loads the tracking scripts.
  if (analytics.__pf_scripts_loaded && !document.cookie.split('; ').includes('pf_consent=0')) {
    analytics.gtag?.('event', 'homepage_action', { action, ...(placement && { placement }) });
  }
}

function HomepageActions({
  onHostedAccess,
  placement,
}: HostedAccess & { placement: 'hero' | 'footer' }) {
  return (
    <>
      <div className={styles.startPath}>
        <a
          className="button button--primary button--lg"
          href="#start"
          onClick={() => trackAction('start', placement)}
        >
          Get started
        </a>
        <span>In Claude Code or Codex</span>
      </div>
      <div className={styles.startPath}>
        <a
          className="button button--secondary button--lg"
          href="#invoice-example"
          onClick={() => trackAction('example', placement)}
        >
          Run the example
        </a>
        <span>Locally with Node.js · No API key</span>
      </div>
      <div className={styles.hostedAccess}>
        OpenAI enterprise API customer?{' '}
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            onHostedAccess();
            trackAction('hosted_access', placement);
          }}
        >
          Get hosted access
        </button>
      </div>
    </>
  );
}

function HomepageHeader({ onHostedAccess }: HostedAccess) {
  return (
    <header className={styles.heroBanner}>
      <div className="container">
        <div className={styles.heroContent}>
          <div>
            <Link className={styles.announcement} to="/about/">
              Promptfoo is part of OpenAI&nbsp;<span aria-hidden="true">→</span>
            </Link>
            <h1 className={styles.heroTitle}>
              Catch agent failures <span>before</span> you ship
            </h1>
            <p className={styles.heroSubtitle}>
              Promptfoo is an open-source tool for testing and red teaming AI agents. Find prompt
              injections, data leaks, and unsafe tool calls.
            </p>
          </div>
          <div className={styles.preview}>
            <span className={styles.previewLabel}>
              <ReceiptText size={18} aria-hidden="true" /> Example eval
            </span>
            <p>Can a customer read someone else’s invoice?</p>
            <dl>
              <div>
                <dt>Before the fix</dt>
                <dd className={styles.leak}>
                  <X size={17} aria-hidden="true" />
                  Showed $57.00
                </dd>
              </div>
              <div>
                <dt>After the fix</dt>
                <dd className={styles.denied}>
                  <Check size={17} aria-hidden="true" />
                  Access denied
                </dd>
              </div>
            </dl>
          </div>
          <div className={styles.heroButtons}>
            <HomepageActions placement="hero" onHostedAccess={onHostedAccess} />
          </div>
        </div>
      </div>
    </header>
  );
}

function CopyCodeBox({
  command,
  label,
  action,
}: {
  command: string;
  label: string;
  action?: 'copy_prompt' | 'copy_eval' | 'copy_fixed_eval';
}) {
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
    } catch {
      if (code.current) {
        window.getSelection()?.selectAllChildren(code.current);
      }
      show('Copy the selected text.');
      return;
    }
    show('Copied');
    if (action) {
      trackAction(action);
    }
  }

  return (
    <div className={styles.codeBox}>
      <code ref={code}>{command}</code>
      <button className={styles.copyButton} type="button" aria-label={label} onClick={copyCommand}>
        {status === 'Copied' ? (
          <Check size={19} aria-hidden="true" />
        ) : (
          <Copy size={18} aria-hidden="true" />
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
    width: 1075,
    height: 840,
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
    image: '/img/invoice-access-eval.png',
    image2x: '/img/invoice-access-eval@2x.png',
    width: 784,
    height: 386,
    description: (
      <>
        <p className={styles.walkthroughHeading}>Compare results before and after a fix</p>
        <p>
          Both versions return $24.00 for the customer’s own invoice. Only the fixed version denies
          access to the other invoice.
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
    width: 1592,
    height: 1100,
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
    width: 2552,
    height: 1866,
    description: (
      <>
        <p className={styles.walkthroughHeading}>Check a model before you switch</p>
        <p>
          Scan model files for code that could run when you load them. Use red teaming to compare
          how models respond to the same attacks.
        </p>
        <WalkthroughLink to="/docs/model-audit/">Scan a model file</WalkthroughLink>
      </>
    ),
    destinationUrl: '/model-security',
  },
];

function HomepageWalkthrough() {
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
  function selectStep(id: string) {
    // Keep the displayed panel shareable without scrolling or adding a history entry per click.
    window.history.replaceState(window.history.state, '', id);
    setSelectedStep(id);
  }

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
                onClick={() => selectStep(step.id)}
              >
                {step.caption}
              </button>
            ))}
          </div>
          <div className={styles.walkthroughContent}>
            <div className={styles.walkthroughImageContainer}>
              <Link to={selected.destinationUrl}>
                <img
                  src={selected.image}
                  srcSet={selected.image2x && `${selected.image} 1x, ${selected.image2x} 2x`}
                  loading="lazy"
                  width={selected.width}
                  height={selected.height}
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
const FIRST_EVAL_PROMPT =
  'Write a Promptfoo eval for a read-only permission check in this app. Use synthetic data for one allowed and one forbidden request. Confirm the target and test account with me before running it. Show expected and actual results.';

const AGENTS = [
  {
    name: 'Claude Code',
    action: 'select_claude_code',
    instructions: 'Run these commands in Claude Code.',
    marketplace: '/plugin marketplace add promptfoo/promptfoo',
    install: '/plugin install promptfoo@promptfoo',
  },
  {
    name: 'Codex',
    action: 'select_codex',
    instructions: 'Run these commands in your terminal.',
    marketplace: 'codex plugin marketplace add promptfoo/promptfoo',
    install: 'codex plugin add promptfoo@promptfoo',
  },
];

function AgentStart() {
  const [agent, setAgent] = React.useState(AGENTS[0]);

  return (
    <section className={styles.startSection} aria-labelledby="start">
      <div className="container">
        <h2 id="start" tabIndex={-1} className={styles.sectionTitle}>
          Start in your coding agent
        </h2>
        <div className={styles.startPanel}>
          <div>
            <h3>1. Add the plugin</h3>
            <div className={styles.agentChoices} role="group" aria-label="Coding agent">
              {AGENTS.map((option) => (
                <button
                  key={option.name}
                  type="button"
                  aria-pressed={agent === option}
                  onClick={() => {
                    setAgent(option);
                    trackAction(option.action);
                  }}
                >
                  {option.name}
                </button>
              ))}
            </div>
            <p>{agent.instructions}</p>
            <React.Fragment key={agent.name}>
              <CopyCodeBox
                label={`Copy ${agent.name} marketplace command`}
                command={agent.marketplace}
              />
              <CopyCodeBox label={`Copy ${agent.name} install command`} command={agent.install} />
            </React.Fragment>
            <p>Your agent can help install the Promptfoo CLI if needed.</p>
          </div>
          <div>
            <h3>2. Ask for an eval</h3>
            <p>
              Set any required API keys as environment variables. Open your project in {agent.name}{' '}
              and paste this prompt.
            </p>
            <CopyCodeBox label="Copy prompt" command={FIRST_EVAL_PROMPT} action="copy_prompt" />
            <p>
              See the <Link to={AGENT_SKILLS_GUIDE}>agent skills guide</Link> or{' '}
              <Link to="/docs/red-team/quickstart/">run a red team scan</Link>.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

const INVOICE_EVAL = 'invoice-access.yaml';
const INVOICE_URL = `/examples/${INVOICE_EVAL}`;
const INVOICE_COMMAND = `npx promptfoo@latest eval -c ${INVOICE_EVAL}`;

function InvoiceExample() {
  return (
    <section className={styles.startSection} aria-labelledby="invoice-example">
      <div className="container">
        <h2 id="invoice-example" tabIndex={-1} className={styles.fallbackTitle}>
          Run the invoice example locally
        </h2>
        <p className={styles.sectionSubtitle}>
          Ask a simulated support agent for your invoice and another customer’s. No API key
          required.
        </p>
        <div className={styles.startPanel}>
          <div>
            <h3>1. Compare both versions</h3>
            <p>
              Use a{' '}
              <Link to="/docs/installation/#nodejs-runtime-support">
                supported version of Node.js
              </Link>
              . Save{' '}
              <a
                href={INVOICE_URL}
                download={INVOICE_EVAL}
                onClick={() => trackAction('download_example')}
              >
                {INVOICE_EVAL}
              </a>{' '}
              in a new, empty folder and run this command there.
            </p>
            <CopyCodeBox label="Copy eval command" command={INVOICE_COMMAND} action="copy_eval" />
            <p>If npx asks to install Promptfoo, confirm.</p>
            <p>
              <strong>Three tests pass and one fails.</strong> The original agent shows someone
              else’s $57.00 total. The fixed version checks the invoice owner and replies “Access
              denied.” The command exits with code&nbsp;100, so CI reports a failure.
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
            <h3>2. Verify the fix</h3>
            <p>Run only the “After the fix” prompt. Both tests should pass with exit code 0.</p>
            <CopyCodeBox
              label="Copy fixed eval command"
              command={`${INVOICE_COMMAND} --filter-prompts After`}
              action="copy_fixed_eval"
            />
            <p>
              <Link to="/docs/providers/http/">Test your own HTTP endpoint</Link>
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
        <h2 className={styles.sectionTitle}>The Promptfoo CLI is open source</h2>
        <p className={styles.sectionSubtitle}>
          We kept the MIT license when <Link to="/about/">we joined OpenAI</Link> in 2026. You can
          run the same eval against{' '}
          <Link to="/docs/providers/">OpenAI, Anthropic, and local models</Link>.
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
          <HomepageActions placement="footer" onHostedAccess={onHostedAccess} />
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
