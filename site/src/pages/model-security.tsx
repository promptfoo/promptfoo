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
import clsx from 'clsx';
import LogoContainer from '../components/LogoContainer';
import styles from './landing-page.module.css';

function HeroSection() {
  return (
    <section className={styles.heroSection}>
      <div className="container">
        <img
          src="/img/model-ranking-framed.png"
          alt="Model Security Reports"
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

function ModelSecurityHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>AI model security assessments</h1>
          <p className={styles.heroSubtitle}>
            Inspect supported model files and evaluate the behavior of configured model endpoints.
          </p>
          <p>
            A file scan can miss unknown or unsupported threats. Remote scans may download
            artifacts; audit findings can be stored locally or shared with Promptfoo Cloud depending
            on the command and settings. Behavioral targets and model graders receive the test data
            sent to them.
          </p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="/contact/"
            >
              Request Demo
            </Link>
            <Link
              className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
              to="/docs/model-audit/"
            >
              Try Model Scanner
            </Link>
          </div>
        </div>
      </div>
      <HeroSection />
    </header>
  );
}

function ComprehensiveApproachSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>MODEL ASSESSMENT</div>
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
        <div className={styles.sectionEyebrow}>COMPLIANCE FRAMEWORKS</div>
        <h2 className={styles.sectionTitle}>Selected framework mappings</h2>
        <p className={styles.sectionSubtitle}>
          Organize selected findings by framework category. Mapping results does not establish
          compliance, certification, or complete coverage.
        </p>
        <div className={styles.features}>
          <div className={styles.featureItem}>
            <h3>OWASP Top 10 for LLMs</h3>
            <p>Map vulnerabilities directly to the OWASP Top 10 for Large Language Models.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>NIST AI RMF</h3>
            <p>Map selected findings to the voluntary NIST AI Risk Management Framework.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>EU AI Act</h3>
            <p>
              Use relevant test evidence as one input to an EU AI Act assessment for your role and
              system.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>MITRE ATLAS</h3>
            <p>Check against the MITRE ATLAS framework for AI threat landscapes.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>Regulatory Alignment</h3>
            <p>Introduce regulatory requirements specific to your industry.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>Custom Policies</h3>
            <p>Create custom compliance policies for your industry or organization.</p>
          </div>
        </div>
      </div>
    </section>
  );
}

function SecurityAssessmentSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>UNIFIED WORKFLOW</div>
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
        <div className={styles.sectionEyebrow}>KEY BENEFITS</div>
        <h2 className={styles.sectionTitle}>Why choose our unified security platform?</h2>
        <p className={styles.sectionSubtitle}>
          Combine file scans, behavioral tests, and framework mappings as separate sources of
          evidence.
        </p>
        <div className={styles.benefitsList}>
          <div className={styles.benefitItem}>
            <ShieldIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>File and behavioral checks</h3>
              <p>
                Use file scanning and behavioral tests at the stages where they fit your workflow.
                Neither check certifies that a model is safe to load or deploy.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <AssessmentIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Selected framework mappings</h3>
              <p>
                Map supported findings to selected OWASP, NIST, EU AI Act, or MITRE categories, or
                define a custom policy. Check the mapping and legal scope independently.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <IntegrationInstructionsIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Enterprise-ready integration</h3>
              <p>
                Configure CI/CD or API integration and decide which findings may be shared with your
                team.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <MonitorHeartIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>AI model risk intelligence</h3>
              <p>
                Compare security across models, track improvement over time, and make data-driven
                decisions about your AI ecosystem.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function ComparisonSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>MODEL BENCHMARKING</div>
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

function CallToActionSection() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Discuss model security assessments</h2>
        <p className={styles.finalCTASubtitle}>
          Ask about supported file scans, behavioral tests, and reporting for your setup.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
          <Link
            className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
            to="/docs/model-audit/"
          >
            Try Model Scanner Free
          </Link>
        </div>
        <div className={styles.finalCTATrust}>
          <p>File-level scanning • Behavioral testing • Selected framework mappings</p>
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
        <ModelSecurityHeader />
        <main className={styles.mainContent}>
          <ComprehensiveApproachSection />
          <ComplianceFrameworksSection />
          <SecurityAssessmentSection />
          <ComparisonSection />
          <BenefitsSection />
          <CallToActionSection />
        </main>
      </div>
    </Layout>
  );
}
