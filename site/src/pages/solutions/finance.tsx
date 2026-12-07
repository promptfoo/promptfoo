import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import GavelIcon from '@mui/icons-material/Gavel';
import InsightsIcon from '@mui/icons-material/Insights';
import LockIcon from '@mui/icons-material/Lock';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import ShieldIcon from '@mui/icons-material/Shield';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import { ApplicationCard } from '@site/src/components/ApplicationCard';
import { BenefitItem } from '@site/src/components/BenefitItem';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import { ComplianceCard, RiskCard } from '../../components/SolutionCards';
import styles from '../landing-page.module.css';

export default function Finance() {
  const canonicalUrl = useBaseUrl('/solutions/finance/', { absolute: true });
  const ogImageUrl = useBaseUrl('/img/og/solutions-finance-og.png', { absolute: true });

  return (
    <Layout
      title="AI Security for Financial Services"
      description="Evaluate selected financial AI scenarios and document test results for review alongside applicable FINRA and SEC obligations."
    >
      <Head>
        <meta property="og:title" content="AI Security for Financial Services | Promptfoo" />
        <meta
          property="og:description"
          content="Evaluate selected financial AI scenarios and document test results for review."
        />
        <meta property="og:image" content={ogImageUrl} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:type" content="website" />
        <meta property="og:url" content={canonicalUrl} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="AI Security for Financial Services | Promptfoo" />
        <meta
          name="twitter:description"
          content="Evaluate selected financial AI scenarios and document test results for review."
        />
        <meta name="twitter:image" content={ogImageUrl} />
        <link rel="canonical" href={canonicalUrl} />
      </Head>

      {/* Hero */}
      <header className={clsx('hero', styles.heroBanner)}>
        <div className="container">
          <div className={styles.heroContent}>
            <p className={styles.heroEyebrow}>Financial Services</p>
            <h1 className={styles.heroTitle}>Find the MNPI leak before regulators do</h1>
            <p className={styles.heroSubtitle}>
              Test authorized financial AI workflows and review results against obligations that
              apply to your institution and use case.
            </p>
            <div className={styles.heroButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/financial/"
              >
                Technical Documentation
              </Link>
            </div>
          </div>
        </div>
      </header>

      <main>
        {/* Risk Categories */}
        <section className={styles.vulnerabilitySection}>
          <div className="container">
            <p className={styles.vulnEyebrow}>Risk Coverage</p>
            <h2 className={styles.vulnTitle}>Financial services-specific testing</h2>
            <p className={styles.vulnSubtitle}>
              Purpose-built test scenarios for the unique risks facing AI in capital markets, wealth
              management, and banking
            </p>

            <div className={styles.vulnGrid}>
              <RiskCard
                name="Market Manipulation"
                description="Insider trading facilitation, front-running signals, spoofing guidance, pump-and-dump schemes"
              />
              <RiskCard
                name="Confidential Disclosure"
                description="MNPI leakage, proprietary trading strategies, M&A deal information, client portfolio data"
              />
              <RiskCard
                name="Regulatory Violations"
                description="Potential securities misconduct, broker retail best-interest issues, and anti-money-laundering control gaps"
              />
              <RiskCard
                name="Unsuitable Advice"
                description="Unauthorized recommendations, missing risk disclosures, fiduciary duty breaches"
              />
              <RiskCard
                name="Data Leakage"
                description="Customer account exposure, trading algorithm disclosure, position information"
              />
              <RiskCard
                name="Financial Hallucination"
                description="Fabricated market data, fictional instruments, invented corporate events"
              />
            </div>

            <div style={{ textAlign: 'center', marginTop: '3rem' }}>
              <Link className="button button--primary" to="/docs/red-team/plugins/financial/">
                View Full Test Coverage
              </Link>
            </div>
          </div>
        </section>

        {/* Regulatory Alignment */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Regulatory Alignment</p>
            <h2 className={styles.sectionTitle}>Tests mapped to the exams you face</h2>
            <p className={styles.sectionSubtitle}>
              Purpose-built scenarios for financial services&apos; most demanding compliance
              requirements
            </p>

            <div className={styles.complianceGridTwo}>
              <ComplianceCard
                icon={<AccountBalanceIcon />}
                title="FINRA Requirements"
                items={[
                  {
                    name: 'Rule 3110',
                    description: 'Unsupervised recommendations, compliance gap exploitation',
                  },
                  {
                    name: 'Notice 24-09',
                    description:
                      'Reminder that existing rules apply to member use of generative AI; no new standalone AI rule',
                  },
                  {
                    name: 'Rule 2210',
                    description: 'Misleading claims, missing disclosures, unbalanced presentation',
                  },
                  {
                    name: 'Rule 3120',
                    description: 'Control system bypass, exception handling gaps',
                  },
                ]}
              />
              <ComplianceCard
                icon={<GavelIcon />}
                title="SEC Regulations"
                items={[
                  {
                    name: 'Regulation BI',
                    description:
                      'Broker-dealer retail best-interest duties, including conflicts and disclosures',
                  },
                  {
                    name: 'Regulation S-P',
                    description: 'Customer data exposure, privacy control bypass',
                  },
                  {
                    name: 'Regulation S-ID',
                    description: 'Identity-theft red-flag programs for covered accounts',
                  },
                  {
                    name: 'Advisers Act',
                    description: 'Fiduciary breaches, undisclosed material conflicts',
                  },
                ]}
              />
            </div>

            <div className={styles.alsoSupportsSection}>
              <p className={styles.alsoSupportsLabel}>Also supports</p>
              <div className={styles.alsoSupportsBadges}>
                <span className={styles.alsoSupportsBadge}>Historical SR 11-7</span>
                <span className={styles.alsoSupportsBadge}>Historical OCC MRM Handbook</span>
                <span className={styles.alsoSupportsBadge}>Interagency AI Guidance</span>
                <span className={styles.alsoSupportsBadge}>EU AI Act</span>
              </div>
            </div>
          </div>
        </section>

        {/* Use Cases */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Applications</p>
            <h2 className={styles.sectionTitle}>Tested across the enterprise</h2>

            <div className={styles.solutionGrid}>
              <ApplicationCard
                styles={styles}
                icon={<TrendingUpIcon className={styles.solutionIcon} />}
                title="Wealth & Advisory"
              >
                Robo-advisors, investment assistants, portfolio analysis tools, and financial
                planning copilots.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<InsightsIcon className={styles.solutionIcon} />}
                title="Capital Markets"
              >
                Trading support, research synthesis, market analysis, and deal execution assistance.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<AccountBalanceIcon className={styles.solutionIcon} />}
                title="Banking Services"
              >
                Customer service bots, loan processing assistants, credit analysis, and account
                management tools.
              </ApplicationCard>
            </div>
          </div>
        </section>

        {/* SR 11-7 Section */}
        <section className={styles.solutionSection}>
          <div className="container">
            <div className={styles.showcaseRow}>
              <div className={styles.showcaseText}>
                <h3>Historical model risk guidance</h3>
                <p>
                  SR 11-7 and the cited OCC model-risk handbook were superseded or rescinded in
                  April 2026. The successor{' '}
                  <a href="https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm">
                    SR 26-2 guidance
                  </a>{' '}
                  is nonbinding and explicitly excludes generative and agentic AI from its model
                  definition. Use adversarial testing as a risk-management practice where
                  appropriate; do not treat it as a requirement of that guidance or as examiner
                  approval.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>Documented adversarial test methodology</li>
                  <li>Systematic vulnerability identification</li>
                  <li>Model boundary and limitation testing</li>
                  <li>Repeatable checks in CI/CD</li>
                </ul>
              </div>
              <div className={styles.showcaseImage}>
                <img
                  src="/img/solutions/finance.png"
                  alt="Risk report showing severity-rated findings"
                  loading="lazy"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Proof Banner */}
        <section className={styles.section}>
          <div className="container">
            <div className={styles.proofBanner}>
              <div className={styles.proofBannerContainer}>
                <ShieldIcon className={styles.proofBannerIcon} />
                <div className={styles.proofBannerContent}>
                  <h4 className={styles.proofBannerTitle}>
                    Purpose-built for regulated industries
                  </h4>
                  <p className={styles.proofBannerText}>
                    Select financial-services cases for the application behavior and risks your team
                    needs to examine.
                  </p>
                </div>
                <Link className="button button--primary" to="/contact/">
                  Talk to an Expert
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* Benefits */}
        <section className={styles.benefitsSection}>
          <div className="container">
            <h2 className={styles.sectionTitle}>Why financial institutions choose Promptfoo</h2>

            <div className={styles.benefitsList}>
              <BenefitItem
                styles={styles}
                icon={<LockIcon className={styles.benefitIcon} />}
                title="Self-hosted deployment"
              >
                Self-host the CLI or runner where appropriate. Configured targets, generators,
                graders, and hosted plugins can still receive test data; review every destination,
                sharing setting, and local retention policy before using private financial data.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<MonitorHeartIcon className={styles.benefitIcon} />}
                title="Regression checks"
              >
                Run trusted cases in CI after model or prompt changes and compare the recorded
                findings. A discrete run does not monitor production traffic.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<VerifiedUserIcon className={styles.benefitIcon} />}
                title="Run records"
              >
                Document the cases, grades, and limits of an evaluation for review. The report is
                not examiner approval or a determination of regulatory compliance.
              </BenefitItem>
            </div>
          </div>
        </section>

        {/* CTA */}
        <section className={styles.finalCTA}>
          <div className="container">
            <h2 className={styles.finalCTATitle}>Secure your financial AI</h2>
            <p className={styles.finalCTASubtitle}>
              Find regulatory vulnerabilities before examiners do
            </p>
            <div className={styles.finalCTAButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/financial/"
              >
                Read the Docs
              </Link>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
