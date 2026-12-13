import React from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import styles from './bsides-sf-2026.module.css';

export default function BSidesSF2026(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at BSides SF 2026"
      description="Recap of Promptfoo at BSides San Francisco 2026. Community connections, AI security workshops, and hacker culture during RSA week."
    >
      <EventHead
        slug="bsides-sf-2026"
        title="Promptfoo at BSides SF 2026"
        description="Recap of Promptfoo at BSides San Francisco 2026. Community-driven security and AI workshops."
        keywords="BSides SF 2026, BSides San Francisco, security conference, AI security, hacker community, RSA week"
      />

      <main className={styles.bsidesPage}>
        {/* Hero Banner */}
        <section className={layout.heroBanner}>
          <img
            src="/img/events/bsides-sf-2026.jpg"
            alt="BSides SF 2026"
            className={layout.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={layout.badgeIcon}>🌉</span>
              BSidesSF 2026
            </div>
            <h1 className={layout.heroTitle}>
              BSides <span className={styles.highlight}>San Francisco</span>
            </h1>
            <div className={styles.heroMeta}>
              <span className={styles.heroDate}>March 21-22, 2026</span>
              <span className={styles.heroDivider}>•</span>
              <span className={styles.heroVenue}>San Francisco</span>
            </div>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              Our AI red teaming engineers spent two days on the floor running live demos of how
              Promptfoo secures AI applications—from pre-deployment testing to production
              monitoring.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <CalendarIcon className={styles.icon} />
                <span>March 21-22, 2026</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>San Francisco, CA</span>
              </div>
            </div>
            <div className={styles.heroCtas}>
              <p className={styles.ctaBlurb}>Missed us at BSides SF?</p>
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
              <p className={styles.sectionSubtitle}>Two days of community-driven AI security</p>
            </div>

            <div className={styles.highlightsGrid}>
              <div className={styles.highlightCard}>
                <div className={layout.cardIcon}>🎯</div>
                <h3>AI Red Teaming</h3>
                <p>
                  We compared notes on LLM attack vectors, jailbreak techniques, and wiring
                  automated red teaming into an existing workflow.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={layout.cardIcon}>🤝</div>
                <h3>Conversations with AI Teams</h3>
                <p>
                  We met AI security professionals working on evals, guardrails, and MCP security,
                  and heard how they protect AI applications in production.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={layout.cardIcon}>🎬</div>
                <h3>Demos on the Floor</h3>
                <p>
                  Quick-fire demos of the latest AI security research, tools, and techniques from
                  our red teaming engineers.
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
