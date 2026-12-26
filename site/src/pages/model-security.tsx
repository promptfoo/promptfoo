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
          Test open-weight and proprietary models for security vulnerabilities and backdoors.
        </p>

        <div className={styles.securityFlowContainer}>
          <div className={styles.securityFlowStep}>
            <div className={styles.approachIcon}>
              <ScannerIcon fontSize="large" />
            </div>
            <h3>1. Model File Security</h3>
            <p>Analyze model files for security risks before deployment</p>
            <ul>
              <li>Detect malicious code or backdoors</li>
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
            <p>Verify model behavior against advanced security threats</p>
            <ul>
              <li>Test against jailbreaks and injections</li>
              <li>Simulate real-world attacks</li>
              <li>Evaluate resilience under stress</li>
            </ul>
            <div className={styles.capabilityDetails}>
              <p>
                <strong>Works with:</strong> Any foundation or fine-tuned model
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
            <p>Generate comprehensive compliance reports</p>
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
        <h2 className={styles.sectionTitle}>Comprehensive Framework Coverage</h2>
        <p className={styles.sectionSubtitle}>
          Built-in support for major security and compliance frameworks
        </p>
        <div className={styles.features}>
          <FeatureItem title="OWASP Top 10 for LLMs">
            Map vulnerabilities directly to the OWASP Top 10 for Large Language Models.
          </FeatureItem>
          <FeatureItem title="NIST AI RMF">
            Ensure compliance with the NIST AI Risk Management Framework requirements.
          </FeatureItem>
          <FeatureItem title="EU AI Act">
            Prepare for compliance with the European Union's AI regulations.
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
        <h2 className={styles.sectionTitle}>Complete AI Model Security Assessment</h2>
        <p className={styles.sectionSubtitle}>
          A unified workflow to identify, test, and document all aspects of your AI model security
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
            <p>Detect malicious code and suspicious operations before deployment</p>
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
            <p>Verify model behavior against real-world attack scenarios</p>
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
          Complete lifecycle protection with seamless integration and compliance mapping
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem icon={ShieldIcon} title="Complete AI lifecycle protection">
            The only platform that secures models from development through deployment with a
            seamless, integrated security workflow.
          </BenefitItem>
          <BenefitItem icon={AssessmentIcon} title="Universal compliance mapping">
            Automatically map security findings to any framework (OWASP, NIST, EU AI Act, MITRE) or
            create custom policies for your organization.
          </BenefitItem>
          <BenefitItem icon={IntegrationInstructionsIcon} title="Enterprise-ready integration">
            Seamlessly fits into your existing AI pipeline with CI/CD support, API integration, and
            team collaboration features.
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
          Run side-by-side security assessments of different models to identify the most secure
          option for your requirements.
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
      description="Complete AI model security platform that protects your entire AI pipeline - from model files to deployed systems - with a unified security assessment workflow."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <LandingPageHeader
          styles={styles}
          title="Complete AI model security"
          subtitle="End-to-end protection from model files to deployed instances"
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
            title="Get complete AI model security coverage"
            secondary={{ to: '/docs/model-audit/', label: 'Try Model Scanner Free' }}
            trust="✓ File-level scanning • ✓ Behavioral testing • ✓ Framework compliance"
          >
            Protect your entire AI pipeline with comprehensive security from model files to deployed
            instances.
          </ProductCallToAction>
        </main>
      </div>
    </Layout>
  );
}
