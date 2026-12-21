import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import {
  EventCard,
  EventDetails,
  EventFooter,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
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
        <section className={page.heroBanner}>
          <img
            src="/img/events/bsides-sf-2026.jpg"
            alt="BSides SF 2026"
            className={page.bannerImage}
          />
          <div className={page.bannerOverlay} />
          <div className={page.bannerContent}>
            <div className={page.badge}>
              <span className={page.badgeIcon}>🌉</span>
              BSidesSF 2026
            </div>
            <h1 className={page.heroTitle}>
              BSides <span className={page.highlight}>San Francisco</span>
            </h1>
            <div className={styles.heroMeta}>
              <span className={styles.heroDate}>March 21-22, 2026</span>
              <span className={styles.heroDivider}>•</span>
              <span className={styles.heroVenue}>San Francisco</span>
            </div>
          </div>
        </section>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              Our AI red teaming engineers spent two days on the floor running live demos of how
              Promptfoo secures AI applications—from pre-deployment testing to production
              monitoring.
            </p>

            <EventDetails date="March 21-22, 2026" location="San Francisco, CA" />
            <div className={styles.heroCtas}>
              <p className={styles.ctaBlurb}>Missed us at BSides SF?</p>
              <Link to="/contact" className={page.primaryCta}>
                Book a Demo
              </Link>
            </div>
          </div>
        </section>

        {/* Highlights Section */}
        <section id="highlights" className={styles.highlightsSection}>
          <div className={page.container}>
            <SectionHeader
              title="What to Expect"
              subtitle="Two days of community-driven AI security"
            />

            <div className={page.cardGrid}>
              <EventCard icon="🎯" title="AI Red Teaming">
                We compared notes on LLM attack vectors, jailbreak techniques, and wiring automated
                red teaming into an existing workflow.
              </EventCard>
              <EventCard icon="🤝" title="Conversations with AI Teams">
                We met AI security professionals working on evals, guardrails, and MCP security, and
                heard how they protect AI applications in production.
              </EventCard>
              <EventCard icon="🎬" title="Demos on the Floor">
                Quick-fire demos of the latest AI security research, tools, and techniques from our
                red teaming engineers.
              </EventCard>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaGrid}>
              <div className={page.ctaCard}>
                <h3 className={page.ctaCardTitle}>Want the same walkthrough?</h3>
                <p className={page.ctaCardText}>
                  Book time with our AI security and red teaming engineers and we'll run it against
                  your stack.
                </p>
                <Link to="/contact" className={page.primaryCta}>
                  Book a Demo
                </Link>
              </div>
              <div className={page.ctaCard}>
                <h3 className={page.ctaCardTitle}>Can't make it?</h3>
                <p className={page.ctaCardText}>Connect with our team and community on Discord.</p>
                <a
                  href="https://discord.gg/gHPS9jjfbs"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={page.secondaryCta}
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
