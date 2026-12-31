import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import {
  EventBanner,
  EventCard,
  EventDetails,
  EventFooter,
  EventPoint,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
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
        <EventBanner image="/img/events/rsa-2025.jpg" alt="RSA Conference 2025" icon="🛡️">
          Enterprise <span className={page.highlight}>AI Security</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              We showcased AI red teaming capabilities at RSA Conference 2025, connecting with
              security leaders and demonstrating how enterprises protect their AI applications.
            </p>

            <EventDetails date="April 28 - May 1, 2025" location="Moscone Center, San Francisco" />

            <div className={page.heroCtas}>
              <a
                href="#recap"
                className={page.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#recap')}
              >
                View Recap
              </a>
              <Link to="/contact" className={page.secondaryCta}>
                Contact Us
              </Link>
            </div>
          </div>
        </section>

        {/* Recap Section */}
        <section id="recap" className={styles.recapSection}>
          <div className={page.container}>
            <SectionHeader title="Event Recap" subtitle="Highlights from RSA Conference 2025" />

            <div className={page.cardGrid}>
              <EventCard icon="🎯" title="Live AI Red Teaming">
                Demonstrated real-time AI vulnerability testing, showing how enterprises can
                identify and mitigate LLM security risks before deployment.
              </EventCard>
              <EventCard icon="🤝" title="Enterprise Connections">
                Connected with Fortune 500 security teams, discussing their AI security challenges
                and how Promptfoo helps protect production AI systems.
              </EventCard>
              <EventCard icon="📊" title="Research Sharing">
                Shared practical testing patterns: prompt injection regression tests, RAG data exfil
                probes, and how to operationalize red teaming in CI.
              </EventCard>
              <EventCard icon="🏆" title="Expo Floor Presence">
                Showcased our open-source AI security platform to the global security community at
                RSA Conference's expo floor.
              </EventCard>
            </div>
          </div>
        </section>

        {/* What We Showcased */}
        <section className={styles.showcaseSection}>
          <div className={page.container}>
            <SectionHeader
              title="What We Showcased"
              subtitle="Enterprise-grade AI security solutions"
            />

            <div className={page.pointsGrid}>
              <EventPoint number="01" title="OWASP Top 10 for LLMs">
                Selected tests mapped to OWASP Top 10 for LLM categories. A mapping does not
                establish complete vulnerability coverage.
              </EventPoint>
              <EventPoint number="02" title="Repeatable red-team checks">
                Run trusted cases from CI/CD and compare results across deployments. Passing cases
                do not establish that a deployment is protected from every threat.
              </EventPoint>
              <EventPoint number="03" title="Audit-Friendly Reporting">
                Detailed test logs and repeatable security checks, helping enterprises document AI
                security for governance and compliance reviews.
              </EventPoint>
              <EventPoint number="04" title="Custom Attack Vectors">
                Industry-specific attack simulations tailored to financial services, healthcare, and
                other regulated industries.
              </EventPoint>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>We Were Back for RSA 2026</h2>
              <p className={page.ctaText}>
                Promptfoo returned to RSA Conference 2026 in March. See what we showed on the floor,
                or get in touch for a walkthrough.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/events/rsa-2026" className={page.primaryCta}>
                  RSA 2026 Recap
                </Link>
                <Link to="/contact" className={page.secondaryCta}>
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
