import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import BiotechIcon from '@mui/icons-material/Biotech';
import GitHubIcon from '@mui/icons-material/GitHub';
import VolumeOffIcon from '@mui/icons-material/VolumeOff';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import ProofBannerSection from '../../components/CodeScanProofBanner';
import VulnerabilityTypesSection from '../../components/CodeScanVulnerabilities';
import { ScannerHeader } from '../../components/ScannerHeader';
import { BenefitItem } from '../../components/SolutionCards';
import { Benefits, FinalCTA } from '../../components/SolutionSections';
import styles from '../landing-page.module.css';

function ScannerActions({ docsLabel }: { docsLabel: string }) {
  return (
    <>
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
        {docsLabel}
      </Link>
    </>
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
        <ScannerHeader
          title="Security scanning for LLM apps"
          subtitle="Investigate potential issues in pull requests. Hosted scans can send code and repository context to Promptfoo."
          src="/img/docs/code-scanning/github.png"
          alt="GitHub PR with security findings"
          imageClassName={styles.heroImageGitHubScanner}
        >
          <ScannerActions docsLabel="View Docs" />
        </ScannerHeader>
        <main className={styles.mainContent}>
          <VulnerabilityTypesSection title="Investigate AI-specific findings">
            Investigate security risks in code that handles model inputs, outputs, and tools.
          </VulnerabilityTypesSection>
          <ProofBannerSection />
          <Benefits
            title="Real security that fits your workflow"
            subtitle="Investigate scanner findings alongside code changes."
          >
            <BenefitItem icon={BiotechIcon} title="Deep tracing">
              The scanner can inspect related repository files to trace model inputs, outputs, and
              tool capabilities.
            </BenefitItem>
            <BenefitItem icon={VolumeOffIcon} title="Configurable severity">
              Configure severity thresholds and provide instructions to focus the scan.
            </BenefitItem>
            <BenefitItem icon={AutoFixHighIcon} title="Fix suggestions">
              Findings can include suggested remediation or a prompt for further investigation.
              Review changes before applying them.
            </BenefitItem>
          </Benefits>
          <FinalCTA
            title="Start scanning PRs right now"
            subtitle="The Scanner App requires repository access and setup in GitHub. The manual GitHub Action uses a Promptfoo Cloud account and API key; see the docs for its permissions and setup."
          >
            <ScannerActions docsLabel="Read the Docs" />
          </FinalCTA>
        </main>
      </div>
    </Layout>
  );
}
