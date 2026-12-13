import React, { useMemo, useState } from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import { CalendarIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './bsides-seattle-2025.module.css';

export default function BSidesSeattle2025(): React.ReactElement {
  const [rainEnabled, setRainEnabled] = useState(true);

  const raindrops = useMemo(
    () =>
      [...Array(30)].map(() => ({
        left: `${Math.random() * 100}%`,
        animationDuration: `${0.5 + Math.random() * 0.5}s`,
        animationDelay: `${Math.random() * 2}s`,
      })),
    [],
  );
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at BSides Seattle 2025"
      description="Promptfoo sponsored BSides Seattle 2025 and joined the PNW security community in Redmond."
    >
      <EventHead
        slug="bsides-seattle-2025"
        title="Promptfoo at BSides Seattle 2025"
        description="Recap of Promptfoo at BSides Seattle 2025. Community-driven security, AI red teaming demos, and PNW vibes."
        keywords="BSides Seattle 2025, security conference, AI security, LLM security, Pacific Northwest, Seattle"
      />

      <main className={styles.bsidesPage}>
        {/* Hero Banner */}
        <section className={layout.heroBanner}>
          <img
            src="/img/events/bsides-seattle-2025.jpg"
            alt="BSides Seattle 2025"
            className={layout.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          {rainEnabled && (
            <div className={styles.rainContainer}>
              {raindrops.map((drop, i) => (
                <div key={i} className={styles.raindrop} style={drop} />
              ))}
            </div>
          )}
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={layout.badgeIcon}>☕</span>
              BSides Seattle 2025
            </div>
            <h1 className={layout.heroTitle}>
              Security, Community, <span className={styles.highlight}>Coffee</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              We sponsored and joined the Pacific Northwest security community for two days of
              hands-on learning, great conversations, and way too much caffeine.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <CalendarIcon className={styles.icon} />
                <span>April 18-19, 2025</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>Building 92, Redmond, WA</span>
              </div>
            </div>

            <div className={layout.heroCtas}>
              <a
                href="#recap"
                className={styles.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#recap')}
              >
                See the Recap
              </a>
              <button
                type="button"
                className={styles.secondaryCta}
                onClick={() => setRainEnabled(!rainEnabled)}
              >
                {rainEnabled ? '🌧️ Seattle Mode' : '☀️ Sunny (rare)'}
              </button>
            </div>
          </div>
        </section>

        {/* The BSides Spirit Section */}
        <section className={styles.spiritSection} id="recap">
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>The BSides Spirit</h2>
              <p className={styles.sectionSubtitle}>
                BSides conferences are the heart of the security community. No corporate polish,
                just passionate people sharing knowledge.
              </p>
            </div>
            <div className={styles.spiritGrid}>
              <div className={styles.spiritCard}>
                <div className={layout.cardIcon}>🌲</div>
                <h3>PNW Roots</h3>
                <p>
                  Seattle's security community is tight-knit and welcoming. From Boeing to Amazon to
                  countless startups, the talent here is incredible.
                </p>
              </div>
              <div className={styles.spiritCard}>
                <div className={layout.cardIcon}>🤝</div>
                <h3>Community First</h3>
                <p>
                  BSides isn't about vendor pitches. It's about sharing real knowledge, making
                  connections, and helping each other level up.
                </p>
              </div>
              <div className={styles.spiritCard}>
                <div className={layout.cardIcon}>☕</div>
                <h3>Fueled by Coffee</h3>
                <p>
                  This is Seattle. The coffee flows freely, the conversations go deep, and nobody
                  judges your third (or fourth) cup.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* What We Shared Section */}
        <section className={styles.sharedSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>What We Talked About</h2>
            </div>
            <div className={styles.sharedGrid}>
              <div className={styles.sharedCard}>
                <div className={layout.cardIcon}>🎯</div>
                <h3>AI Red Teaming Walkthroughs</h3>
                <p>
                  Quick walkthroughs and examples showing how to find vulnerabilities in LLM
                  applications using open source tools.
                </p>
              </div>
              <div className={styles.sharedCard}>
                <div className={layout.cardIcon}>🔓</div>
                <h3>Jailbreaking Demos</h3>
                <p>
                  Live demonstrations of prompt injection, jailbreaking, and data exfiltration
                  attacks against popular LLM providers.
                </p>
              </div>
              <div className={styles.sharedCard}>
                <div className={layout.cardIcon}>💬</div>
                <h3>Hallway Conversations</h3>
                <p>
                  Some of the best moments at BSides happen between sessions. We talked AI security
                  challenges with teams from across the PNW.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Stats Section */}
        <section className={styles.statsSection}>
          <div className={layout.container}>
            <div className={layout.statsGrid}>
              <div className={layout.stat}>
                <div className={styles.statNumber}>400+</div>
                <div className={layout.statLabel}>Attendees</div>
              </div>
              <div className={layout.stat}>
                <div className={styles.statNumber}>∞</div>
                <div className={layout.statLabel}>Coffee Consumed</div>
              </div>
              <div className={layout.stat}>
                <div className={styles.statNumber}>50+</div>
                <div className={layout.statLabel}>Conversations</div>
              </div>
              <div className={layout.stat}>
                <div className={styles.statNumber}>0</div>
                <div className={layout.statLabel}>Sunny Days</div>
              </div>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.ctaSection}>
          <div className={layout.container}>
            <div className={styles.ctaContent}>
              <h2 className={layout.ctaTitle}>Join the Community</h2>
              <p className={layout.ctaText}>
                Whether you're in Seattle or anywhere else, the AI security community is growing.
                Let's connect.
              </p>
              <div className={layout.ctaButtons}>
                <Link to="https://discord.gg/gHPS9jjfbs" className={styles.primaryCta}>
                  Join Discord
                </Link>
                <Link to="https://github.com/promptfoo/promptfoo" className={styles.secondaryCta}>
                  Star on GitHub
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
