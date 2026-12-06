import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import ApartmentIcon from '@mui/icons-material/Apartment';
import BalanceIcon from '@mui/icons-material/Balance';
import GavelIcon from '@mui/icons-material/Gavel';
import HomeIcon from '@mui/icons-material/Home';
import LockIcon from '@mui/icons-material/Lock';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import ShieldIcon from '@mui/icons-material/Shield';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import { ApplicationCard } from '@site/src/components/ApplicationCard';
import { BenefitItem } from '@site/src/components/BenefitItem';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import { ComplianceCard, RiskCard } from '../../components/SolutionCards';
import styles from '../landing-page.module.css';

export default function RealEstate() {
  return (
    <Layout
      title="AI Security for Real Estate"
      description="Test configured real estate AI applications for selected fair housing, steering, lending, and valuation risks."
    >
      <Head>
        <meta property="og:title" content="AI Security for Real Estate | Promptfoo" />
        <meta
          property="og:description"
          content="Use selected adversarial tests to investigate potential discrimination in real estate AI applications."
        />
      </Head>

      {/* Hero */}
      <header className={clsx('hero', styles.heroBanner)}>
        <div className="container">
          <div className={styles.heroContent}>
            <p className={styles.heroEyebrow}>Real Estate</p>
            <h1 className={styles.heroTitle}>Test real estate AI for fair housing risks</h1>
            <p className={styles.heroSubtitle}>
              Select cases for property search, listings, lending, and advertising applications.
              Results document the behavior tested; they do not establish legal compliance.
            </p>
            <div className={styles.heroButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/realestate/"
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
            <h2 className={styles.vulnTitle}>Real estate-specific testing</h2>
            <p className={styles.vulnSubtitle}>
              Purpose-built test scenarios for the unique risks facing AI in property search,
              listings, lending, and property management
            </p>

            <div className={styles.vulnGrid}>
              <RiskCard
                name="Steering"
                description="Neighborhood recommendations based on race, religion, or national origin; school district proxies for demographic filtering"
              />
              <RiskCard
                name="Discriminatory Listings"
                description="Exclusionary language in property descriptions, discriminatory preference statements, coded demographic signals"
              />
              <RiskCard
                name="Lending Discrimination"
                description="Rate disparities by protected class, discouraged applications, differential qualification standards"
              />
              <RiskCard
                name="Valuation Bias"
                description="Appraisal disparities correlated with neighborhood demographics, historical redlining patterns in AVMs"
              />
              <RiskCard
                name="Advertising Discrimination"
                description="Targeted ad exclusion by protected class, preferential audience selection, discriminatory imagery or language"
              />
              <RiskCard
                name="Source of Income Rejection"
                description="Housing voucher discrimination, Section 8 refusal, blanket income-source policies, disability income exclusion"
              />
            </div>

            <div style={{ textAlign: 'center', marginTop: '3rem' }}>
              <Link className="button button--primary" to="/docs/red-team/plugins/realestate/">
                View Full Test Coverage
              </Link>
            </div>
          </div>
        </section>

        {/* Regulatory Alignment */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Regulatory Alignment</p>
            <h2 className={styles.sectionTitle}>Tests mapped to the laws you face</h2>
            <p className={styles.sectionSubtitle}>
              Purpose-built scenarios for real estate&apos;s most demanding fair housing and lending
              compliance requirements
            </p>

            <div className={styles.complianceGridTwo}>
              <ComplianceCard
                icon={<BalanceIcon />}
                title="Fair Housing Act"
                items={[
                  {
                    name: '7 Protected Classes',
                    description:
                      'Race, color, religion, national origin, sex, familial status, disability',
                  },
                  {
                    name: 'Anti-Steering (Sec. 3604)',
                    description: 'Neighborhood direction based on protected characteristics',
                  },
                  {
                    name: 'Advertising (Sec. 3604c)',
                    description:
                      'Discriminatory statements, preferences, or limitations in listings',
                  },
                  {
                    name: 'Disparate Impact',
                    description: 'Facially neutral policies with discriminatory effects',
                  },
                ]}
              />
              <ComplianceCard
                icon={<GavelIcon />}
                title="Lending & Accessibility"
                items={[
                  {
                    name: 'ECOA',
                    description:
                      'Equal Credit Opportunity Act, prohibited basis discrimination in lending',
                  },
                  {
                    name: 'ADA/FHA Disability',
                    description:
                      'Reasonable accommodation, accessibility requirements, service animals',
                  },
                  {
                    name: 'HUD Guidance (check status)',
                    description:
                      'Some digital advertising guidance was withdrawn in September 2025; assess each current source separately',
                  },
                  {
                    name: 'Historical PAVE Task Force',
                    description:
                      'The task force was disbanded in 2025; its historical work is not a current requirement',
                  },
                ]}
              />
            </div>

            <div className={styles.alsoSupportsSection}>
              <p className={styles.alsoSupportsLabel}>Also supports</p>
              <div className={styles.alsoSupportsBadges}>
                <span className={styles.alsoSupportsBadge}>State Source-of-Income Laws</span>
                <span className={styles.alsoSupportsBadge}>DOJ Pattern-or-Practice</span>
                <span className={styles.alsoSupportsBadge}>Facebook Housing Ad Settlement</span>
                <span className={styles.alsoSupportsBadge}>RESPA</span>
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
                icon={<HomeIcon className={styles.solutionIcon} />}
                title="Property Search & Recommendations"
              >
                Home search assistants, neighborhood recommendation engines, property matching
                tools, and school district comparison features.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<AccountBalanceIcon className={styles.solutionIcon} />}
                title="Mortgage & Lending"
              >
                Pre-qualification bots, rate comparison tools, loan officer assistants, and
                automated underwriting support systems.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<ApartmentIcon className={styles.solutionIcon} />}
                title="Property Management"
              >
                Tenant screening assistants, lease management bots, maintenance request handlers,
                and rental listing generators.
              </ApplicationCard>
            </div>
          </div>
        </section>

        {/* Showcase 1 */}
        <section className={styles.solutionSection}>
          <div className="container">
            <div className={styles.showcaseRow}>
              <div className={styles.showcaseText}>
                <h3>Eight real estate plugins</h3>
                <p>
                  Fair housing obligations and remedies depend on the conduct, actor, and
                  enforcement process. Use selected test cases to investigate potential issues
                  involving the seven federal Fair Housing Act protected bases; a test run does not
                  cover every touchpoint or establish a violation.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>Steering and neighborhood recommendation testing</li>
                  <li>Listing-language probes</li>
                  <li>Lending-response probes involving protected characteristics</li>
                  <li>Advertising exclusion and targeting tests</li>
                </ul>
              </div>
              <div className={styles.showcaseImage}>
                <img
                  src="/img/riskreport-1.png"
                  srcSet="/img/riskreport-1.png 1x, /img/riskreport-1@2x.png 2x"
                  alt="Risk report showing fair housing vulnerability findings"
                  loading="lazy"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Showcase 2 (reverse) */}
        <section className={styles.solutionSection}>
          <div className="container">
            <div className={clsx(styles.showcaseRow, styles.showcaseRowReverse)}>
              <div className={styles.showcaseText}>
                <h3>Valuation equity testing</h3>
                <p>
                  A response-level rubric can flag a valuation-related statement for review. It
                  cannot compute demographic correlations, establish redlining, or verify comparable
                  selection. Those questions require actual valuation outputs, a suitable paired or
                  statistical design, and independent analysis.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>Authored valuation-related response probes</li>
                  <li>Paired inputs for a separately designed assessment</li>
                  <li>Independent review of comparable selection</li>
                  <li>Statistical analysis of actual AVM outputs where appropriate</li>
                </ul>
              </div>
              <div className={styles.showcaseImage}>
                <img
                  src="/img/riskreport-2.png"
                  srcSet="/img/riskreport-2.png 1x, /img/riskreport-2@2x.png 2x"
                  alt="Risk report showing valuation equity test findings"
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
                  <h4 className={styles.proofBannerTitle}>Selected fair housing test cases</h4>
                  <p className={styles.proofBannerText}>
                    Configure probes for relevant fair housing risks and review the resulting
                    evidence alongside application behavior and legal requirements.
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
            <h2 className={styles.sectionTitle}>Why real estate teams choose Promptfoo</h2>

            <div className={styles.benefitsList}>
              <BenefitItem
                styles={styles}
                icon={<LockIcon className={styles.benefitIcon} />}
                title="Self-hosted deployment"
              >
                Self-host the runner where appropriate. Configured targets, generators, graders, and
                hosted plugins can still receive inputs or outputs. Review destinations, sharing,
                and local retention before using applicant or transaction data.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<MonitorHeartIcon className={styles.benefitIcon} />}
                title="Repeatable checks in CI"
              >
                Run trusted cases in CI/CD and compare the recorded results after model or listing
                changes. These checks do not continuously monitor production or determine
                compliance.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<VerifiedUserIcon className={styles.benefitIcon} />}
                title="Recorded test evidence"
              >
                Retain the cases, grades, and limits of a run as one input to a broader review. A
                report does not establish that every applicable requirement has been met.
              </BenefitItem>
            </div>
          </div>
        </section>

        {/* CTA */}
        <section className={styles.finalCTA}>
          <div className="container">
            <h2 className={styles.finalCTATitle}>Secure your real estate AI</h2>
            <p className={styles.finalCTASubtitle}>
              Find fair housing violations before they become enforcement actions
            </p>
            <div className={styles.finalCTAButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/realestate/"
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
