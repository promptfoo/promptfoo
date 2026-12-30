import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import {
  EventBanner,
  EventCard,
  EventDetails,
  EventFooter,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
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
        <EventBanner image="/img/events/rsa-2026.jpg" alt="RSA Conference 2026" icon="🛡️">
          RSA Conference <span className={page.highlight}>2026</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              We ran live demos of our AI security platform at RSAC—red teaming, evals, guardrails,
              and foundation model security reports for production AI applications.
            </p>

            <EventDetails date="March 23-26, 2026" location="Moscone Center, San Francisco" />

            <div className={styles.heroCtas}>
              <p className={styles.ctaBlurb}>Missed us at the show?</p>
              <Link to="/contact" className={page.primaryCta}>
                Book a Demo
              </Link>
            </div>
          </div>
        </section>

        {/* Highlights Section */}
        <section id="highlights" className={styles.highlightsSection}>
          <div className={page.container}>
            <SectionHeader title="What to Expect" subtitle="Highlights from RSA Conference 2026" />

            <div className={page.cardGrid}>
              <EventCard icon="🎯" title="AI Red Teaming">
                We demonstrated adversarial test workflows for AI applications.
              </EventCard>
              <EventCard icon="🤝" title="Conversations with AI Teams">
                We discussed evals, guardrails, and MCP security with teams working on AI
                applications.
              </EventCard>
              <EventCard icon="🎬" title="Demos on the Floor">
                Our engineers walked through the evaluation and red team workflows demonstrated at
                the conference.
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
                  Contact the team to discuss an authorized demo, target scope, and data
                  destinations.
                </p>
                <Link to="/contact" className={page.primaryCta}>
                  Book a Demo
                </Link>
              </div>
              <div className={page.ctaCard}>
                <h3 className={page.ctaCardTitle}>Can't make it?</h3>
                <p className={page.ctaCardText}>
                  Continue the discussion with our team and community on Discord.
                </p>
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
