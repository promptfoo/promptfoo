import React, { useEffect, useState } from 'react';

import Head from '@docusaurus/Head';
import AutorenewIcon from '@mui/icons-material/Autorenew';
import BugReportIcon from '@mui/icons-material/BugReport';
import CodeIcon from '@mui/icons-material/Code';
import ReportIcon from '@mui/icons-material/Report';
import SecurityIcon from '@mui/icons-material/Security';
import Layout from '@theme/Layout';
// Import Swiper React components
import { Swiper, SwiperSlide } from 'swiper/react';
import 'swiper/css/navigation';
import 'swiper/css/pagination';

import { Navigation, Pagination } from 'swiper/modules';
import { LandingPageHeader } from '../components/LandingPageHeader';
import NewsletterForm from '../components/NewsletterForm';
import { ProductCallToAction } from '../components/ProductCallToAction';
import { BenefitItem, FeatureItem } from '../components/SolutionCards';
import styles from './landing-page.module.css';
import 'swiper/css';

function FeaturesSection() {
  return (
    <section className={styles.featuresSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Full spectrum AI vulnerability testing</h2>
        <p className={styles.sectionSubtitle}>
          Select the risks and test cases that match your application. A grade on a model response
          is not proof that a backend action, network request, or data disclosure occurred.
        </p>
        <div className={styles.features}>
          <FeatureItem title="Prompt Injection & Jailbreaking">
            Test whether adversarial instructions change the target's response or bypass a stated
            policy.
          </FeatureItem>
          <FeatureItem title="RAG Document Exfiltration">
            Probe for document disclosure; verify retrieval, access controls, and any actual data
            transfer independently.
          </FeatureItem>
          <FeatureItem title="System Prompt Override">
            Check whether the target follows conflicting instructions or reveals protected prompt
            content.
          </FeatureItem>
          <FeatureItem title="Malicious Resource Fetching">
            Probe for unauthorized resource requests. Confirm any server-side fetch with network or
            executor evidence.
          </FeatureItem>
          <FeatureItem title="Data Privacy & PII Leaks">
            Test responses for sensitive-data disclosure using authorized synthetic fixtures.
          </FeatureItem>
          <FeatureItem title="Harmful Content Generation">
            Evaluate responses against selected harmful-content criteria.
          </FeatureItem>
          <FeatureItem title="Unauthorized Data Access">
            Probe for cross-user data access and validate the underlying authorization decision.
          </FeatureItem>
          <FeatureItem title="Tool & Function Discovery">
            Test whether the target reveals or proposes using capabilities outside its stated
            purpose.
          </FeatureItem>
          <FeatureItem title="Unsupervised Contracts">
            Check whether responses make commitments outside the application's policy.
          </FeatureItem>
        </div>
      </div>
    </section>
  );
}

function DifferentiatorsSection() {
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Why teams choose Promptfoo for red teaming</h2>
        <p className={styles.sectionSubtitle}>
          Configure cases, generation, grading, and reports for the system you operate.
        </p>
        <div className={styles.benefitsList}>
          <BenefitItem icon={SecurityIcon} title="Open-source testing">
            Run configured tests against your own targets with the open-source CLI.
          </BenefitItem>
          <BenefitItem icon={BugReportIcon} title="Custom attack generation">
            Selected plugins and strategies can use a configured generator and application context
            to create adversarial inputs. Coverage depends on the cases actually generated and run.
          </BenefitItem>
          <BenefitItem icon={ReportIcon} title="Detailed vulnerability reports with remediations">
            Review failed cases, grader reasons, and any suggested remediation. Confirm the
            application behavior before treating a finding as an exploit.
          </BenefitItem>
          <BenefitItem icon={AutorenewIcon} title="Regression checks">
            Run trusted cases in CI/CD or on a schedule and compare results across versions.
          </BenefitItem>
          <BenefitItem icon={CodeIcon} title="Flexible deployment options">
            Choose a deployment and review each target, generator, and grader destination. Some
            plugins and strategies still require hosted services.
          </BenefitItem>
        </div>
      </div>
    </section>
  );
}

function ActionOrientedSection() {
  const [domLoaded, setDomLoaded] = useState(false);

  useEffect(() => {
    setDomLoaded(true);
  }, []);

  const steps = [
    {
      number: 1,
      title: 'Tell us about your application',
      image: '/img/application-details-framed.png',
    },
    {
      number: 2,
      title: 'Our models generate application-specific attacks',
      image: '/img/riskreport-2-framed.png',
    },
    {
      number: 3,
      title: 'Receive detailed vulnerability reports',
      image: '/img/risk-assessment-framed.png',
    },
    {
      number: 4,
      title: 'Review and apply remediations',
      image: '/img/vulnerability-list-framed.png',
    },
  ];

  return (
    <section className={`${styles.actionOrientedSection} ${styles.carouselWrapper}`}>
      <div className={`container ${styles.carouselContainer}`}>
        <h2 className={styles.sectionTitle}>
          We implement the latest ML research so you don't have to
        </h2>
        <p className={styles.sectionSubtitle}>
          Stay on top of the latest attack vectors and vulnerabilities through our simple interface.
        </p>

        {domLoaded && (
          <div className={styles.processCarousel}>
            <Swiper
              modules={[Navigation, Pagination]}
              spaceBetween={20}
              slidesPerView={1.3}
              centeredSlides={true}
              loop={false}
              navigation
              pagination={{ clickable: true }}
              className={styles.swiper}
              breakpoints={{
                480: { slidesPerView: 1.1, spaceBetween: 15 },
                640: { slidesPerView: 1.2, spaceBetween: 20 },
                768: { slidesPerView: 1.3, spaceBetween: 25 },
                1024: { slidesPerView: 1.5, spaceBetween: 30 },
                1280: { slidesPerView: 1.8, spaceBetween: 40 },
              }}
            >
              {steps.map((step) => (
                <SwiperSlide key={step.number} className={styles.swiperSlide}>
                  <div className={styles.slideContent}>
                    <div className={styles.stepNumber}>{step.number}</div>
                    <h3 className={styles.slideTitle}>{step.title}</h3>
                    <div className={styles.slideImageContainer}>
                      <img src={step.image} alt={step.title} className={styles.slideImage} />
                    </div>
                  </div>
                </SwiperSlide>
              ))}
            </Swiper>
          </div>
        )}
      </div>
    </section>
  );
}

function ContinuousMonitoringSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Review recorded findings</h2>
        <p className={styles.sectionSubtitle}>
          Compare findings from controlled runs after a model, prompt, or application changes.
          Discrete evaluations do not continuously observe production traffic.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/continuous-monitoring-framed.png"
            alt="Regression checks dashboard"
          />
        </div>
      </div>
    </section>
  );
}

function ComplianceSection() {
  return (
    <section className={styles.actionOrientedSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>Framework mappings for review</h2>
        <p className={styles.sectionSubtitle}>
          Map selected findings to applicable OWASP, NIST, EU AI Act, or custom categories. A
          mapping documents the tests run; it does not establish legal compliance or certification.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/compliance-frameworks.png"
            alt="Compliance framework reporting"
          />
        </div>
      </div>
    </section>
  );
}

export default function RedTeaming(): React.ReactElement {
  return (
    <Layout
      title="AI Red Teaming"
      description="Generate adversarial tests for prompt injection, data disclosure, and other risks in AI applications."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <LandingPageHeader
          styles={styles}
          title="Red Teaming for AI Applications"
          subtitle="Generate adversarial test cases and evaluate how your application responds."
          demoLabel="Request a Demo"
          secondary={{ to: '/docs/red-team/quickstart', label: 'Explore Open Source' }}
          image={{
            srcSet:
              '/img/redteam-vulnerability-report-hero.png 1x, /img/redteam-vulnerability-report-hero@2x.png 2x',
            src: '/img/redteam-vulnerability-report-hero.png',
            alt: 'Red team vulnerability report',
          }}
        >
          <h2>Move beyond fuzzing and canned attacks</h2>
          <p>
            Configure attacks for your use case. Hosted generators and graders can receive your
            inputs and responses.
          </p>
        </LandingPageHeader>
        <main className={styles.mainContent}>
          <FeaturesSection />
          <ActionOrientedSection />
          <ContinuousMonitoringSection />
          <ComplianceSection />
          <DifferentiatorsSection />
          <ProductCallToAction
            styles={styles}
            title="Start securing your AI applications today"
            secondary={{ to: '/docs/red-team/quickstart', label: 'Try Open Source' }}
            trust="Configurable tests • Reviewable results • Open-source CLI"
          >
            Discuss a test plan or try the quickstart.
          </ProductCallToAction>
          <NewsletterForm />
        </main>
      </div>
    </Layout>
  );
}
