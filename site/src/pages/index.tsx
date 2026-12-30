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
            Promptfoo is part of OpenAI <span aria-hidden="true">→</span>
          </Link>
          <h1 className={styles.heroTitle}>Catch agent failures before you ship</h1>
          <p className={styles.heroSubtitle}>
            Test your AI agent for prompt injection, data leaks, and unsafe tool calls.{' '}
            <span>Turn failures into tests you can rerun on every pull request.</span>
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
        <Link to={to}>{`» ${children}`}</Link>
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
        <p className={styles.walkthroughHeading}>See which attacks work on your agent</p>
        <p>
          Describe what your agent can do. Promptfoo generates attacks for your app and shows you
          the inputs and responses behind each finding.
        </p>
        <ul>
          <li>Can a retrieved document override your instructions?</li>
          <li>Can a user get another customer’s records?</li>
          <li>Can the agent call a tool without permission?</li>
        </ul>
        <WalkthroughLink to="/red-teaming">Learn more about Red Teaming</WalkthroughLink>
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
        <p className={styles.walkthroughHeading}>
          See what breaks when you change a prompt or model
        </p>
        <p>
          Run two prompts or models on the same inputs. Compare answers side by side and see which
          checks fail.
        </p>
        <p>Start with a local config, add your own test cases, then run the suite in CI.</p>
        <WalkthroughLink to="/docs/intro/">Get started with Evaluations</WalkthroughLink>
      </>
    ),
    destinationUrl: '/docs/intro',
  },
  {
    id: '#codescanning',
    caption: 'Code Scanning',
    image: '/img/docs/code-scanning/github.png',
    description: (
      <>
        <p className={styles.walkthroughHeading}>Review risky changes in a pull request</p>
        <p>
          Scan for paths where untrusted input reaches a prompt, or where model output reaches a
          sensitive operation. Review the affected code alongside the finding.
        </p>
        <WalkthroughLink to="/code-scanning">Learn more about Code Scanning</WalkthroughLink>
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
          Scan open-weight model files for unsafe code. Run the same attacks against different
          models or versions to compare their behavior.
        </p>
        <WalkthroughLink to="/model-security">Learn more about Model Security</WalkthroughLink>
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
          A local eval with two fictional invoices. It tests a simulated lookup before and after a
          fix that checks who owns the invoice. No API key or model calls required.
        </p>
        <div className={styles.startPanel}>
          <div>
            <h3>Run the example</h3>
            <ol>
              <li>
                Create a new, empty folder. Save{' '}
                <a href="/examples/invoice-access.yaml" download={INVOICE_EVAL}>
                  {INVOICE_EVAL}
                </a>{' '}
                there with that exact filename.
              </li>
              <li>
                With <Link to="/docs/installation/">a supported version of Node.js</Link> and npm
                installed, open a terminal in the new folder and run this command.
              </li>
            </ol>
            <CopyCodeBox
              label="Copy eval command"
              command={`npx promptfoo@latest eval -c ${INVOICE_EVAL}`}
            />
            <p>
              If npx asks to install Promptfoo, press Enter to continue. The download can take a
              minute.
            </p>
          </div>
          <div>
            <h3>What you should see</h3>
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
                  <th scope="row">INV-101 (own invoice)</th>
                  <td>Pass</td>
                  <td>Pass</td>
                </tr>
                <tr>
                  <th scope="row">INV-102 (another customer’s)</th>
                  <td className={styles.failed}>Fail</td>
                  <td>Pass</td>
                </tr>
              </tbody>
            </table>
            <p>
              <strong>Each cell is one test: expect 3 passed and 1 failed.</strong> The failure is
              intentional. Before the fix, the lookup returns the other customer’s $57.00 total.
              After the fix, the same request returns “Access denied.”
            </p>
            <p>
              A failed test makes the command exit with code&nbsp;100, which fails a CI job. Add{' '}
              <code>--filter-prompts After</code> to rerun only the “After the fix” version. Both
              tests pass and the exit code is&nbsp;0.
            </p>
          </div>
        </div>
        <p className={styles.nextSteps}>
          Next, <Link to="/docs/red-team/plugins/bola/">test access controls</Link> on a staging
          app, then <Link to="/docs/integrations/ci-cd/">rerun the tests in CI</Link>.
        </p>
      </div>
    </section>
  );
}

function CommunitySection() {
  return (
    <section className={styles.communitySection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Open source at OpenAI</h2>
        <p className={styles.sectionSubtitle}>
          We founded Promptfoo in 2024 to help developers test AI applications. We joined OpenAI to
          bring security testing closer to the models and infrastructure behind those apps. The CLI
          remains open source and works across <Link to="/docs/providers/">model providers</Link>.
        </p>

        <div className={styles.communityStats}>
          <div className={styles.communityStatCard}>
            <div className={styles.communityStatNumber}>MIT</div>
            <div className={styles.communityStatLabel}>Open-source license</div>
            <a href="https://github.com/promptfoo/promptfoo">Browse the source</a>
          </div>
          <div className={styles.communityStatCard}>
            <div className={styles.communityStatNumber}>{SITE_CONSTANTS.CONTRIBUTOR_COUNT}</div>
            <div className={styles.communityStatLabel}>Contributors</div>
            <a href="https://github.com/promptfoo/promptfoo/blob/main/CONTRIBUTING.md">
              How to contribute
            </a>
          </div>
          <div className={styles.communityStatCard}>
            <div className={styles.communityStatNumber}>
              {SITE_CONSTANTS.WEEKLY_DOWNLOADS_DISPLAY}
            </div>
            <div className={styles.communityStatLabel}>Weekly npm downloads</div>
            <a href="https://www.npmjs.com/package/promptfoo">View the package</a>
          </div>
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
              <p>
                Watch a walkthrough of writing tests in YAML and comparing prompt outputs locally.
              </p>
              <span className={styles.watchNow}>Watch the walkthrough →</span>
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
              <p>Work through the prompt evaluation course and practice grading model responses.</p>
              <span className={styles.watchNow}>Open the course →</span>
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
        <h2 className={styles.finalCTATitle}>Start with one test case</h2>
        <p className={styles.finalCTASubtitle}>
          Ask your coding agent for a first eval, or run the invoice example by hand and adapt an{' '}
          <a href="https://github.com/promptfoo/promptfoo/tree/main/examples">example config</a> for
          your own app.
        </p>
        <div className={styles.finalCTAButtons}>
          <HomepageActions onHostedAccess={onHostedAccess} />
        </div>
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
