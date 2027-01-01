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
import styles from './humanx-2026.module.css';

export default function HumanX2026(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at HumanX 2026"
      description="Recap of Promptfoo at HumanX 2026: how AI leaders evaluate and secure LLM apps and agents without slowing teams down."
    >
      <Head>
        <meta property="og:title" content="Promptfoo at HumanX 2026 | AI Security" />
        <meta
          property="og:description"
          content="Recap of Promptfoo at HumanX 2026: how AI leaders evaluate and secure LLM apps and agents without slowing teams down. Apr 6-9, Moscone Center South, SF."
        />
        <meta property="og:image" content="https://www.promptfoo.dev/img/events/humanx-2026.jpg" />
        <meta property="og:url" content="https://www.promptfoo.dev/events/humanx-2026" />
        <meta property="og:type" content="website" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="Promptfoo at HumanX 2026 | AI Security" />
        <meta
          name="twitter:description"
          content="Recap of Promptfoo at HumanX 2026. AI security demos, enterprise solutions, and conversations with AI leaders."
        />
        <meta name="twitter:image" content="https://www.promptfoo.dev/img/events/humanx-2026.jpg" />
        <meta
          name="keywords"
          content="HumanX 2026, AI conference, AI security, LLM security, enterprise AI, San Francisco, AI leadership"
        />
        <link rel="canonical" href="https://www.promptfoo.dev/events/humanx-2026" />
      </Head>

      <main className={styles.humanxPage}>
        {/* Hero Section */}
        <section className={summit.hero}>
          {/* Floating Neural Nodes */}
          <div className={styles.neuralNodes}>
            <div className={styles.node} />
            <div className={styles.node} />
            <div className={styles.node} />
            <div className={styles.node} />
            <div className={styles.node} />
          </div>
          <div className={styles.heroBackground}>
            <div className={summit.heroContent}>
              <div className={styles.badge}>HumanX 2026</div>
              <h1 className={summit.heroTitle}>
                Ship AI
                <br />
                <span className={summit.highlight}>You Can Trust</span>
              </h1>
              <p className={summit.heroSubtitle}>
                AI is moving fast. Security and evaluation have to keep up. At HumanX we ran live
                demos on testing and securing LLM features across copilots, RAG, and agents, before
                launch and continuously in production.
              </p>
              {/* AI Thinking Animation */}
              <div className={styles.aiThinkingContainer}>
                <div className={styles.aiThinking}>
                  <span>Evaluation illustration</span>
                  <div className={styles.aiThinkingDots}>
                    <div className={styles.aiThinkingDot} />
                    <div className={styles.aiThinkingDot} />
                    <div className={styles.aiThinkingDot} />
                  </div>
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
                  Book a Demo
                </Link>
              </div>
              <div className={summit.eventDetails}>
                <div className={summit.detail}>
                  <CalendarIcon className={summit.icon} />
                  <span>April 6-9, 2026</span>
                </div>
                <div className={summit.detail}>
                  <LocationIcon className={summit.icon} />
                  <span>Moscone Center South, San Francisco</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* What We'll Show Section */}
        <section className={summit.featureSection} id="learn-more">
          <div className={summit.container}>
            <div className={summit.sectionHeader}>
              <h2 className={summit.sectionTitle}>What to Expect</h2>
              <p className={summit.sectionSubtitle}>Practical workflows for AI teams.</p>
            </div>
            <div className={summit.featureGrid}>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>📊</div>
                <h3>Evals That Measure What Matters</h3>
                <p>
                  Reliability, safety, and policy adherence, with repeatable benchmarks you can
                  track over time.
                </p>
              </div>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>🎯</div>
                <h3>Red Teaming for Agents and Tools</h3>
                <p>
                  Find risky actions, data exfiltration paths, and permission misuse before your
                  users do.
                </p>
              </div>
              <div className={summit.featureCard}>
                <div className={summit.cardIcon}>📋</div>
                <h3>Governance Without Bottlenecks</h3>
                <p>
                  Turn testing results into auditable artifacts that support reviews, approvals, and
                  rollouts.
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
              <EventStat label="San Francisco">Apr 6-9</EventStat>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={summit.ctaSection}>
          <div className={summit.container}>
            <div className={summit.ctaContent}>
              <h2 className={summit.ctaTitle}>Missed us at HumanX?</h2>
              <p className={summit.ctaText}>
                Book a short demo and we'll map a testing plan to your AI roadmap.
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
