import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import { EventFooter, EventStat } from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import summit from '../../components/Events/SummitPage.module.css';
import { SITE_CONSTANTS } from '../../constants';
import { scrollToEventRecap as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './gartner-security-2026.module.css';

export default function GartnerSecurity2026(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at Gartner Security & Risk Management Summit 2026"
      description="Recap of Promptfoo at Gartner Security & Risk Management Summit 2026: briefings on continuous red teaming, guardrails, and executive reporting."
    >
      <Head>
        <meta
          property="og:title"
          content="Promptfoo at Gartner Security & Risk Management Summit 2026"
        />
        <meta
          property="og:description"
          content="Recap of Promptfoo at Gartner Security 2026: briefings on continuous red teaming, guardrails, and executive reporting. Jun 1-3, National Harbor MD."
        />
        <meta
          property="og:image"
          content="https://www.promptfoo.dev/img/events/gartner-security-2026.jpg"
        />
        <meta property="og:url" content="https://www.promptfoo.dev/events/gartner-security-2026" />
        <meta property="og:type" content="website" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta
          name="twitter:title"
          content="Promptfoo at Gartner Security & Risk Management Summit 2026"
        />
        <meta
          name="twitter:description"
          content="Recap of Promptfoo at Gartner Security 2026. Enterprise AI security, analyst briefings, and CISO discussions."
        />
        <meta
          name="twitter:image"
          content="https://www.promptfoo.dev/img/events/gartner-security-2026.jpg"
        />
        <meta
          name="keywords"
          content="Gartner Security 2026, risk management summit, AI security, enterprise security, CISO, Washington DC, AI governance"
        />
        <link rel="canonical" href="https://www.promptfoo.dev/events/gartner-security-2026" />
      </Head>

      <main className={styles.gartnerPage}>
        {/* Hero Section */}
        <section className={summit.hero}>
          <div className={styles.heroBackground}>
            <div className={summit.heroContent}>
              <div className={styles.badge}>Gartner Security & Risk Management Summit 2026</div>
              <h1 className={summit.heroTitle}>
                Make AI Risk
                <br />
                <span className={summit.highlight}>Measurable</span>
              </h1>
              <p className={summit.heroSubtitle}>
                We met with teams building AI security programs and mapped the move from ad hoc
                testing to continuous coverage: demos of automated red teaming, runtime guardrails,
                and reporting security leadership can track.
              </p>
              {/* Risk Meter Animation */}
              <div className={styles.riskMeterContainer}>
                <div className={styles.riskMeter}>
                  <span className={styles.riskMeterLabel}>Risk Coverage</span>
                  <div className={styles.riskMeterBars}>
                    <div className={styles.riskBar} />
                    <div className={styles.riskBar} />
                    <div className={styles.riskBar} />
                    <div className={styles.riskBar} />
                    <div className={styles.riskBar} />
                  </div>
                  <span className={styles.riskMeterStatus}>Monitoring</span>
                </div>
              </div>
              <div className={summit.heroButtons}>
                <a
                  href="#learn-more"
                  className={summit.primaryButton}
                  onClick={(e) => handleSmoothScroll(e, '#learn-more')}
                >
                  Learn More
                </a>
                <Link to="/contact" className={summit.secondaryButton}>
                  Book a Briefing
                </Link>
              </div>
              <div className={summit.eventDetails}>
                <div className={summit.detail}>
                  <CalendarIcon className={summit.icon} />
                  <span>June 1-3, 2026</span>
                </div>
                <div className={summit.detail}>
                  <LocationIcon className={summit.icon} />
                  <span>National Harbor, MD</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* What to Expect Section */}
        <section className={summit.featureSection} id="learn-more">
          <div className={summit.container}>
            <div className={summit.sectionHeader}>
              <h2 className={summit.sectionTitle}>What to Expect</h2>
              <p className={summit.sectionSubtitle}>
                Tools and frameworks for security leaders building AI governance programs.
              </p>
            </div>
            <div className={summit.featureGrid}>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>📊</div>
                <h3>Operationalize AI Security</h3>
                <p>
                  How to move from ad hoc testing to structured coverage that tracks risk reduction
                  over time.
                </p>
              </div>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>📋</div>
                <h3>Executive-ready Reporting</h3>
                <p>
                  Dashboards and artifacts that translate technical findings into board-level
                  summaries.
                </p>
              </div>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>🎯</div>
                <h3>Briefings and Architecture Reviews</h3>
                <p>
                  Teams walked through their program design with us and left with specific
                  recommendations.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Stats Section */}
        <section className={summit.statsSection}>
          <div className={summit.container}>
            <div className={summit.statsGrid}>
              <EventStat label="Developers">{SITE_CONSTANTS.USER_COUNT_DISPLAY}+</EventStat>
              <EventStat label="Fortune 500 Companies">
                {SITE_CONSTANTS.FORTUNE_500_COUNT}
              </EventStat>
              <EventStat label="National Harbor, MD">Jun 1-3</EventStat>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={summit.ctaSection}>
          <div className={summit.container}>
            <div className={summit.ctaContent}>
              <h2 className={summit.ctaTitle}>Missed us at the summit?</h2>
              <p className={summit.ctaText}>
                Reach out to book a demo or an architecture review with our team.
              </p>
              <div className={summit.ctaButtons}>
                <Link to="/contact" className={summit.primaryButton}>
                  Schedule a Meeting
                </Link>
                <Link to="https://discord.gg/gHPS9jjfbs" className={summit.secondaryButton}>
                  Join our Discord
                </Link>
              </div>
            </div>
          </div>
        </section>

        <EventFooter className={styles.footerNav} />
      </main>
    </Layout>
  );
}
