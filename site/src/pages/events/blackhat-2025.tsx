import React from 'react';

import Link from '@docusaurus/Link';
import AssessmentIcon from '@mui/icons-material/Assessment';
import BugReportIcon from '@mui/icons-material/BugReport';
import SecurityIcon from '@mui/icons-material/Security';
import SpeedIcon from '@mui/icons-material/Speed';
import { VegasEventHead } from '@site/src/components/Events/EventHead';
import { CalendarIcon, DetailIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './blackhat-2025.module.css';

export default function BlackHat2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at Black Hat USA 2025"
      description="Promptfoo was at Black Hat USA 2025, booth #4712, with live demos of AI security testing and red teaming for enterprise LLM applications."
    >
      <VegasEventHead
        slug="blackhat-2025"
        title="Promptfoo at Black Hat USA 2025 | AI Security"
        description="Promptfoo was at booth #4712 at Black Hat USA 2025, Aug 5-7 in Las Vegas, with live demos of AI vulnerability testing, automated red teaming, and LLM security scanning."
        keywords="Black Hat USA 2025, AI security, LLM security, prompt injection, jailbreaking, red teaming, AI vulnerability testing, OWASP LLM Top 10"
        twitterDescription="Booth #4712 at Black Hat USA 2025. Live demos of AI vulnerability testing & automated red teaming. Aug 5-7, Las Vegas."
      />
      <main className={styles.blackhatPage}>
        {/* Hero Section */}
        <section className={styles.hero}>
          <div className={styles.heroBackground}>
            <div className={styles.heroContent}>
              <div className={styles.badge}>Black Hat USA 2025</div>
              <h1 className={styles.heroTitle}>
                Promptfoo at <span className={styles.highlight}>Black Hat USA 2025</span>
              </h1>
              <p className={styles.heroSubtitle}>
                We were at Black Hat USA demonstrating evaluation and red team workflows for AI
                applications.
              </p>
              <div className={styles.heroButtons}>
                <a
                  href="#schedule-demo"
                  className={styles.primaryButton}
                  onClick={(e) => handleSmoothScroll(e, '#schedule-demo')}
                >
                  Book a Demo
                </a>
                <a
                  href="#learn-more"
                  className={styles.secondaryButton}
                  onClick={(e) => handleSmoothScroll(e, '#learn-more')}
                >
                  Learn More
                </a>
              </div>
              <div className={styles.eventDetails}>
                <div className={styles.detail}>
                  <CalendarIcon className={styles.icon} />
                  <span>August 5-7, 2025</span>
                </div>
                <div className={styles.detail}>
                  <LocationIcon className={styles.icon} />
                  <span>Mandalay Bay, Las Vegas</span>
                </div>
                <div className={styles.detail}>
                  <DetailIcon name="building" className={styles.icon} />
                  <span>Booth #4712</span>
                </div>
              </div>
              <div className={styles.eventDetails} style={{ marginTop: '1rem' }}>
                <div className={styles.detail}>
                  <DetailIcon name="document" className={styles.icon} />
                  <span style={{ fontWeight: 'bold', color: '#ff6b6b' }}>
                    <Link
                      to="https://www.blackhat.com/us-25/arsenal/schedule/index.html#promptfoo-44648"
                      style={{ color: 'inherit' }}
                    >
                      Arsenal Labs - Aug 6
                    </Link>
                    {' & '}
                    <Link
                      to="https://www.blackhat.com/us-25/arsenal/schedule/#promptfoo-47875"
                      style={{ color: 'inherit' }}
                    >
                      7
                    </Link>
                  </span>
                </div>
                <div className={styles.detail}>
                  <DetailIcon name="microphone" className={styles.icon} />
                  <span style={{ fontWeight: 'bold', color: '#ff6b6b' }}>
                    AI Stage Talk: Aug 6, 1:30 PM
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* What We'll Show Section */}
        <section className={styles.demoSection} id="learn-more">
          <div className={styles.demoBackground}>
            <div className={styles.demoContainer}>
              <div className={styles.demoHeader}>
                <h2 className={styles.demoTitle}>Live From Vegas</h2>
              </div>
              <div className={styles.demoGrid}>
                <div className={styles.demoCard} data-demo="1">
                  <div className={styles.demoCardInner}>
                    <div className={styles.demoIconWrapper}>
                      <SecurityIcon className={styles.demoIcon} />
                      <div className={styles.demoIconGlow} />
                    </div>
                    <div className={styles.demoContent}>
                      <h3>Real-Time Attack Demonstrations</h3>
                      <p>
                        Our security researchers demonstrated prompt injection, jailbreaking, and
                        data exfiltration attacks, and how Promptfoo detects these threats early,
                        reproduces them in testing, and tracks fixes over time.
                      </p>
                      <div className={styles.demoTag}>LIVE DEMO</div>
                    </div>
                  </div>
                  <div className={styles.demoCardBorder} />
                </div>
                <div className={styles.demoCard} data-demo="2">
                  <div className={styles.demoCardInner}>
                    <div className={styles.demoIconWrapper}>
                      <BugReportIcon className={styles.demoIcon} />
                      <div className={styles.demoIconGlow} />
                    </div>
                    <div className={styles.demoContent}>
                      <h3>AI-Powered Red Team Automation</h3>
                      <p>
                        We showed how selected generators and strategies can create probes for a
                        configured application. Counts, calls, and findings depend on the setup;
                        response grades do not prove an exploit occurred.
                      </p>
                      <div className={styles.demoTag}>INTERACTIVE</div>
                    </div>
                  </div>
                  <div className={styles.demoCardBorder} />
                </div>
                <div className={styles.demoCard} data-demo="3">
                  <div className={styles.demoCardInner}>
                    <div className={styles.demoIconWrapper}>
                      <SpeedIcon className={styles.demoIcon} />
                      <div className={styles.demoIconGlow} />
                    </div>
                    <div className={styles.demoContent}>
                      <h3>Seamless CI/CD Security Integration</h3>
                      <p>
                        We demoed GitHub Actions, GitLab CI, and Jenkins integrations for running
                        trusted evaluation cases during development.
                      </p>
                      <div className={styles.demoTag}>HANDS-ON</div>
                    </div>
                  </div>
                  <div className={styles.demoCardBorder} />
                </div>
                <div className={styles.demoCard} data-demo="4">
                  <div className={styles.demoCardInner}>
                    <div className={styles.demoIconWrapper}>
                      <AssessmentIcon className={styles.demoIcon} />
                      <div className={styles.demoIconGlow} />
                    </div>
                    <div className={styles.demoContent}>
                      <h3>Risk reporting</h3>
                      <p>
                        We showed reports organized by selected OWASP, NIST, or EU AI Act
                        categories. Those mappings summarize test evidence; they do not establish
                        compliance.
                      </p>
                      <div className={styles.demoTag}>SHOWCASE</div>
                    </div>
                  </div>
                  <div className={styles.demoCardBorder} />
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className={styles.calendarSection} id="schedule-demo">
          <div className={styles.container}>
            <h2 className={styles.sectionTitle}>Request a demo after Black Hat</h2>
            <p className={styles.calendarSubtitle}>
              Black Hat USA 2025 has ended. Contact us for a demo of Promptfoo’s LLM testing tools.
            </p>
            <div className={styles.calendarWrapper}>
              <Link to="/contact" className={styles.primaryButton}>
                Book a demo
              </Link>
            </div>
          </div>
        </section>

        {/* Why Meet Us Section */}
        <section className={styles.whySection}>
          <div className={styles.container}>
            <h2 className={styles.sectionTitle}>Why Security Teams Choose Promptfoo</h2>
            <div className={styles.statsGrid}>
              <div className={styles.stat}>
                <div className={styles.statNumber}>CLI</div>
                <div className={styles.statLabel}>Open-source project</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>Tests</div>
                <div className={styles.statLabel}>Configured evals</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>#4712</div>
                <div className={styles.statLabel}>AI Zone Pavilion</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>Aug 6–7</div>
                <div className={styles.statLabel}>Business Hall</div>
              </div>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.finalCta}>
          <div className={styles.container}>
            <h2>Don't Leave Your AI Vulnerable</h2>
            <p>Talk with the team about a test setup for your application.</p>
            <div className={styles.ctaButtons}>
              <a
                href="#schedule-demo"
                className={styles.primaryButton}
                onClick={(e) => handleSmoothScroll(e, '#schedule-demo')}
              >
                Book a demo
              </a>
              <Link to="/security" className={styles.secondaryButton}>
                Explore Our Security Platform
              </Link>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
