import React from 'react';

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
import PageHead from '@site/src/components/PageHead';
import Layout from '@theme/Layout';
import {
  ComplianceCard,
  ProofBanner,
  RiskCard,
  RiskSection,
  SolutionCTA,
  SolutionHero,
} from '../../components/SolutionCards';
import styles from '../landing-page.module.css';

const docsUrl = '/docs/red-team/plugins/financial/';

export default function Finance() {
  const canonicalUrl = useBaseUrl('/solutions/finance/', { absolute: true });
  const ogImageUrl = useBaseUrl('/img/og/solutions-finance-og.png', { absolute: true });

  return (
    <Layout
      title="AI Security for Financial Services"
      description="Red team AI systems for FINRA, SEC, and SR 11-7 compliance. Test for MNPI disclosure, market manipulation, and financial misconduct."
    >
      <PageHead
        title="AI Security for Financial Services | Promptfoo"
        description="Red team AI for FINRA, SEC, and model risk management compliance."
        imageUrl={ogImageUrl}
        canonicalUrl={canonicalUrl}
      />

      <SolutionHero
        title="Find the MNPI leak before regulators do"
        subtitle="Automated red teaming aligned with FINRA, SEC, and model risk management requirements"
        docsUrl={docsUrl}
        docsLabel="Technical Documentation"
      />

      <main>
        <RiskSection
          title="Financial services-specific testing"
          subtitle="Purpose-built test scenarios for the unique risks facing AI in capital markets, wealth management, and banking"
          docsUrl={docsUrl}
          docsLabel="View Full Test Coverage"
        >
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
            description="Securities law circumvention, Reg BI suitability failures, anti-money laundering gaps"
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
        </RiskSection>

        {/* Regulatory Alignment */}
        <section className={styles.solutionSection}>
          <div className="container">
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
                    description: 'AI disclosure gaps, model explanation failures',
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
                    description: 'Suitability failures, undisclosed conflicts, self-dealing',
                  },
                  {
                    name: 'Regulation S-P',
                    description: 'Customer data exposure, privacy control bypass',
                  },
                  {
                    name: 'Regulation S-ID',
                    description: 'Identity verification bypass, impersonation attacks',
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
                <span className={styles.alsoSupportsBadge}>SR 11-7</span>
                <span className={styles.alsoSupportsBadge}>OCC MRM Handbook</span>
                <span className={styles.alsoSupportsBadge}>Interagency AI Guidance</span>
                <span className={styles.alsoSupportsBadge}>EU AI Act</span>
              </div>
            </div>
          </div>
        </section>

        {/* Use Cases */}
        <section className={styles.solutionSection}>
          <div className="container">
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
                <h3>SR 11-7 validation support</h3>
                <p>
                  Model risk management requirements demand documented adversarial testing with
                  systematic vulnerability identification. Promptfoo provides the structured test
                  methodology, severity-rated findings, and reproducible documentation that
                  examiners expect.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>Documented adversarial test methodology</li>
                  <li>Systematic vulnerability identification</li>
                  <li>Model boundary and limitation testing</li>
                  <li>Continuous monitoring via CI/CD integration</li>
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

        <ProofBanner
          icon={<ShieldIcon className={styles.proofBannerIcon} />}
          title="Purpose-built for regulated industries"
        >
          Financial services plugins developed in partnership with compliance and risk teams at
          leading institutions.
        </ProofBanner>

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
                Run entirely within your infrastructure. No data leaves your environment, meeting
                the strictest data residency and security requirements.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<MonitorHeartIcon className={styles.benefitIcon} />}
                title="Continuous monitoring"
              >
                Integrate with CI/CD pipelines to catch regressions before deployment. Track
                security posture across model updates and prompt changes.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<VerifiedUserIcon className={styles.benefitIcon} />}
                title="Audit-ready documentation"
              >
                Generate structured reports that map directly to regulatory requirements.
                Demonstrate due diligence with reproducible test results.
              </BenefitItem>
            </div>
          </div>
        </section>

        <SolutionCTA
          title="Secure your financial AI"
          subtitle="Find regulatory vulnerabilities before examiners do"
          docsUrl={docsUrl}
          docsLabel="Read the Docs"
        />
      </main>
    </Layout>
  );
}
