import React from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './bsides-sf-2025.module.css';

export default function BSidesSF2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at BSides SF 2025"
      description="Recap of Promptfoo at BSides San Francisco 2025. Community connections and AI security discussions during RSA week."
    >
      <EventHead
        slug="bsides-sf-2025"
        title="Promptfoo at BSides SF 2025"
        description="Recap of Promptfoo at BSides San Francisco 2025. Community-driven security and AI discussions."
        keywords="BSides SF 2025, BSides San Francisco, security conference, AI security, hacker community, RSA week"
      />

      <main className={styles.bsidesPage}>
        {/* Hero Banner */}
        <section className={layout.heroBanner}>
          <img
            src="/img/events/bsides-sf-2025.jpg"
            alt="BSides SF 2025"
            className={layout.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={layout.badgeIcon}>🌉</span>
              BSides SF 2025
            </div>
            <h1 className={layout.heroTitle}>
              Community <span className={styles.highlight}>First</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              We connected with the security community at BSides San Francisco 2025, the grassroots
              conference that brings hackers together during RSA week.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <CalendarIcon className={styles.icon} />
                <span>April 26-27, 2025</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>City View at Metreon, SF</span>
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
              <Link to="/events" className={styles.secondaryCta}>
                All Events
              </Link>
            </div>
          </div>
        </section>

        {/* Recap Section */}
        <section id="recap" className={styles.recapSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>Event Recap</h2>
              <p className={styles.sectionSubtitle}>The best of BSides SF 2025</p>
            </div>

            <div className={styles.recapGrid}>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🤝</div>
                <h3>Community Connections</h3>
                <p>
                  Met with security researchers, bug bounty hunters, and AI enthusiasts who are
                  pushing the boundaries of AI security research.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>💬</div>
                <h3>AI Security Discussions</h3>
                <p>
                  Engaged in deep conversations about LLM vulnerabilities, prompt injection, and the
                  future of AI red teaming with the community.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🎤</div>
                <h3>Hallway Track</h3>
                <p>
                  Some of the best conversations happened between sessions—the hallway track is
                  where the real magic of BSides happens.
                </p>
              </div>
              <div className={styles.recapCard}>
                <div className={layout.cardIcon}>🍻</div>
                <h3>After-Hours Networking</h3>
                <p>
                  Connected with the community at evening events, building relationships that extend
                  beyond the conference.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Why BSides Section */}
        <section className={styles.whySection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>Why We Love BSides</h2>
              <p className={styles.sectionSubtitle}>The heart of the security community</p>
            </div>

            <div className={styles.whyGrid}>
              <div className={styles.whyItem}>
                <div className={styles.whyNumber}>01</div>
                <h3>Grassroots Energy</h3>
                <p>
                  BSides captures the authentic hacker spirit—community-organized, volunteer-run,
                  and focused on sharing knowledge over selling products.
                </p>
              </div>
              <div className={styles.whyItem}>
                <div className={styles.whyNumber}>02</div>
                <h3>Diverse Perspectives</h3>
                <p>
                  From first-time speakers to industry veterans, BSides brings together voices you
                  won't hear at bigger corporate conferences.
                </p>
              </div>
              <div className={styles.whyItem}>
                <div className={styles.whyNumber}>03</div>
                <h3>Open Source Spirit</h3>
                <p>
                  As an open-source company, we feel right at home in a community that values
                  transparency, collaboration, and giving back.
                </p>
              </div>
              <div className={styles.whyItem}>
                <div className={styles.whyNumber}>04</div>
                <h3>Real Conversations</h3>
                <p>
                  No booth barriers—just genuine discussions about security challenges, tool
                  recommendations, and shared experiences.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={layout.container}>
            <div className={styles.ctaContent}>
              <h2 className={layout.ctaTitle}>We Were Back for BSides SF 2026</h2>
              <p className={layout.ctaText}>
                We returned for BSides SF 2026 in March: more community connections, AI security
                discussions, and hallway track conversations.
              </p>
              <div className={layout.ctaButtons}>
                <Link to="/events/bsides-sf-2026" className={styles.primaryCta}>
                  BSides SF 2026 Recap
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
