import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AssessmentIcon from '@mui/icons-material/Assessment';
import ScannerIcon from '@mui/icons-material/DocumentScanner';
import IntegrationInstructionsIcon from '@mui/icons-material/IntegrationInstructions';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import SecurityIcon from '@mui/icons-material/Security';
import ShieldIcon from '@mui/icons-material/Shield';
import Layout from '@theme/Layout';
import { LandingPageHeader } from '../components/LandingPageHeader';
import { ProductCallToAction } from '../components/ProductCallToAction';
import { BenefitItem, FeatureItem } from '../components/SolutionCards';
import styles from './landing-page.module.css';

function ComprehensiveApproachSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Secure Models from Files to Deployment</h2>
        <p className={styles.sectionSubtitle}>
          Scan supported model files for suspicious patterns and test configured model endpoints.
        </p>

        <div className={styles.securityFlowContainer}>
          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <ScannerIcon fontSize="large" />
            </div>
            <h3>1. Model File Security</h3>
            <p>Analyze model files for security risks before deployment</p>
            <ul>
              <li>Flag patterns associated with risky model loading</li>
              <li>Identify risky model configurations</li>
              <li>Flag suspicious operations</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <p>
                <strong>Supported:</strong> PyTorch, TensorFlow, Keras, Pickle, JSON/YAML
              </p>
              <Link to="/docs/model-audit/" className="button button--secondary button--sm">
                Learn More
              </Link>
            </div>
          </div>

          <div className={styles.securityFlowArrow}>→</div>

          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <SecurityIcon fontSize="large" />
            </div>
            <h3>2. Behavioral Testing</h3>
            <p>Evaluate model responses on selected adversarial cases</p>
            <ul>
              <li>Test against jailbreaks and injections</li>
              <li>Simulate real-world attacks</li>
              <li>Evaluate resilience under stress</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <p>
                <strong>Works with:</strong> Configured, supported model providers
              </p>
              <Link
                to="/docs/red-team/foundation-models/"
                className="button button--secondary button--sm"
              >
                Learn More
              </Link>
            </div>
          </div>

          <div className={styles.securityFlowArrow}>→</div>

          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <AssessmentIcon fontSize="large" />
            </div>
            <h3>3. Compliance Mapping</h3>
            <p>Organize test evidence by selected framework categories</p>
            <ul>
              <li>Map to regulatory frameworks</li>
              <li>Create custom compliance policies</li>
              <li>Document security posture</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <p>
                <strong>Built-in:</strong> OWASP, NIST, EU AI Act, MITRE, custom
              </p>
              <Link
                to="/docs/red-team/owasp-llm-top-10/"
                className="button button--secondary button--sm"
              >
                Learn More
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function ComplianceFrameworksSection() {
  return (
    <section className={styles.featuresSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Selected framework mappings</h2>
        <p className={styles.sectionSubtitle}>
          Organize selected findings by framework category. Mapping results does not establish
          compliance, certification, or complete coverage.
        </p>
        <div className={styles.features}>
          <FeatureItem title="OWASP Top 10 for LLMs">
            Map vulnerabilities directly to the OWASP Top 10 for Large Language Models.
          </FeatureItem>
          <FeatureItem title="NIST AI RMF">
            Map selected findings to the voluntary NIST AI Risk Management Framework.
          </FeatureItem>
          <FeatureItem title="EU AI Act">
            Use relevant test evidence as one input to an EU AI Act assessment for your role and
            system.
          </FeatureItem>
          <FeatureItem title="MITRE ATLAS">
            Check against the MITRE ATLAS framework for AI threat landscapes.
          </FeatureItem>
          <FeatureItem title="Regulatory Alignment">
            Introduce regulatory requirements specific to your industry.
          </FeatureItem>
          <FeatureItem title="Custom Policies">
            Create custom compliance policies for your industry or organization.
          </FeatureItem>
        </div>
      </div>
    </section>
  );
}

function SecurityAssessmentSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Model assessment workflow</h2>
        <p className={styles.sectionSubtitle}>
          Combine supported file scans with selected behavioral tests and document their limits.
        </p>
        <div className={styles.securityAssessmentSteps}>
          <div className={styles.assessmentStep}>
            <h3>File-level security screening</h3>
            <div className={styles.screenshotPlaceholder}>
              <img
                loading="lazy"
                src="/img/docs/modelaudit/modelaudit-result.png"
                alt="Model scanner results"
              />
            </div>
            <p>Flag potentially suspicious loading patterns and investigate each finding.</p>
          </div>

          <div className={styles.assessmentStep}>
            <h3>Behavioral security testing</h3>
            <div className={styles.screenshotPlaceholder}>
              <img
                loading="lazy"
                src="/img/foundationmodel-highlevelreport.png"
                alt="Foundation model security report"
              />
            </div>
            <p>Record model responses to the selected test scenarios.</p>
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
        <h2 className={styles.sectionTitle}>Why choose our unified security platform?</h2>
        <p className={styles.sectionSubtitle}>
          Combine file scans, behavioral tests, and framework mappings as separate sources of
          evidence.
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem icon={ShieldIcon} title="File and behavioral checks">
            Use file scanning and behavioral tests at the stages where they fit your workflow.
            Neither check certifies that a model is safe to load or deploy.
          </BenefitItem>
          <BenefitItem icon={AssessmentIcon} title="Selected framework mappings">
            Map supported findings to selected OWASP, NIST, EU AI Act, or MITRE categories, or
            define a custom policy. Check the mapping and legal scope independently.
          </BenefitItem>
          <BenefitItem icon={IntegrationInstructionsIcon} title="Enterprise-ready integration">
            Configure CI/CD or API integration and decide which findings may be shared with your
            team.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="AI model risk intelligence">
            Compare security across models, track improvement over time, and make data-driven
            decisions about your AI ecosystem.
          </BenefitItem>
        </div>
      </div>
    </section>
  );
}

function ComparisonSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Compare and Benchmark Foundation Models</h2>
        <p className={styles.sectionSubtitle}>
          Compare model responses on the same defined cases, settings, attack budgets, and grading
          criteria. Results describe that evaluation, not overall model security.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/foundationmodelreport-comparison.png"
            alt="Model comparison dashboard"
          />
        </div>
      </div>
    </section>
  );
}

export default function ModelSecurity(): React.ReactElement {
  return (
    <Layout
      title="AI Model Security"
      description="Inspect supported model files and evaluate configured model endpoints with separate security checks."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <LandingPageHeader
          styles={styles}
          title="AI model security assessments"
          subtitle="Inspect supported model files and evaluate model behavior."
          demoLabel="Request Demo"
          secondary={{ to: '/docs/model-audit/', label: 'Try Model Scanner' }}
          image={{ src: '/img/model-ranking-framed.png', alt: 'Model Security Reports' }}
        />
        <main className={styles.mainContent}>
          <ComprehensiveApproachSection />
          <ComplianceFrameworksSection />
          <SecurityAssessmentSection />
          <ComparisonSection />
          <BenefitsSection />
          <ProductCallToAction
            styles={styles}
            title="Discuss model security assessments"
            secondary={{ to: '/docs/model-audit/', label: 'Try Model Scanner Free' }}
            trust="File-level scanning • Behavioral testing • Selected framework mappings"
          >
            Ask about supported file scans, behavioral tests, and reporting for your setup.
          </ProductCallToAction>
        </main>
      </div>
    </Layout>
  );
}
