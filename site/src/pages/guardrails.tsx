import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import SecurityUpdateGoodIcon from '@mui/icons-material/SecurityUpdateGood';
import ShieldIcon from '@mui/icons-material/Shield';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import LogoContainer from '../components/LogoContainer';
import styles from './landing-page.module.css';

function HeroSection() {
  return (
    <section className={styles.heroSection}>
      <div className="container">
        <img src="/img/guardrails-framed.png" alt="AI Guardrails" className={styles.heroImage} />
        <div className={styles.logoSection}>
          Promptfoo is trusted by teams at...
          <LogoContainer className={styles.heroLogos} noBackground noBorder />
        </div>
        {/*
        <h2>Guardrails that evolve with emerging threats</h2>
        <p>
          Break free from static guardrails with our adaptive system that learns from red team
          findings and real-world attacks.
        </p>
        */}
      </div>
    </section>
  );
}

function GuardrailsHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>AI guardrail policies and testing</h1>
          <p className={styles.heroSubtitle}>
            Configure input or output checks, then use red team findings to test policy changes.
          </p>
          <p>
            A guardrail check sends the supplied input to the configured guardrails endpoint. Review
            that recipient, retention, failure handling, and how your application enforces the
            returned decision before sending sensitive data.
          </p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="/contact/"
            >
              Request a Demo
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
        <div className={styles.sectionEyebrow}>THE ADAPTIVE ADVANTAGE</div>
        <h2 className={styles.sectionTitle}>Why choose adaptive guardrails?</h2>
        <p className={styles.sectionSubtitle}>
          Use test results to decide which policies to change and verify the result.
        </p>
        <div className={styles.benefitsList}>
          <div className={styles.benefitItem}>
            <ShieldIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Policy retesting</h3>
              <p>
                Review red team findings, update the relevant guardrail policy, and rerun the cases.
                Improvement must be measured; it is not guaranteed by a new attack attempt.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <SecurityUpdateGoodIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Test a configured guardrail</h3>
              <p>
                Send authorized test cases through a third-party guardrail and inspect its decisions
                and failure behavior. Results apply to the tested configuration and cases.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <AccountBalanceIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Fast, flexible deployment</h3>
              <p>
                Choose an endpoint and integration that match your application, then test the
                deployment and access controls.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <VerifiedUserIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Data-driven improvement</h3>
              <p>
                Track a defined set of cases before and after a policy change. Review regressions,
                false positives, and errors as well as blocked cases.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function ActionOrientedSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>ADAPTIVE LEARNING</div>
        <h2 className={styles.sectionTitle}>Retest guardrail changes</h2>
        <p className={styles.sectionSubtitle}>
          Red team results can identify cases to investigate and retest after a guardrail change.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/guardrails-table.png"
            alt="Adaptive guardrails implementation"
          />
        </div>
      </div>
    </section>
  );
}

function ContinuousMonitoringSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>INDEPENDENT VALIDATION</div>
        <h2 className={styles.sectionTitle}>Third-Party Guardrail Validation</h2>
        <p className={styles.sectionSubtitle}>
          Test a configured third-party guardrail with cases you are authorized to send through it.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/continuous-monitoring.png"
            srcSet="/img/continuous-monitoring.png 1x, /img/continuous-monitoring@2x.png 2x"
            alt="Third-party guardrail validation"
          />
        </div>
      </div>
    </section>
  );
}

function CallToActionSection() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Discuss guardrail testing</h2>
        <p className={styles.finalCTASubtitle}>
          Ask about guardrail policies, integration, and evaluation for your application.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
        </div>
        <div className={styles.finalCTATrust}>
          <p>Policy checks • Test cases • Deployment options</p>
        </div>
      </div>
    </section>
  );
}

export default function Guardrails(): React.ReactElement {
  return (
    <Layout
      title="AI Guardrails"
      description="Configure and evaluate guardrail checks for AI application inputs and outputs."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <GuardrailsHeader />
        <main className={styles.mainContent}>
          <ActionOrientedSection />
          <ContinuousMonitoringSection />
          <BenefitsSection />
          <CallToActionSection />
        </main>
      </div>
    </Layout>
  );
}
