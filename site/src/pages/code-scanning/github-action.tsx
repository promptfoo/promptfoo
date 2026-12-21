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
        Install on GitHub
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
      description="Automatically scan pull requests for LLM vulnerabilities. Find prompt injection, PII exposure, and AI security risks before you merge."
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
          subtitle="Find AI-based vulnerabilities in pull requests before you merge."
          src="/img/docs/code-scanning/github.png"
          alt="GitHub PR with security findings"
          imageClassName={styles.heroImageGitHubScanner}
        >
          <ScannerActions docsLabel="View Docs" />
        </ScannerHeader>
        <main className={styles.mainContent}>
          <VulnerabilityTypesSection title="Catch issues that other review tools miss">
            Our scanner is laser-focused on the kinds of vulnerabilities that apps built on LLMs and
            agents are uniquely susceptible to.
          </VulnerabilityTypesSection>
          <ProofBannerSection />
          <Benefits
            title="Real security that fits your workflow"
            subtitle="Flag dangerous code without adding friction."
          >
            <BenefitItem icon={BiotechIcon} title="Deep tracing">
              Beyond the PR itself, the scanner agentically traces LLM inputs, outputs, and
              capability changes deep into the larger repository to identify subtle yet critical
              issues that human reviewers can struggle to catch.
            </BenefitItem>
            <BenefitItem icon={VolumeOffIcon} title="No noise">
              Despite the comprehensive approach, it has a high bar for reporting, avoiding false
              positives and alert fatigue. Maintainers can configure severity levels and provide
              custom instructions to tailor sensitivity to their needs.
            </BenefitItem>
            <BenefitItem icon={AutoFixHighIcon} title="Fix suggestions">
              Every finding includes a suggested remediation, as well as a prompt that can be passed
              straight to an AI coding agent to further investigate and address the issue.
            </BenefitItem>
          </Benefits>
          <FinalCTA
            title="Start scanning PRs right now"
            subtitle="No account, credit card, or API keys required."
          >
            <ScannerActions docsLabel="Read the Docs" />
          </FinalCTA>
        </main>
      </div>
    </Layout>
  );
}
