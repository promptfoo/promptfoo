import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import CodeIcon from '@mui/icons-material/Code';
import GitHubIcon from '@mui/icons-material/GitHub';
import IntegrationInstructionsIcon from '@mui/icons-material/IntegrationInstructions';
import SearchIcon from '@mui/icons-material/Search';
import SecurityIcon from '@mui/icons-material/Security';
import TerminalIcon from '@mui/icons-material/Terminal';
import { BenefitItem } from '@site/src/components/BenefitItem';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import ProofBannerSection from '../components/CodeScanProofBanner';
import VulnerabilityTypesSection from '../components/CodeScanVulnerabilities';
import LogoContainer from '../components/LogoContainer';
import styles from './landing-page.module.css';

function HeroSection() {
  return (
    <section className={styles.heroSection}>
      <div className="container">
        <img
          src="/img/code-scanning-hero.svg"
          alt="LLM Security Code Scanning"
          className={styles.heroImage}
        />
        <div className={styles.logoSection}>
          Promptfoo is trusted by teams at...
          <LogoContainer className={styles.heroLogos} noBackground noBorder />
        </div>
      </div>
    </section>
  );
}

function CodeScanningHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>Secure AI code in development</h1>
          <p className={styles.heroSubtitle}>
            Run code scans in your editor, pull requests, or CI pipeline and investigate the
            findings.
          </p>
          <p>
            In the default exploration mode, hosted scans can request files from the checked-out
            repository, including files outside a pull request diff. Direct CLI{' '}
            <code>--diffs-only</code> skips the filesystem bridge but still sends the diff and
            repository metadata. Use a clean checkout for exploration mode.
          </p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="/contact/"
            >
              Request Demo
            </Link>
          </div>
        </div>
      </div>
      <HeroSection />
    </header>
  );
}

function IntegrationOptionsSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>SHIFT-LEFT SECURITY</div>
        <h2 className={styles.sectionTitle}>Coverage across your development workflow</h2>
        <p className={styles.sectionSubtitle}>
          Choose where to run scans and how your team reviews the results.
        </p>

        <div className={styles.securityFlowContainer}>
          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <CodeIcon fontSize="large" />
            </div>
            <h3>IDE Integration</h3>
            <p>Review findings in the editor</p>
            <ul>
              <li>Inline diagnostics and severity indicators</li>
              <li>Suggested changes for review</li>
              <li>AI-assisted remediation prompts</li>
              <li>On-demand scans</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <Link to="/contact/" className="button button--primary button--sm">
                Request Access
              </Link>
            </div>
          </div>

          <div className={styles.securityFlowArrow}>→</div>

          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <GitHubIcon fontSize="large" />
            </div>
            <h3>Pull Request Review</h3>
            <p>Run a scan during pull request review</p>
            <ul>
              <li>Findings posted as PR comments</li>
              <li>Suggested fixes inline</li>
              <li>Configurable severity thresholds</li>
              <li>GitHub integration</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <Link
                to="/code-scanning/github-action/"
                className="button button--primary button--sm"
                target="_blank"
              >
                Learn More
              </Link>
            </div>
          </div>

          <div className={styles.securityFlowArrow}>→</div>

          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <TerminalIcon fontSize="large" />
            </div>
            <h3>CI/CD Pipeline</h3>
            <p>Run the CLI from a build pipeline</p>
            <ul>
              <li>Jenkins, GitLab, CircleCI, and more</li>
              <li>JSON output for automation</li>
              <li>Configurable severity thresholds</li>
              <li>Configure a build failure threshold</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <Link to="/docs/code-scanning/cli/" className="button button--secondary button--sm">
                CLI Documentation
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function SeeItInActionSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>SEE IT IN ACTION</div>
        <h2 className={styles.sectionTitle}>Security feedback where developers work</h2>
        <p className={styles.sectionSubtitle}>
          The scanner can inspect related repository files and report potential security issues with
          context for investigation.
        </p>

        <div className={styles.showcaseRow}>
          <div className={styles.showcaseText}>
            <h3>Real-time IDE scanning</h3>
            <p>
              Review diagnostics, severity indicators, and suggested changes in the editor. Confirm
              each finding against the application before applying a fix.
            </p>
          </div>
          <div className={styles.showcaseImage}>
            <img
              loading="lazy"
              src="/img/docs/code-scanning/vscode-extension.png"
              alt="VS Code extension showing inline security diagnostics"
            />
          </div>
        </div>

        <div className={clsx(styles.showcaseRow, styles.showcaseRowReverse)}>
          <div className={styles.showcaseText}>
            <h3>Automated PR review</h3>
            <p>
              Post findings to pull requests and configure severity thresholds for your workflow.
              Blocking a merge also depends on the repository's branch protection settings.
            </p>
          </div>
          <div className={styles.showcaseImage}>
            <img
              loading="lazy"
              src="/img/docs/code-scanning/github.png"
              alt="GitHub PR with security findings posted as review comments"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function BenefitsSection() {
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>WHY CODE SCANNING</div>
        <h2 className={styles.sectionTitle}>Security that scales with AI adoption</h2>
        <p className={styles.sectionSubtitle}>
          Use the findings to guide a focused review of AI-specific code paths.
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem
            styles={styles}
            icon={<SearchIcon className={styles.benefitIcon} />}
            title="Deep data flow analysis"
          >
            Inspect how user inputs reach model prompts and related code across files.
          </BenefitItem>
          <BenefitItem
            styles={styles}
            icon={<SecurityIcon className={styles.benefitIcon} />}
            title="LLM-specific detection"
          >
            Look for risks such as prompt injection and sensitive-data exposure. A scan can miss
            issues or report false positives.
          </BenefitItem>
          <BenefitItem
            styles={styles}
            icon={<IntegrationInstructionsIcon className={styles.benefitIcon} />}
            title="Embedded in developer workflow"
          >
            Review findings and proposed remediation in your editor or pull request.
          </BenefitItem>
          <BenefitItem
            styles={styles}
            icon={<CodeIcon className={styles.benefitIcon} />}
            title="Run scans during development"
          >
            Run scans in the editor, in pull requests, or from CI. Combine them with application
            tests and manual review.
          </BenefitItem>
        </div>
      </div>
    </section>
  );
}

function CallToActionSection() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Secure AI development from day one</h2>
        <p className={styles.finalCTASubtitle}>
          Ask about the editor, pull request, and CLI integrations.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
        </div>
      </div>
    </section>
  );
}

export default function CodeScanning(): React.ReactElement {
  return (
    <Layout
      title="Code Scanning for LLM Security"
      description="Review AI application code for potential security issues in editors, pull requests, and CI pipelines."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/code-scanning.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <CodeScanningHeader />
        <main className={styles.mainContent}>
          <IntegrationOptionsSection />
          <SeeItInActionSection />
          <VulnerabilityTypesSection
            eyebrow="LLM-SPECIFIC DETECTION"
            title="Investigate AI-specific findings"
          >
            Investigate potential issues in code that uses models, tools, and application data.
          </VulnerabilityTypesSection>
          <ProofBannerSection />
          <BenefitsSection />
          <CallToActionSection />
        </main>
      </div>
    </Layout>
  );
}
