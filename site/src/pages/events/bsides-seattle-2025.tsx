import React, { useMemo, useState } from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import {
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
        <section className={page.heroBanner}>
          <img
            src="/img/events/bsides-seattle-2025.jpg"
            alt="BSides Seattle 2025"
            className={page.bannerImage}
          />
          <div className={page.bannerOverlay} />
          {rainEnabled && (
            <div className={styles.rainContainer}>
              {raindrops.map((drop, i) => (
                <div key={i} className={styles.raindrop} style={drop} />
              ))}
            </div>
          )}
          <div className={page.bannerContent}>
            <div className={page.badge}>
              <span className={page.badgeIcon}>☕</span>
              BSides Seattle 2025
            </div>
            <h1 className={page.heroTitle}>
              Security, Community, <span className={page.highlight}>Coffee</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              We sponsored and joined the Pacific Northwest security community for two days of
              hands-on learning, great conversations, and way too much caffeine.
            </p>

            <EventDetails date="April 18-19, 2025" location="Building 92, Redmond, WA" />

            <div className={page.heroCtas}>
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
          <div className={page.container}>
            <SectionHeader
              title="The BSides Spirit"
              subtitle="BSides conferences are the heart of the security community. No corporate polish, just passionate people sharing knowledge."
            />
            <div className={page.cardGrid}>
              <EventCard icon="🌲" title="PNW Roots">
                Seattle's security community is tight-knit and welcoming. From Boeing to Amazon to
                countless startups, the talent here is incredible.
              </EventCard>
              <EventCard icon="🤝" title="Community First">
                BSides isn't about vendor pitches. It's about sharing real knowledge, making
                connections, and helping each other level up.
              </EventCard>
              <EventCard icon="☕" title="Fueled by Coffee">
                This is Seattle. The coffee flows freely, the conversations go deep, and nobody
                judges your third (or fourth) cup.
              </EventCard>
            </div>
          </div>
        </section>

        {/* What We Shared Section */}
        <section className={styles.sharedSection}>
          <div className={page.container}>
            <SectionHeader title="What We Talked About" />
            <div className={page.cardGrid}>
              <EventCard icon="🎯" title="AI Red Teaming Walkthroughs">
                Quick walkthroughs and examples showing how to find vulnerabilities in LLM
                applications using open source tools.
              </EventCard>
              <EventCard icon="🔓" title="Jailbreaking Demos">
                Live demonstrations of prompt injection, jailbreaking, and data exfiltration attacks
                against popular LLM providers.
              </EventCard>
              <EventCard icon="💬" title="Hallway Security conversations">
                Some of the best moments at BSides happen between sessions. We talked AI security
                challenges with teams from across the PNW.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Stats Section */}
        <section className={styles.statsSection}>
          <div className={page.container}>
            <div className={page.statsGrid}>
              <EventStat label="Security community">PNW</EventStat>
              <EventStat label="Coffee Consumed">∞</EventStat>
              <EventStat label="Security conversations">AI</EventStat>
              <EventStat label="Sunny Days">0</EventStat>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>Join the Community</h2>
              <p className={page.ctaText}>
                Whether you're in Seattle or anywhere else, the AI security community is growing.
                Let's connect.
              </p>
              <div className={page.ctaButtons}>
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
