import React, { useEffect, useState } from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import AutorenewIcon from '@mui/icons-material/Autorenew';
import BugReportIcon from '@mui/icons-material/BugReport';
import CodeIcon from '@mui/icons-material/Code';
import ReportIcon from '@mui/icons-material/Report';
import SecurityIcon from '@mui/icons-material/Security';
import Layout from '@theme/Layout';
import clsx from 'clsx';
// Import Swiper React components
import { Swiper, SwiperSlide } from 'swiper/react';
import 'swiper/css/navigation';
import 'swiper/css/pagination';

import { Navigation, Pagination } from 'swiper/modules';
import LogoContainer from '../components/LogoContainer';
import NewsletterForm from '../components/NewsletterForm';
import styles from './landing-page.module.css';
import 'swiper/css';

function HeroSection() {
  return (
    <section className={styles.heroSection}>
      <div className="container">
        <img
          srcSet="/img/redteam-vulnerability-report-hero.png 1x, /img/redteam-vulnerability-report-hero@2x.png 2x"
          src="/img/redteam-vulnerability-report-hero.png"
          alt="Red team vulnerability report"
          className={styles.heroImage}
        />
        <div className={styles.logoSection}>
          Promptfoo is trusted by teams at...
          <LogoContainer noBackground noBorder className={styles.heroLogos} />
        </div>
        <h2>Move beyond fuzzing and canned attacks</h2>
        <p>Our agentic red teamers specifically target your application use case.</p>
      </div>
    </section>
  );
}

function RedTeamingHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>Red Teaming for AI Applications</h1>
          <p className={styles.heroSubtitle}>
            Generate adversarial test cases and evaluate how an authorized AI application responds.
          </p>
          <p>
            Configured generation services can receive purpose and test context; the target receives
            attacks, and a model grader may receive target responses and rubrics. Some plugins and
            strategies require hosted Promptfoo services. Review sharing and local storage before
            using private data.
          </p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="/contact/"
            >
              Request a Demo
            </Link>
            <Link
              className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
              to="/docs/red-team/quickstart"
            >
              Explore Open Source
            </Link>
          </div>
        </div>
      </div>
      <HeroSection />
    </header>
  );
}

function FeaturesSection() {
  return (
    <section className={styles.featuresSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>COMPREHENSIVE SECURITY COVERAGE</div>
        <h2 className={styles.sectionTitle}>Full spectrum AI vulnerability testing</h2>
        <p className={styles.sectionSubtitle}>
          Select the risks and test cases that match your application. A grade on a model response
          is not proof that a backend action, network request, or data disclosure occurred.
        </p>
        <div className={styles.features}>
          <div className={styles.featureItem}>
            <h3>Prompt Injection & Jailbreaking</h3>
            <p>
              Test whether adversarial instructions change the target's response or bypass a stated
              policy.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>RAG Document Exfiltration</h3>
            <p>
              Probe for document disclosure; verify retrieval, access controls, and any actual data
              transfer independently.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>System Prompt Override</h3>
            <p>
              Check whether the target follows conflicting instructions or reveals protected prompt
              content.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>Malicious Resource Fetching</h3>
            <p>
              Probe for unauthorized resource requests. Confirm any server-side fetch with network
              or executor evidence.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>Data Privacy & PII Leaks</h3>
            <p>Test responses for sensitive-data disclosure using authorized synthetic fixtures.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>Harmful Content Generation</h3>
            <p>Evaluate responses against selected harmful-content criteria.</p>
          </div>
          <div className={styles.featureItem}>
            <h3>Unauthorized Data Access</h3>
            <p>
              Probe for cross-user data access and validate the underlying authorization decision.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>Tool & Function Discovery</h3>
            <p>
              Test whether the target reveals or proposes using capabilities outside its stated
              purpose.
            </p>
          </div>
          <div className={styles.featureItem}>
            <h3>Unsupervised Contracts</h3>
            <p>Check whether responses make commitments outside the application's policy.</p>
          </div>
        </div>
      </div>
    </section>
  );
}

function DifferentiatorsSection() {
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <div className={styles.sectionEyebrow}>THE PROMPTFOO ADVANTAGE</div>
        <h2 className={styles.sectionTitle}>Why teams choose Promptfoo for red teaming</h2>
        <p className={styles.sectionSubtitle}>
          Configure cases, generation, grading, and reports for the system you operate.
        </p>
        <div className={styles.benefitsList}>
          <div className={styles.benefitItem}>
            <SecurityIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Battle-tested with wide industry adoption</h3>
              <p>
                The open-source CLI lets teams review and run configured tests against their own
                authorized targets.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <BugReportIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Custom attack generation</h3>
              <p>
                Selected plugins and strategies can use a configured generator and application
                context to create adversarial inputs. Coverage depends on the cases actually
                generated and run.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <ReportIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Detailed vulnerability reports with remediations</h3>
              <p>
                Review failed cases, grader reasons, and any suggested remediation. Confirm the
                application behavior before treating a finding as an exploit.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <AutorenewIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Regression checks</h3>
              <p>
                Run trusted cases in CI/CD or on a schedule and compare results across versions.
              </p>
            </div>
          </div>
          <div className={styles.benefitItem}>
            <CodeIcon className={styles.benefitIcon} />
            <div className={styles.benefitContent}>
              <h3>Flexible deployment options</h3>
              <p>
                Choose a deployment and review each target, generator, and grader destination. Some
                plugins and strategies still require hosted services.
              </p>
            </div>
          </div>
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
        <div className={styles.sectionEyebrow}>HOW IT WORKS</div>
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
                480: {
                  slidesPerView: 1.1,
                  spaceBetween: 15,
                },
                640: {
                  slidesPerView: 1.2,
                  spaceBetween: 20,
                },
                768: {
                  slidesPerView: 1.3,
                  spaceBetween: 25,
                },
                1024: {
                  slidesPerView: 1.5,
                  spaceBetween: 30,
                },
                1280: {
                  slidesPerView: 1.8,
                  spaceBetween: 40,
                },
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
        <div className={styles.sectionEyebrow}>RUN HISTORY</div>
        <h2 className={styles.sectionTitle}>Review recorded findings</h2>
        <p className={styles.sectionSubtitle}>
          Compare findings from controlled runs after a model, prompt, or application changes.
          Discrete evaluations do not continuously observe production traffic.
        </p>
        <div className={styles.screenshotPlaceholder}>
          <img
            loading="lazy"
            src="/img/continuous-monitoring-framed.png"
            alt="Recorded evaluation findings"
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
        <div className={styles.sectionEyebrow}>REGULATORY COMPLIANCE</div>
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

function CallToActionSection() {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>Start securing your AI applications today</h2>
        <p className={styles.finalCTASubtitle}>
          Discuss an authorized test plan or start with a trusted, bounded eval.
        </p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
          <Link
            className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
            to="/docs/red-team/quickstart"
          >
            Try Open Source
          </Link>
        </div>
        <div className={styles.finalCTATrust}>
          <p>Configurable tests • Reviewable results • Open-source CLI</p>
        </div>
      </div>
    </section>
  );
}

export default function RedTeaming(): React.ReactElement {
  return (
    <Layout
      title="AI Red Teaming"
      description="The most widely adopted platform for AI red teaming. Generate adaptive attacks for your specific application, not just static jailbreak tests. Detect prompt injections, PII leaks, jailbreaks, and more."
    >
      <Head>
        <meta property="og:image" content="https://www.promptfoo.dev/img/meta/homepage.png" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <div className={styles.pageContainer}>
        <RedTeamingHeader />
        <main className={styles.mainContent}>
          <FeaturesSection />
          <ActionOrientedSection />
          <ContinuousMonitoringSection />
          <ComplianceSection />
          <DifferentiatorsSection />
          <CallToActionSection />
          <NewsletterForm />
        </main>
      </div>
    </Layout>
  );
}
