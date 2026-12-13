import React from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import styles from './rsa-2026.module.css';

export default function RSA2026(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at RSA Conference 2026"
      description="Recap of Promptfoo at RSA Conference 2026. Live AI red teaming demos, security consultations, and enterprise AI security discussions in San Francisco."
    >
      <EventHead
        slug="rsa-2026"
        title="Promptfoo at RSA Conference 2026"
        description="Recap of Promptfoo at RSA Conference 2026. Live AI red teaming demos and enterprise security."
        keywords="RSA Conference 2026, AI security, LLM security, enterprise security, San Francisco, red teaming"
      />

      <main className={styles.rsaPage}>
        {/* Hero Banner */}
        <section className={layout.heroBanner}>
          <img
            src="/img/events/rsa-2026.jpg"
            alt="RSA Conference 2026"
            className={layout.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={layout.badgeIcon}>🛡️</span>
              RSA Conference 2026
            </div>
            <h1 className={layout.heroTitle}>
              RSA Conference <span className={styles.highlight}>2026</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              We ran live demos of our AI security platform at RSAC—red teaming, evals, guardrails,
              and foundation model security reports for production AI applications.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <CalendarIcon className={styles.icon} />
                <span>March 23-26, 2026</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>Moscone Center, San Francisco</span>
              </div>
            </div>

            <div className={styles.heroCtas}>
              <p className={styles.ctaBlurb}>Missed us at the show?</p>
              <Link to="/contact" className={styles.primaryCta}>
                Book a Demo
              </Link>
            </div>
          </div>
        </section>

        {/* Highlights Section */}
        <section id="highlights" className={styles.highlightsSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>What to Expect</h2>
              <p className={styles.sectionSubtitle}>Highlights from RSA Conference 2026</p>
            </div>

            <div className={styles.highlightsGrid}>
              <div className={styles.highlightCard}>
                <div className={styles.highlightIcon}>🎯</div>
                <h3>AI Red Teaming</h3>
                <p>
                  Live demos of LLM attack vectors and jailbreak techniques, plus how teams wire
                  automated red teaming into their workflow.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={styles.highlightIcon}>🤝</div>
                <h3>Conversations with AI Teams</h3>
                <p>
                  We talked with security professionals working on evals, guardrails, and MCP
                  security about how they protect AI applications in production.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={styles.highlightIcon}>🎬</div>
                <h3>Demos on the Floor</h3>
                <p>
                  Quick-fire walkthroughs of the latest AI security research, tools, and techniques
                  from our red teaming engineers.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={layout.container}>
            <div className={styles.ctaGrid}>
              <div className={styles.ctaCard}>
                <h3 className={styles.ctaCardTitle}>Want the same walkthrough?</h3>
                <p className={styles.ctaCardText}>
                  Book time with our AI security and red teaming engineers and we'll run it against
                  your stack.
                </p>
                <Link to="/contact" className={styles.primaryCta}>
                  Book a Demo
                </Link>
              </div>
              <div className={styles.ctaCard}>
                <h3 className={styles.ctaCardTitle}>Can't make it?</h3>
                <p className={styles.ctaCardText}>
                  Join our Discord community to connect with our team and our community.
                </p>
                <a
                  href="https://discord.gg/gHPS9jjfbs"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.secondaryCta}
                >
                  Join our Discord
                </a>
              </div>
            </div>
          </div>
        </section>

        <EventFooter />
      </main>
    </Layout>
  );
}
