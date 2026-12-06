import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import BiotechIcon from '@mui/icons-material/Biotech';
import GitHubIcon from '@mui/icons-material/GitHub';
import VolumeOffIcon from '@mui/icons-material/VolumeOff';
import { BenefitItem } from '@site/src/components/BenefitItem';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import ProofBannerSection from '../../components/CodeScanProofBanner';
import VulnerabilityTypesSection from '../../components/CodeScanVulnerabilities';
import LogoContainer from '../../components/LogoContainer';
import styles from '../landing-page.module.css';

function HeroSection() {
  return (
    <section className={styles.heroSection}>
      <div className="container">
        <img
          src="/img/docs/code-scanning/github.png"
          alt="GitHub PR with security findings"
          className={clsx(styles.heroImage, styles.heroImageGitHubScanner)}
        />
        <div className={styles.logoSection}>
          Promptfoo is trusted by teams at...
          <LogoContainer className={styles.heroLogos} noBackground noBorder />
        </div>
      </div>
    </section>
  );
}

function GitHubActionHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>Security scanning for LLM apps</h1>
          <p className={styles.heroSubtitle}>
            Review potential security issues in AI application code during pull request review.
          </p>
          <p>
            The hosted scanner can request files from the checked-out repository, beyond the changed
            lines. Review repository access before installing the app, and keep credentials and
            unrelated private files out of the checkout used by a manual action.
          </p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="https://github.com/apps/promptfoo-scanner"
            >
              <GitHubIcon />
              Install Scanner App
            </Link>
            <Link
              className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
              to="/docs/code-scanning/github-action/"
            >
              View Docs
            </Link>
          </div>
        </div>
      </div>
      <HeroSection />
    </header>
  );
}

function BenefitsSection() {
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>Built for developers</div>
        <h2 className={styles.sectionTitle}>Real security that fits your workflow</h2>
        <p className={styles.sectionSubtitle}>
          Investigate scanner findings alongside code changes.
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem
            styles={styles}
            icon={<BiotechIcon className={styles.benefitIcon} />}
            title="Deep tracing"
          >
            The scanner can inspect related repository files to investigate model inputs, outputs,
            and tool capabilities. The Action's generated configuration enables repository
            exploration by default. A trusted custom <code>config-path</code> file with{' '}
            <code>diffsOnly: true</code>, or a direct CLI run with <code>--diffs-only</code>, skips
            the filesystem bridge. The diff and repository metadata still go to the scanning
            service.
          </BenefitItem>
          <BenefitItem
            styles={styles}
            icon={<VolumeOffIcon className={styles.benefitIcon} />}
            title="Review findings"
          >
            Configure severity thresholds and custom instructions. Review findings for false
            positives, and use other tests to check risks the scanner may miss.
          </BenefitItem>
          <BenefitItem
            styles={styles}
            icon={<AutoFixHighIcon className={styles.benefitIcon} />}
            title="Fix suggestions"
          >
            Findings can include suggested remediation or a prompt for further investigation. Review
            changes before applying them.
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
        <h2 className={styles.finalCTATitle}>Start scanning PRs right now</h2>
        <p className={styles.finalCTASubtitle}>
          The Scanner App requires repository access and setup in GitHub. The manual GitHub Action
          uses a Promptfoo Cloud account and API key; see the docs for its permissions and setup.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link
            className={clsx('button button--primary button--lg', styles.buttonPrimary)}
            to="https://github.com/apps/promptfoo-scanner"
          >
            <GitHubIcon />
            Install Scanner App
          </Link>
          <Link
            className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
            to="/docs/code-scanning/github-action/"
          >
            Read the Docs
          </Link>
        </div>
      </div>
    </section>
  );
}

export default function GitHubAction(): React.ReactElement {
  return (
    <Layout
      title="GitHub Action for LLM Security Scanning"
      description="Review potential AI application security issues from GitHub pull requests using the Scanner App or manual GitHub Action."
    >
      <Head>
        <meta
          property="og:image"
          content="https://www.promptfoo.dev/img/docs/code-scanning/github.png"
        />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <GitHubActionHeader />
        <main className={styles.mainContent}>
          <VulnerabilityTypesSection
            eyebrow="LLM-specific vulnerabilities"
            title="Investigate AI-specific findings"
          >
            Investigate security risks in code that handles model inputs, outputs, and tools.
          </VulnerabilityTypesSection>
          <ProofBannerSection />
          <BenefitsSection />
          <CallToActionSection />
        </main>
      </div>
    </Layout>
  );
}
