import React from 'react';

import Head from '@docusaurus/Head';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import SecurityUpdateGoodIcon from '@mui/icons-material/SecurityUpdateGood';
import ShieldIcon from '@mui/icons-material/Shield';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import Layout from '@theme/Layout';
import { LandingPageHeader } from '../components/LandingPageHeader';
import { ProductCallToAction } from '../components/ProductCallToAction';
import { BenefitItem } from '../components/SolutionCards';
import styles from './landing-page.module.css';

function BenefitsSection() {
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Why choose adaptive guardrails?</h2>
        <p className={styles.sectionSubtitle}>
          Use test results to decide which policies to change and verify the result.
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem icon={ShieldIcon} title="Policy retesting">
            Review red team findings, update the relevant guardrail policy, and rerun the cases.
            Improvement must be measured; it is not guaranteed by a new attack attempt.
          </BenefitItem>
          <BenefitItem icon={SecurityUpdateGoodIcon} title="Test a configured guardrail">
            Send authorized test cases through a third-party guardrail and inspect its decisions and
            failure behavior. Results apply to the tested configuration and cases.
          </BenefitItem>
          <BenefitItem icon={AccountBalanceIcon} title="Fast, flexible deployment">
            Choose an endpoint and integration that match your application, then test the deployment
            and access controls.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Data-driven improvement">
            Track a defined set of cases before and after a policy change. Review regressions, false
            positives, and errors as well as blocked cases.
          </BenefitItem>
        </div>
      </div>
    </section>
  );
}

function ActionOrientedSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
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
        <LandingPageHeader
          styles={styles}
          title="AI guardrail policies and testing"
          subtitle="Use red team findings to retest input and output checks."
          demoLabel="Request a Demo"
          secondary={null}
          image={{ src: '/img/guardrails-framed.png', alt: 'AI Guardrails' }}
        >
          {/*
        <h2>Guardrails that evolve with emerging threats</h2>
        <p>
          Break free from static guardrails with our adaptive system that learns from red team
          findings and real-world attacks.
        </p>
        */}
        </LandingPageHeader>
        <main className={styles.mainContent}>
          <ActionOrientedSection />
          <ContinuousMonitoringSection />
          <BenefitsSection />
          <ProductCallToAction
            styles={styles}
            title="Discuss guardrail testing"
            secondary={null}
            trust="Policy checks • Test cases • Deployment options"
          >
            Ask about guardrail policies, integration, and evaluation for your application.
          </ProductCallToAction>
        </main>
      </div>
    </Layout>
  );
}
