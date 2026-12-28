import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { useColorMode } from '@docusaurus/theme-common';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import BusinessCenterIcon from '@mui/icons-material/BusinessCenter';
import CheckIcon from '@mui/icons-material/Check';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DashboardIcon from '@mui/icons-material/Dashboard';
import FlightIcon from '@mui/icons-material/Flight';
import HealthAndSafetyIcon from '@mui/icons-material/HealthAndSafety';
import IntegrationInstructionsIcon from '@mui/icons-material/IntegrationInstructions';
import PsychologyIcon from '@mui/icons-material/Psychology';
import RouterIcon from '@mui/icons-material/Router';
import ShieldIcon from '@mui/icons-material/Shield';
import SignalCellularAltIcon from '@mui/icons-material/SignalCellularAlt';
import StorefrontIcon from '@mui/icons-material/Storefront';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import AnimatedCounter from '../components/AnimatedCounter';
import { SITE_CONSTANTS } from '../constants';
import styles from './index.module.css';

function HomepageHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>Ship agents, not vulnerabilities</h1>
          <p className={styles.heroSubtitle}>
            Evaluate model responses and test AI applications for potential security issues.
          </p>
          <div className={styles.heroButtons}>
            <Link className="button button--primary button--lg" to="/contact/">
              Book a Demo
            </Link>
            <Link
              className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
              to="/docs/intro/"
            >
              Try Open Source
            </Link>
          </div>
        </div>
      </div>
    </header>
  );
}

function TrustBar() {
  const marqueeItems = [
    { text: 'Retail', icon: <StorefrontIcon /> },
    { text: 'Wireless networks', icon: <SignalCellularAltIcon /> },
    { text: 'Consulting', icon: <BusinessCenterIcon /> },
    { text: 'Legal and tax', icon: <AccountBalanceIcon /> },
    { text: 'Healthcare', icon: <HealthAndSafetyIcon /> },
    { text: 'Telecommunications', icon: <RouterIcon /> },
    { text: 'Model development', icon: <PsychologyIcon /> },
    { text: 'Insurance', icon: <ShieldIcon /> },
    { text: 'Enterprise software', icon: <DashboardIcon /> },
    { text: 'Travel', icon: <FlightIcon /> },
  ];

  return (
    <section className={styles.trustBar}>
      <div className="container">
        <div className={styles.marquee} role="region" aria-label="Industries">
          <div className={styles.marqueeTrack}>
            {[...marqueeItems, ...marqueeItems].map((item, idx) => (
              <span
                key={idx}
                aria-hidden={idx >= marqueeItems.length}
                className={styles.marqueeItem}
              >
                <span className={styles.marqueeIcon}>{item.icon}</span>
                <span className={styles.marqueeText}>{item.text}</span>
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function BridgeSection() {
  return (
    <section className={styles.bridgeSection}>
      <div className="container">
        <div className={styles.bridgeStatement}>
          Evaluate configured AI applications, inspect the results, and retest after a change.
        </div>
      </div>
    </section>
  );
}

function CopyCodeBox({ command }: { command: string }) {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <pre className={styles.codeBox} onClick={handleCopy} style={{ cursor: 'pointer' }}>
      <code>{command}</code>
      <span className={styles.copyButton}>
        {copied ? <CheckIcon fontSize="small" /> : <ContentCopyIcon fontSize="small" />}
      </span>
    </pre>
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
      setSelectedStep(HASH_TO_STEP[window.location.hash] ?? DEFAULT_STEP);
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
          <p className={styles.walkthroughHeading}>Automated red teaming for agents & RAGs</p>
          <p>Promptfoo simulates real users to uncover application-specific vulnerabilities:</p>
          <CopyCodeBox command="npx promptfoo@latest redteam setup" />
          <p>Custom attacks generated for your target:</p>
          <ul>
            <li>Direct and indirect prompt injections</li>
            <li>Jailbreaks tailored to your guardrails</li>
            <li>Data and PII leaks</li>
            <li>Business rule violations</li>
            <li>Insecure tool use in agents</li>
            <li>Toxic content generation</li>
            <li>
              And <Link to="/docs/red-team/llm-vulnerability-types/">much more</Link>
            </li>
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
          <p className={styles.walkthroughHeading}>Build reliable prompts, RAGs, and agents</p>
          <p>Initialize an eval for your models, prompts, or tools:</p>
          <CopyCodeBox command="npx promptfoo@latest init" />
          <p>
            The CLI runs locally. The command may download Promptfoo from the package registry;
            configured targets, model graders, and hosted services can receive test inputs or
            responses. Review those destinations and sharing settings before using private data.
          </p>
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
          <p className={styles.walkthroughHeading}>Find AI vulnerabilities before they're merged</p>
          <p>Run code scans to investigate potential issues in AI application code:</p>
          <ul>
            <li>
              <strong>IDE:</strong> Review diagnostics and proposed changes
            </li>
            <li>
              <strong>PR Review:</strong> Automated findings in pull requests
            </li>
            <li>
              <strong>CI/CD:</strong> Run the scanner CLI from a pipeline
            </li>
          </ul>
          <p>
            Default hosted scans can request repository files beyond a pull request diff; use a
            clean checkout. Direct CLI <code>--diffs-only</code> skips the filesystem bridge but
            still sends the diff and repository metadata.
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
          <p className={styles.walkthroughHeading}>Model file and behavioral checks</p>
          <p>Investigate model files and behavior using separate checks:</p>
          <ul>
            <li>Scan supported model files for suspicious patterns</li>
            <li>Run adversarial tests against configured models</li>
            <li>Compare security across models and versions</li>
            <li>Map selected test results to OWASP, NIST, or EU AI Act categories</li>
          </ul>
          <p>
            Works with open-weight models (PyTorch, TensorFlow, ONNX) and proprietary foundation
            models (OpenAI, Anthropic, etc.)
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
          <p className={styles.walkthroughHeading}>Test and refine guardrail policies</p>
          <p>Use red team findings to inform guardrail policies and test changes:</p>
          <ul>
            <li>Review failures from configured tests</li>
            <li>Configure policies for your application</li>
            <li>Retest after changing a policy</li>
          </ul>
          <p>
            A guardrail decision applies only where your application calls and enforces it. Check
            the input destination, failure behavior, and logging policy for your deployment.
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
          <p className={styles.walkthroughHeading}>
            Enterprise MCP proxy for secure AI tool integration
          </p>
          <p>Control and monitor MCP servers in your organization:</p>
          <ul>
            <li>Whitelist approved MCP servers for enterprise use</li>
            <li>Grant access to approved MCP servers to your applications and users</li>
            <li>Monitor routed MCP traffic for configured policy signals</li>
            <li>Review access to untrusted MCP servers</li>
          </ul>
          <p>
            The proxy governs traffic routed through it. Approving a server does not verify its
            implementation or cover clients that bypass the proxy.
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

function SolutionSection() {
  return (
    <section id="solution" className={styles.solutionSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>
          AI security testing built into
          <br />
          your development workflow
        </h2>
        <p className={styles.sectionSubtitle}>
          From integration to remediation, Promptfoo meets you wherever you're building.
        </p>

        <div className={styles.solutionGrid}>
          <div className={styles.solutionCard}>
            <div className={styles.solutionNumber}>1</div>
            <h3 className={styles.solutionTitle}>
              <IntegrationInstructionsIcon className={styles.solutionIcon} />
              Connect
            </h3>
            <h4>Integrate Anywhere</h4>
            <p>Connect to your AI apps, agents, and workflows.</p>
            <ul className={styles.solutionList}>
              <li>CI/CD pipelines</li>
              <li>GitHub, GitLab, Jenkins, and more</li>
              <li>MCP and Agent frameworks</li>
              <li>On-premise or cloud</li>
            </ul>
            <Link to="/docs/category/integrations/" className={styles.solutionLink}>
              Learn about integrations →
            </Link>
          </div>

          <div className={styles.solutionCard}>
            <div className={styles.solutionNumber}>2</div>
            <h3 className={styles.solutionTitle}>
              <AutoFixHighIcon className={styles.solutionIcon} />
              Attack
            </h3>
            <h4>Choose test cases</h4>
            <p>Select attack categories and strategies for the target you configure.</p>
            <ul className={styles.solutionList}>
              <li>Use supported plugins and strategies</li>
              <li>Run reviewed, trusted evaluation cases</li>
              <li>Customize attack flows to your business</li>
            </ul>
            <Link to="/red-teaming/" className={styles.solutionLink}>
              Explore red teaming →
            </Link>
          </div>

          <div className={styles.solutionCard}>
            <div className={styles.solutionNumber}>3</div>
            <h3 className={styles.solutionTitle}>
              <CheckCircleIcon className={styles.solutionIcon} />
              Fix
            </h3>
            <h4>Close the Loop</h4>
            <p>Get remediation guidance directly in pull requests and developer workflows.</p>
            <ul className={styles.solutionList}>
              <li>Security findings in PRs</li>
              <li>Actionable remediation steps</li>
              <li>Track fixes across teams</li>
              <li>Retest after changes</li>
            </ul>
            <Link to="/docs/enterprise/remediation-reports/" className={styles.solutionLink}>
              Learn more about remediation →
            </Link>
          </div>
        </div>

        {/*
        <div className={styles.featureHighlight}>
          <h3>💡 What Makes Promptfoo Different</h3>
          <p>
            Unlike runtime-only solutions that only catch issues in production, or manual testing
            that can't scale, Promptfoo embeds security testing into your development process—where
            fixes are 10x faster and cheaper.
          </p>
          <blockquote className={styles.testimonialQuote}>
            "We evaluated three solutions. Only Promptfoo could handle our scale, complexity, and
            integrate with our developer workflows without slowing them down."
            <cite>— Director of Product Security, Fortune 100 Financial Services Company</cite>
          </blockquote>
        </div>
        */}
      </div>
    </section>
  );
}

function CommunitySection() {
  return (
    <section className={styles.communitySection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>AI security community</h2>
        <p className={styles.sectionSubtitle}>
          The open-source project publishes its code, issues, and examples. The counts below come
          from GitHub and npm when available; if a refresh fails, an older figure may appear.
        </p>

        <div className={styles.communityStats}>
          <div className={styles.communityStatCard}>
            <span className={styles.communityStatNumber}>
              {SITE_CONSTANTS.GITHUB_STARS_DISPLAY}
            </span>
            <div className={styles.communityStatLabel}>GitHub stars</div>
            <p>Approximate repository stargazers</p>
          </div>
          <div className={styles.communityStatCard}>
            <AnimatedCounter
              className={styles.communityStatNumber}
              target={String(SITE_CONSTANTS.CONTRIBUTOR_COUNT)}
            />
            <div className={styles.communityStatLabel}>Contributors</div>
            <p>Project contributors</p>
          </div>
          <div className={styles.communityStatCard}>
            <AnimatedCounter
              className={styles.communityStatNumber}
              target={SITE_CONSTANTS.WEEKLY_DOWNLOADS_DISPLAY}
            />
            <div className={styles.communityStatLabel}>Weekly npm downloads</div>
            <p>Rounded downloads, not active deployments</p>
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
        <h2 className={styles.sectionTitle}>Trusted by AI Leaders</h2>
        <p className={styles.sectionSubtitle}>
          See how teams at OpenAI and Anthropic use Promptfoo to build better AI applications.
        </p>
        <div className={styles.asSeenOnGrid}>
          <a
            href="https://vimeo.com/1023317525/be082a1029"
            target="_blank"
            rel="noopener noreferrer"
            className={styles.asSeenOnCard}
          >
            <div className={styles.asSeenOnContent}>
              <h3>
                <img
                  src="/img/brands/openai-logo.svg"
                  alt="OpenAI"
                  className={styles.asSeenOnLogoInline}
                />
                Build Hours
              </h3>
              <p>
                "Promptfoo is really powerful because you can iterate on prompts, configure tests in
                YAML, and view everything locally... it's faster and more straightforward"
              </p>
              <span className={styles.watchNow}>Watch the Video →</span>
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
                <img
                  src="/img/brands/anthropic-logo.svg"
                  alt="Anthropic"
                  className={styles.asSeenOnLogoInline}
                  style={{ maxWidth: 175 }}
                />
                Courses
              </h3>
              <p>
                "Promptfoo offers a streamlined, out-of-the-box solution that can significantly
                reduce the time and effort required for comprehensive prompt testing."
              </p>
              <span className={styles.watchNow}>See the Course →</span>
            </div>
          </a>
        </div>
      </div>
    </section>
  );
}

const personaTabs = [
  { id: 'ciso', title: 'For CISOs', subtitle: 'Strategy & Risk' },
  { id: 'director', title: 'For Security Directors', subtitle: 'Depth & Automation' },
  { id: 'developer', title: 'For Developers', subtitle: 'Speed & Enablement' },
] as const;

function PersonaSection() {
  const [activePersona, setActivePersona] =
    React.useState<(typeof personaTabs)[number]['id']>('director');

  const personas = {
    ciso: {
      title: 'For CISOs & Security Leadership',
      subtitle: 'Strategy & Risk Management',
      description: 'Review test results and track security work across configured AI applications.',
      benefits: [
        {
          title: 'Test scope',
          description: 'See which applications, risk categories, and cases your team has tested.',
        },
        {
          title: 'Reporting',
          description:
            'Review recorded findings and selected framework mappings. These are not compliance determinations.',
        },
        {
          title: 'Repeatable checks',
          description: 'Run trusted cases again after an application or policy changes.',
        },
        {
          title: 'Review decisions',
          description:
            'Use findings alongside manual review and application evidence when deciding what to release.',
        },
      ],
      cta: { text: 'Schedule Demo', link: '/contact/' },
    },
    director: {
      title: 'For Security Directors',
      subtitle: 'Depth & Automation',
      description: 'Configure targeted tests, investigate failures, and track follow-up work.',
      benefits: [
        {
          title: 'Target configuration',
          description:
            'Choose the application endpoint and describe the behavior you want to check.',
        },
        {
          title: 'Application testing',
          description:
            'Select relevant cases for the model, retrieval path, or agent interface under test.',
        },
        {
          title: 'CI checks',
          description:
            'Run trusted evaluations in a pipeline and inspect failed or incomplete results.',
        },
        {
          title: 'Case generation',
          description:
            'Use selected plugins and strategies to generate cases, then review their scope and destinations.',
        },
      ],
      cta: { text: 'Schedule Demo', link: '/contact/' },
    },
    developer: {
      title: 'For Developers & AI Engineers',
      subtitle: 'Speed & Enablement',
      description:
        'Define evaluations in configuration files and inspect the results during development.',
      benefits: [
        {
          title: 'Security feedback in your pull requests',
          description: 'Run checks in CI and review the findings before merging.',
        },
        {
          title: 'Visual config + code flexibility',
          description:
            'Use YAML configuration, the web viewer, or supported Python and JavaScript integrations.',
        },
        {
          title: 'Built on open source',
          description: 'Inspect the CLI source and contribute fixes or examples.',
        },
        {
          title: 'Incremental checks',
          description:
            'Choose a small set of trusted cases for local development; configured services may still receive data.',
        },
      ],
      cta: { text: 'View Documentation', link: '/docs/intro/' },
    },
  };

  const currentPersona = personas[activePersona];

  return (
    <section className={styles.personaSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Security that works for everyone</h2>
        <p className={styles.sectionSubtitle}>
          Whether you're building AI security strategy or writing code, Promptfoo meets you where
          you are.
        </p>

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
          <p className={styles.personaSubtitle}>{currentPersona.subtitle}</p>
          <p className={styles.personaDescription}>{currentPersona.description}</p>

          <h4>What You Get:</h4>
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

          <Link to={currentPersona.cta.link} className="button button--primary button--lg">
            {currentPersona.cta.text}
          </Link>
        </div>
      </div>
    </section>
  );
}

function FinalCTA() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Ship Secure, Stay Secure</h2>
        <p className={styles.finalCTASubtitle}>
          Evaluate model responses, investigate adversarial test results, and review findings with
          your team.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
          <Link
            className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
            to="/docs/intro/"
          >
            Try Open Source
          </Link>
        </div>
        <div className={styles.finalCTATrust}>
          <p>Open-source CLI • Configurable targets • Team workflows</p>
        </div>
      </div>
    </section>
  );
}

export default function Home(): React.ReactElement {
  return (
    <Layout
      title="Build Secure AI Applications"
      description="Evaluate model responses and run security tests against configured AI applications."
      wrapperClassName="homepage-wrapper"
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <HomepageHeader />
      <TrustBar />
      <BridgeSection />
      <HomepageWalkthrough />
      <main>
        <SolutionSection />
        <CommunitySection />
        <AsSeenOnSection />
        <PersonaSection />
        {/*}
        <FAQSection />
        */}
        <FinalCTA />
        {/*<NewsletterForm />*/}
      </main>
    </Layout>
  );
}
