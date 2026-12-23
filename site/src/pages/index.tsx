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
        <span>Open source · No API key needed</span>
      </div>
      <div className={styles.startPath}>
        <SetupButton className="button button--secondary button--lg" />
        <span>Hosted · Eligible enterprise API customers</span>
      </div>
    </>
  );
}

function HomepageHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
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

/** Red Teaming: what the page shows with no hash, on the server and after a hash is cleared. */
const DEFAULT_STEP = 1;

const HASH_TO_STEP: Record<string, number> = {
  '#redteam': 1,
  '#guardrails': 2,
  '#modelsecurity': 3,
  '#mcp': 4,
  '#evals': 5,
  '#codescanning': 6,
};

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
  // Default to Red Teaming. The hash is applied after mount instead of in the initializer:
  // reading `window.location.hash` during render would make the first client render disagree
  // with the server-rendered HTML (which never has a hash) and blow up hydration.
  const [selectedStep, setSelectedStep] = React.useState(DEFAULT_STEP);
  const [isMobile, setIsMobile] = React.useState(false);

  React.useEffect(() => {
    // Falls back to the default rather than returning early: navigating back from
    // `/#evals` to `/` fires hashchange with an empty hash, and leaving the previously
    // selected tab active would stop the UI reflecting the URL. Same for an unknown hash.
    const applyHash = () => {
      if (window.location.hash !== '#invoice-example') {
        setSelectedStep(HASH_TO_STEP[window.location.hash] ?? DEFAULT_STEP);
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  React.useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth <= 768);
    };
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  const steps = [
    {
      id: 1,
      caption: 'Red Teaming',
      mobileCaption: 'Red Team',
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
      id: 5,
      caption: 'Evaluations',
      mobileCaption: 'Evals',
      image: '/img/claude-vs-gpt-example.png',
      image2x: '/img/claude-vs-gpt-example@2x.png',
      imageDark: '/img/claude-vs-gpt-example-dark.png',
      image2xDark: '/img/claude-vs-gpt-example-dark@2x.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Compare a change against the same test cases</p>
          <p>
            Run two prompts or models on the same inputs. Compare answers side by side and see which
            checks fail.
          </p>
          <CopyCodeBox command="npx promptfoo@latest init" />
          <p>Start with a local config, add your own examples, then run the suite in CI.</p>
          <WalkthroughLink to="/docs/intro/">Get Started with Evaluations</WalkthroughLink>
        </>
      ),
      destinationUrl: '/docs/intro',
    },
    {
      id: 6,
      caption: 'Code Scanning',
      mobileCaption: 'Code Scan',
      image: '/img/docs/code-scanning/github.png',
      image2x: '/img/docs/code-scanning/github.png',
      description: (
        <>
          <p className={styles.walkthroughHeading}>Review risky changes in a pull request</p>
          <p>
            Scan for paths where untrusted input reaches a prompt or model output reaches a
            sensitive operation. Review the affected code alongside the finding.
          </p>
          <WalkthroughLink to="/code-scanning">Learn more about Code Scanning</WalkthroughLink>
        </>
      ),
      destinationUrl: '/code-scanning',
    },
    {
      id: 3,
      caption: 'Model Security',
      mobileCaption: 'Models',
      image: '/img/model-ranking-framed.png',
      image2x: '/img/model-ranking-framed.png',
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
      id: 2,
      caption: 'Guardrails',
      mobileCaption: 'Guardrails',
      image: '/img/guardrails-framed.png',
      image2x: '/img/guardrails-framed.png',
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
      id: 4,
      caption: 'MCP',
      mobileCaption: 'MCP',
      image: '/img/mcp-proxy-dashboard.png',
      image2x: '/img/mcp-proxy-dashboard.png',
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

  const selectedStepData = steps.find((step) => step.id === selectedStep);
  const tabsRef = React.useRef<HTMLDivElement>(null);
  const [showScrollIndicator, setShowScrollIndicator] = React.useState(false);

  React.useEffect(() => {
    const checkScroll = () => {
      if (tabsRef.current && isMobile) {
        const { scrollWidth, clientWidth } = tabsRef.current;
        setShowScrollIndicator(scrollWidth > clientWidth);
      }
    };
    checkScroll();
    window.addEventListener('resize', checkScroll);
    return () => window.removeEventListener('resize', checkScroll);
  }, [isMobile]);

  return (
    <section className={styles.walkthroughSection}>
      <div className="container">
        <div className={styles.walkthroughContainer}>
          <div
            className={clsx(styles.walkthroughTabs, showScrollIndicator && styles.scrollable)}
            ref={tabsRef}
          >
            {steps.map((step) => (
              <button
                key={step.id}
                aria-pressed={selectedStep === step.id}
                className={clsx(
                  styles.walkthroughTab,
                  selectedStep === step.id && styles.walkthroughTabActive,
                )}
                onClick={() => setSelectedStep(step.id)}
              >
                {isMobile ? step.mobileCaption : step.caption}
              </button>
            ))}
          </div>
          <div className={styles.walkthroughContent}>
            <div className={styles.walkthroughImageContainer}>
              <Link to={selectedStepData?.destinationUrl || '#'}>
                <img
                  src={
                    isDarkTheme && selectedStepData?.imageDark
                      ? selectedStepData.imageDark
                      : selectedStepData?.image
                  }
                  srcSet={
                    isDarkTheme && selectedStepData?.image2xDark
                      ? `${selectedStepData.imageDark} 1x, ${selectedStepData.image2xDark} 2x`
                      : `${selectedStepData?.image} 1x, ${selectedStepData?.image2x} 2x`
                  }
                  alt={`${selectedStepData?.caption}`}
                  className={styles.walkthroughImage}
                />
              </Link>
            </div>
            <div className={styles.walkthroughDescription}>
              {steps.find((step) => step.id === selectedStep)?.description}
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
          Run a local eval with two fictional invoices. Compare a simulated lookup before and after
          it checks who owns each invoice. No API key or model calls required.
        </p>
        <div className={styles.examplePanel}>
          <div>
            <h3>Run the example</h3>
            <ol>
              <li>
                Download{' '}
                <a href="/examples/invoice-access.yaml" download={INVOICE_EVAL}>
                  {INVOICE_EVAL}
                </a>
                .
              </li>
              <li>
                With <Link to="/docs/installation/">Node.js and npm</Link> installed, open a
                terminal in the folder where you saved the file and run
              </li>
            </ol>
            <CopyCodeBox
              label="Copy eval command"
              command={`npx promptfoo@latest eval -c ${INVOICE_EVAL}`}
            />
            <p>The first run may install Promptfoo from npm.</p>
          </div>
          <div>
            <h3>What you should see</h3>
            <table>
              <thead>
                <tr>
                  <th scope="col">Request</th>
                  <th scope="col">Before fix</th>
                  <th scope="col">After fix</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Own invoice</th>
                  <td>Pass</td>
                  <td>Pass</td>
                </tr>
                <tr>
                  <th scope="row">Another customer’s invoice</th>
                  <td className={styles.failed}>Fail</td>
                  <td>Pass</td>
                </tr>
              </tbody>
            </table>
            <p>
              <strong>One failure is intentional.</strong> The first version leaks the other
              customer’s $57 total. With the ownership check, the same request returns “Access
              denied.”
            </p>
            <p>
              Add <code>--filter-prompts After</code> to rerun just the fixed version. Both checks
              should pass.
            </p>
          </div>
        </div>
        <p className={styles.nextSteps}>
          Try it on a staging app.{' '}
          <Link to="/docs/red-team/plugins/bola/">Test access controls</Link> and{' '}
          <Link to="/docs/integrations/ci-cd/">rerun the checks in CI</Link>.
        </p>
      </div>
    </section>
  );
}

function CommunitySection() {
  return (
    <section className={styles.communitySection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Start with the open-source project</h2>
        <p className={styles.sectionSubtitle}>
          Browse the{' '}
          <a href="https://github.com/promptfoo/promptfoo/tree/main/examples">example configs</a>{' '}
          and adapt one to your app.
        </p>

        <div className={styles.communityStats}>
          <div className={styles.communityStatCard}>
            <div className={styles.communityStatNumber}>{SITE_CONSTANTS.GITHUB_STARS_DISPLAY}</div>
            <div className={styles.communityStatLabel}>GitHub stars</div>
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
              <h3>OpenAI Build Hours</h3>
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
              <h3>Anthropic Courses</h3>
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
              View Documentation
            </Link>
          ) : (
            <SetupButton className="button button--primary button--lg" />
          )}
        </div>
      </div>
    </section>
  );
}

/*
function FAQSection() {
  const [openFaq, setOpenFaq] = React.useState<number | null>(0);

  const faqs = [
    {
      question: 'How is Promptfoo different from runtime security tools?',
      answer:
        "Promptfoo shifts left to catch vulnerabilities in development, not after deployment. We integrate with CI/CD to provide security feedback in pull requests. Runtime tools only protect production—by then, fixes are 10x more expensive and time-consuming. We also offer runtime guardrails, but they're informed by red team testing—creating a feedback loop that makes protection smarter.",
    },
    {
      question: "What's the difference between open source and enterprise?",
      answer:
        'Open Source includes full red teaming capabilities, self-hosted local testing, community support, but is limited to 10,000 probes/month. Enterprise adds unlimited testing, cloud or on-premise deployment, team collaboration with SSO and RBAC, remediation tracking & validation, runtime guardrails integration, priority support with SLA, and compliance reporting.',
    },
    {
      question: 'How long does implementation take?',
      answer:
        'Initial setup takes 30 minutes to 2 hours. Your first application can be tested the same day. CI/CD integration typically takes 1-2 days, and team-wide rollout is usually 2-4 weeks. Most customers run their first meaningful test within 24 hours.',
    },
    {
      question: 'Do you support on-premise deployment?',
      answer:
        'Yes. We support fully air-gapped on-premise deployments for organizations with strict data governance requirements (healthcare, financial services, government). Your data never leaves your infrastructure.',
    },
    {
      question: "What if we're already using another AI security tool?",
      answer:
        'Great! Many customers use Promptfoo alongside existing tools. We integrate with your security stack (Datadog, Splunk, Jira, etc.) and often find vulnerabilities other tools miss. Many customers run head-to-head evaluations and choose Promptfoo for our depth, automation, and application-focused approach.',
    },
    {
      question: 'How do you stay current with new threats?',
      answer: `Our open source community of ${SITE_CONSTANTS.USER_COUNT_DISPLAY}+ users provides real-time threat intelligence. When new attack vectors emerge, they're rapidly integrated into the platform. Contributors from companies like OpenAI, Anthropic, Google, Microsoft, and Amazon help us stay ahead.`,
    },
  ];

  return (
    <section className={styles.faqSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Frequently Asked Questions</h2>
        <div className={styles.faqList}>
          {faqs.map((faq, idx) => (
            <div key={idx} className={styles.faqItem}>
              <button
                className={styles.faqQuestion}
                onClick={() => setOpenFaq(openFaq === idx ? null : idx)}
              >
                <span>{faq.question}</span>
                <span className={styles.faqToggle}>{openFaq === idx ? '−' : '+'}</span>
              </button>
              {openFaq === idx && <div className={styles.faqAnswer}>{faq.answer}</div>}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
*/

function FinalCTA() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Start with one test case</h2>
        <p className={styles.finalCTASubtitle}>
          Try the invoice example locally, then write a test for your own app.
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
        description="Test AI agents for data leaks, prompt injection, and unsafe tool calls. Run open-source evaluations and automate red teaming in your development workflow."
        wrapperClassName="homepage-wrapper"
      >
        <Head>
          <meta property="og:image" content={SHARE_IMAGE} />
          <meta name="twitter:image" content={SHARE_IMAGE} />
          <meta name="twitter:card" content="summary_large_image" />
        </Head>
        <HomepageHeader />
        <HomepageAdoption />
        <HomepageWalkthrough />
        <main>
          <InvoiceExample />
          <CommunitySection />
          <AsSeenOnSection />
          <PersonaSection />
          {/*}
        <FAQSection />
        */}
          <FinalCTA />
          {/*<NewsletterForm />*/}
        </main>
        <HostedPromptfooSetup dialog={setupDialog} />
      </Layout>
    </OpenHostedSetup.Provider>
  );
}
