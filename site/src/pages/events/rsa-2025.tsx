import React from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './rsa-2025.module.css';

export default function RSA2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at RSA Conference 2025"
      description="Recap of Promptfoo at RSA Conference 2025. AI red teaming demos and enterprise AI security discussions."
    >
      <EventHead
        slug="rsa-2025"
        title="Promptfoo at RSA Conference 2025"
        description="Recap of Promptfoo at RSA Conference 2025. AI red teaming demos and enterprise security."
        keywords="RSA Conference 2025, AI security, LLM security, enterprise security, San Francisco, red teaming"
      />

      <main className={styles.rsaPage}>
        {/* Hero Banner */}
        <section className={layout.heroBanner}>
          <img
            src="/img/events/rsa-2025.jpg"
            alt="RSA Conference 2025"
            className={layout.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={layout.badgeIcon}>🛡️</span>
              RSA Conference 2025
            </div>
            <h1 className={layout.heroTitle}>
              Enterprise <span className={styles.highlight}>AI Security</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              We showcased AI red teaming capabilities at RSA Conference 2025, connecting with
              security leaders and demonstrating how enterprises protect their AI applications.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <CalendarIcon className={styles.icon} />
                <span>April 28 - May 1, 2025</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>Moscone Center, San Francisco</span>
              </div>
            </div>

            <div className={layout.heroCtas}>
              <a
                href="#recap"
                className={styles.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#recap')}
              >
                View Recap
              </a>
              <Link to="/contact" className={styles.secondaryCta}>
                Contact Us
              </Link>
            </div>
          </div>
        </section>

        {/* Recap Section */}
        <section id="recap" className={styles.recapSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>Event Recap</h2>
              <p className={styles.sectionSubtitle}>Highlights from RSA Conference 2025</p>
            </div>

            <div className={styles.recapGrid}>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🎯</div>
                <h3>Live AI Red Teaming</h3>
                <p>
                  Demonstrated real-time AI vulnerability testing, showing how enterprises can
                  identify and mitigate LLM security risks before deployment.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🤝</div>
                <h3>Enterprise Connections</h3>
                <p>
                  Connected with Fortune 500 security teams, discussing their AI security challenges
                  and how Promptfoo helps protect production AI systems.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>📊</div>
                <h3>Research Sharing</h3>
                <p>
                  Shared practical testing patterns: prompt injection regression tests, RAG data
                  exfil probes, and how to operationalize red teaming in CI.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🏆</div>
                <h3>Expo Floor Presence</h3>
                <p>
                  Showcased our open-source AI security platform to the global security community at
                  RSA Conference's expo floor.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* What We Showcased */}
        <section className={styles.showcaseSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>What We Showcased</h2>
              <p className={styles.sectionSubtitle}>Enterprise-grade AI security solutions</p>
            </div>

            <div className={styles.showcaseGrid}>
              <div className={styles.showcaseItem}>
                <div className={styles.showcaseNumber}>01</div>
                <h3>OWASP Top 10 for LLMs</h3>
                <p>
                  Complete coverage of the OWASP Top 10 vulnerabilities for Large Language Models,
                  with automated detection and remediation guidance.
                </p>
              </div>
              <div className={styles.showcaseItem}>
                <div className={styles.showcaseNumber}>02</div>
                <h3>Continuous Red Teaming</h3>
                <p>
                  CI/CD integration for continuous AI security testing, ensuring every deployment is
                  protected against emerging threats.
                </p>
              </div>
              <div className={styles.showcaseItem}>
                <div className={styles.showcaseNumber}>03</div>
                <h3>Audit-Friendly Reporting</h3>
                <p>
                  Detailed test logs and repeatable security checks, helping enterprises document AI
                  security for governance and compliance reviews.
                </p>
              </div>
              <div className={styles.showcaseItem}>
                <div className={styles.showcaseNumber}>04</div>
                <h3>Custom Attack Vectors</h3>
                <p>
                  Industry-specific attack simulations tailored to financial services, healthcare,
                  and other regulated industries.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={layout.container}>
            <div className={styles.ctaContent}>
              <h2 className={layout.ctaTitle}>We Were Back for RSA 2026</h2>
              <p className={layout.ctaText}>
                Promptfoo returned to RSA Conference 2026 in March. See what we showed on the floor,
                or get in touch for a walkthrough.
              </p>
              <div className={layout.ctaButtons}>
                <Link to="/events/rsa-2026" className={styles.primaryCta}>
                  RSA 2026 Recap
                </Link>
                <Link to="/contact" className={styles.secondaryCta}>
                  Get in Touch
                </Link>
              </div>
            </div>
          </div>
        </section>

        <EventFooter />
      </main>
    </Layout>
  );
}
