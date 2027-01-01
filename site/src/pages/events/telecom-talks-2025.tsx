import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import { DetailIcon } from '@site/src/components/Events/EventIcons';
import {
  EventBanner,
  EventCard,
  EventDetails,
  EventFooter,
  EventStat,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './telecom-talks-2025.module.css';

export default function TelecomTalks2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Telecom Talks 2025"
      description="Promptfoo at Telecom Talks 2025. Ian Webster on stage with Swisscom Outpost discussing AI security in telecommunications."
    >
      <EventHead
        slug="telecom-talks-2025"
        title="Promptfoo at Telecom Talks 2025"
        description="AI security for telecommunications. Ian Webster joined Swisscom Outpost on stage at Telecom Talks 2025 in Menlo Park."
        keywords="Telecom Talks 2025, telecommunications security, AI security, LLM security, Swisscom, 5G security"
      />

      <main className={styles.telecomPage}>
        <EventBanner image="/img/events/telecom-talks-2025.jpg" alt="Telecom Talks 2025" icon="📡">
          Securing the <span className={page.highlight}>Signal</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              AI security meets telecom. Ian Webster joined Swisscom Outpost on stage to discuss
              practical GenAI security challenges for real deployments.
            </p>

            <EventDetails date="April 9, 2025" location="SRI International, Menlo Park">
              <div className={page.detail}>
                <DetailIcon name="microphone" className={page.icon} />
                <span>On Stage with Swisscom Outpost</span>
              </div>
            </EventDetails>

            <div className={page.heroCtas}>
              <a
                href="#session"
                className={page.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#session')}
              >
                View Session
              </a>
              <Link to="/docs/red-team/" className={page.secondaryCta}>
                Explore Red Teaming
              </Link>
            </div>
          </div>
        </section>

        {/* Terminal Event Log */}
        <section className={styles.terminalSection}>
          <div className={page.container}>
            <div className={styles.terminal}>
              <div className={styles.terminalHeader}>
                <div className={styles.terminalDots}>
                  <span />
                  <span />
                  <span />
                </div>
                <span className={styles.terminalTitle}>event.log</span>
              </div>
              <div className={styles.terminalBody}>
                <div className={styles.logLine}>
                  <span className={styles.timestamp}>[CONNECTED]</span>
                  <span className={styles.logSuccess}>LOCATION</span>
                  <span className={styles.logText}>Telecom Talks 2025 • SRI International</span>
                </div>
                <div className={styles.logLine}>
                  <span className={styles.timestamp}>[SESSION]</span>
                  <span className={styles.logInfo}>PANEL</span>
                  <span className={styles.logText}>
                    GenAI security challenges with Swisscom Outpost
                  </span>
                </div>
                <div className={styles.logLine}>
                  <span className={styles.timestamp}>[DEMO]</span>
                  <span className={styles.logWarning}>LIVE</span>
                  <span className={styles.logText}>LLM red teaming concepts and failure modes</span>
                </div>
                <div className={styles.logLine}>
                  <span className={styles.timestamp}>[NETWORK]</span>
                  <span className={styles.logSuccess}>CONNECT</span>
                  <span className={styles.logText}>
                    Conversations with telecom security leaders
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Session Section */}
        <section id="session" className={styles.sessionSection}>
          <div className={page.container}>
            <SectionHeader title="The Session" />
            <div className={styles.sessionCard}>
              <div className={styles.sessionMeta}>
                <span className={styles.sessionBadge}>Joint Presentation</span>
                <span className={styles.sessionTime}>
                  April 9, 2025 • SRI International, Menlo Park
                </span>
              </div>
              <h3 className={styles.sessionTitle}>AI Security in Telecommunications</h3>
              <p className={styles.sessionDescription}>
                Ian Webster joined Swisscom's security team on stage to discuss the unique
                challenges of securing AI systems in telecommunications infrastructure. From
                customer service chatbots to network operations assistants, telecom companies are
                deploying LLMs at scale—and facing new security challenges.
              </p>
              <div className={styles.sessionSpeakers}>
                <div className={styles.speaker}>
                  <div className={styles.speakerAvatar}>IW</div>
                  <div>
                    <div className={styles.speakerName}>Ian Webster</div>
                    <div className={styles.speakerCompany}>Promptfoo</div>
                  </div>
                </div>
                <div className={styles.speakerDivider}>+</div>
                <div className={styles.speaker}>
                  <div className={styles.speakerAvatar}>SC</div>
                  <div>
                    <div className={styles.speakerName}>Swisscom Outpost</div>
                    <div className={styles.speakerCompany}>Security Team</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Telecom Challenges Section */}
        <section className={styles.challengesSection}>
          <div className={page.container}>
            <SectionHeader
              title="Telecom Security Challenges"
              subtitle="Why AI security is critical for the telecommunications industry."
            />
            <div className={page.cardGrid}>
              <EventCard icon="🌐" title="5G & Edge Computing">
                AI at the network edge introduces new attack surfaces. From base stations to
                customer premises equipment, LLMs are everywhere.
              </EventCard>
              <EventCard icon="🔌" title="API Exposure">
                Telecom APIs increasingly use AI for routing, fraud detection, and customer service.
                Each endpoint is a potential vulnerability.
              </EventCard>
              <EventCard icon="📱" title="Customer Data">
                Call records, location data, billing information. AI systems processing this data
                need rigorous security testing.
              </EventCard>
              <EventCard icon="⚡" title="Critical Infrastructure">
                Networks that power emergency services, hospitals, and financial systems. The stakes
                for AI security couldn't be higher.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Key Discussions */}
        <section className={styles.discussionsSection}>
          <div className={page.container}>
            <SectionHeader title="Key Discussions" />
            <div className={styles.discussionsList}>
              <div className={styles.discussionItem}>
                <div className={styles.discussionNumber}>01</div>
                <div className={styles.discussionContent}>
                  <h3>Carrier-Grade LLM Security</h3>
                  <p>
                    How major telecom providers are approaching AI security at scale, including
                    lessons learned from early deployments and best practices emerging across the
                    industry.
                  </p>
                </div>
              </div>
              <div className={styles.discussionItem}>
                <div className={styles.discussionNumber}>02</div>
                <div className={styles.discussionContent}>
                  <h3>Network API Protection</h3>
                  <p>
                    Strategies for securing AI-powered network APIs against prompt injection, data
                    exfiltration, and unauthorized access attempts.
                  </p>
                </div>
              </div>
              <div className={styles.discussionItem}>
                <div className={styles.discussionNumber}>03</div>
                <div className={styles.discussionContent}>
                  <h3>Regulatory Compliance</h3>
                  <p>
                    Navigating GDPR, telecommunications regulations, and emerging AI governance
                    frameworks while deploying innovative AI solutions.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Signal Stats */}
        <section className={styles.statsSection}>
          <div className={page.container}>
            <div className={page.statsGrid}>
              <EventStat label="Day">1</EventStat>
              <EventStat label="Attendees">200+</EventStat>
              <EventStat label="Latency to Security">0ms</EventStat>
              <EventStat label="Speed">5G</EventStat>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>Establish Connection</h2>
              <p className={page.ctaText}>
                Ready to secure your telecom AI deployments? Start testing with Promptfoo's
                open-source red teaming framework.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/docs/red-team/quickstart/" className={page.primaryCta}>
                  Get Started
                </Link>
                <Link to="https://github.com/promptfoo/promptfoo" className={page.secondaryCta}>
                  View Source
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
