import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { useColorMode } from '@docusaurus/theme-common';
import CheckIcon from '@mui/icons-material/Check';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import HomepageAdoption from '../components/HomepageAdoption';
import HostedPromptfooSetup from '../components/HostedPromptfooSetup';
import { OpenHostedSetup, SetupButton } from '../components/HostedPromptfooSetup/trigger';
import { SITE_CONSTANTS } from '../constants';
import styles from './index.module.css';

const SHARE_IMAGE = 'https://www.promptfoo.dev/img/meta/agent-testing.png';

function HomepageActions() {
  return (
    <>
      <div className={styles.startPath}>
        <a className="button button--primary button--lg" href="#invoice-example">
          Run your first eval
        </a>
        <span>Open-source CLI · No API key needed</span>
      </div>
      <div className={styles.startPath}>
        <SetupButton className="button button--secondary button--lg" />
        <span>Eligible OpenAI enterprise API customers</span>
      </div>
    </>
  );
}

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
            Test your AI agent for prompt injection, data leaks, and unsafe tool calls.{' '}
            <span>Turn failures into tests you can rerun on every pull request.</span>
          </p>
          <div className={styles.heroButtons}>
            <HomepageActions />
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
        <Link to={to}>{`» ${children}`}</Link>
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
          <p className={styles.walkthroughHeading}>See which attacks work on your agent</p>
          <p>
            Describe what your agent can do. Promptfoo generates attacks for your app and shows you
            the inputs and responses behind each finding.
          </p>
          <CopyCodeBox command="npx promptfoo@latest redteam setup" />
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
          <CopyCodeBox command="npx promptfoo@latest init" />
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
    {
      id: '#guardrails',
      caption: 'Guardrails',
      image: '/img/guardrails-framed.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>
            Build filtering policies from red team findings
          </p>
          <p>
            Adaptive Guardrails use patterns from successful attacks to check requests and responses
            at runtime.
          </p>
          <p>
            Available in legacy Promptfoo Enterprise. OpenAI-hosted Promptfoo does not include
            Adaptive Guardrails.
          </p>
          <WalkthroughLink to="/guardrails">Learn more about Guardrails</WalkthroughLink>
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
          <p className={styles.walkthroughHeading}>Control which MCP servers your team can use</p>
          <p>
            With the Promptfoo Enterprise MCP proxy, you can approve servers, grant access by user
            or application, and monitor tool calls for sensitive data.
          </p>
          <WalkthroughLink to="/mcp">Learn more about MCP Security</WalkthroughLink>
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
          Could your support agent reveal another customer’s invoice?
        </h2>
        <p className={styles.sectionSubtitle}>
          Run a local eval with two fictional invoices. It tests a simulated lookup before and after
          a fix that checks who owns the invoice. No API key or model calls required.
        </p>
        <div className={styles.examplePanel}>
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
                With <Link to="/docs/installation/">Node.js and npm</Link> installed, open a
                terminal in the new folder and run this command.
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

const personaTabs = [
  { id: 'ciso', title: 'For CISOs', subtitle: 'Release decisions' },
  { id: 'director', title: 'For Security Directors', subtitle: 'Risk coverage' },
  { id: 'developer', title: 'For Developers', subtitle: 'Regression tests' },
] as const;

function PersonaSection() {
  const [activePersona, setActivePersona] =
    React.useState<(typeof personaTabs)[number]['id']>('director');

  const personas = {
    ciso: {
      title: 'Which failures would stop this release?',
      description: 'Give reviewers concrete examples of what the agent did and which risks remain.',
      benefits: [
        {
          title: 'Define release criteria',
          description:
            'Agree on behaviors the agent must never allow, such as sharing private records.',
        },
        {
          title: 'Review the evidence',
          description:
            'Read successful attacks and the agent’s responses alongside the risk report.',
        },
      ],
    },
    director: {
      title: 'Which attacks still work?',
      description: 'Test the permissions, tools, and data sources each application actually uses.',
      benefits: [
        {
          title: 'Choose what to test',
          description: 'Combine built-in attacks with rules specific to your application.',
        },
        {
          title: 'Confirm the fix',
          description:
            'Give developers a reproducible case and check whether the same attack still succeeds.',
        },
      ],
    },
    developer: {
      title: 'What changed when I switched models?',
      description: 'Keep the inputs and checks fixed while you compare prompts, tools, or models.',
      benefits: [
        {
          title: 'Inspect the difference',
          description: 'Compare outputs side by side and open the cases that failed.',
        },
        {
          title: 'Keep the test with your code',
          description: 'Version the eval config and rerun it locally or in CI.',
        },
      ],
    },
  };

  const currentPersona = personas[activePersona];

  return (
    <section className={styles.personaSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>What does your team need to know?</h2>

        <div className={styles.personaTabs}>
          {personaTabs.map(({ id, title, subtitle }) => (
            <button
              key={id}
              aria-pressed={activePersona === id}
              className={clsx(styles.personaTab, activePersona === id && styles.personaTabActive)}
              onClick={() => setActivePersona(id)}
            >
              <div className={styles.personaTabTitle}>{title}</div>
              <div className={styles.personaTabSubtitle}>{subtitle}</div>
            </button>
          ))}
        </div>

        <div className={styles.personaContent}>
          <h3>{currentPersona.title}</h3>
          <p className={styles.personaDescription}>{currentPersona.description}</p>

          <div className={styles.benefitsList}>
            {currentPersona.benefits.map(
              (benefit: { title: string; description: string }, idx: number) => (
                <div key={idx} className={styles.benefitItem}>
                  <CheckCircleIcon className={styles.benefitIcon} />
                  <div>
                    <strong>{benefit.title}</strong>
                    <p>{benefit.description}</p>
                  </div>
                </div>
              ),
            )}
          </div>

          {activePersona === 'developer' ? (
            <Link to="/docs/intro/" className="button button--primary button--lg">
              Read the docs
            </Link>
          ) : (
            <Link to="/contact/" className="button button--primary button--lg">
              Book a demo
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}

function FinalCTA() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Start with one test case</h2>
        <p className={styles.finalCTASubtitle}>
          Try the invoice example locally, then adapt an{' '}
          <a href="https://github.com/promptfoo/promptfoo/tree/main/examples">example config</a> for
          your own app.
        </p>
        <div className={styles.finalCTAButtons}>
          <HomepageActions />
        </div>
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
          <PersonaSection />
          <FinalCTA />
        </main>
        <HostedPromptfooSetup dialog={setupDialog} />
      </Layout>
    </OpenHostedSetup.Provider>
  );
}
