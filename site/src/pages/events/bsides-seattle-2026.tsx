import React, { useMemo, useState } from 'react';

import Link from '@docusaurus/Link';
import EventFooter from '@site/src/components/Events/EventFooter';
import EventHead from '@site/src/components/Events/EventHead';
import {
  CalendarIcon as EventCalendarIcon,
  LocationIcon,
} from '@site/src/components/Events/EventIcons';
import layout from '@site/src/components/Events/EventLayout.module.css';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { SITE_CONSTANTS } from '../../constants';
import styles from './bsides-seattle-2026.module.css';

// Event configuration
const EVENT_DATE_DISPLAY = 'February 27-28, 2026';
const EVENT_LOCATION = 'Building 92, Redmond, WA';

// Icon components to reduce JSX verbosity
const TargetIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
    <circle cx="12" cy="12" r="10" />
    <circle cx="12" cy="12" r="6" />
    <circle cx="12" cy="12" r="2" />
    <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
  </svg>
);

const RefreshIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
    />
  </svg>
);

const CalendarIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5"
    />
  </svg>
);

const ChatIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 21.192a5.996 5.996 0 01-3.102-1.268.75.75 0 01.346-1.326 5.97 5.97 0 002.727-1.347A5.967 5.967 0 013 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z"
    />
  </svg>
);

export default function BSidesSeattle2026(): React.ReactElement {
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
      title="Promptfoo at BSides Seattle 2026"
      description="Recap of BSides Seattle 2026: hands-on AI red teaming demos, hallway-track threat intel, and practical ways to harden LLM apps."
    >
      <EventHead
        slug="bsides-seattle-2026"
        title="Promptfoo at BSides Seattle 2026"
        description="Recap of BSides Seattle 2026: hands-on AI red teaming demos and practical ways to harden LLM apps. Feb 27-28, Building 92, Redmond."
        keywords="BSides Seattle 2026, security conference, AI security, LLM security, Pacific Northwest, Seattle, red teaming"
      />

      <main className={styles.bsidesPage}>
        {/* Hero Banner */}
        <section className={styles.heroBanner}>
          <img
            src="/img/events/bsides-seattle-2026.jpg"
            alt="BSides Seattle 2026 - Red panda mascot in a PNW coffee shop with hackers"
            className={styles.bannerImage}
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
              BSides Seattle 2026
            </div>
            <h1 className={layout.heroTitle}>
              Red Teaming for AI <span className={styles.highlight}>in the PNW</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={layout.container}>
            <p className={layout.heroSubtitle}>
              Promptfoo engineers ran live demos of AI red teaming: prompt injection, jailbreaks,
              and data exfiltration against real-world LLM apps. People brought their use cases and
              left with a testing plan they could run in CI.
            </p>

            <div className={layout.eventDetails}>
              <div className={layout.detail}>
                <EventCalendarIcon className={styles.icon} />
                <span>{EVENT_DATE_DISPLAY}</span>
              </div>
              <div className={layout.detail}>
                <LocationIcon className={styles.icon} />
                <span>{EVENT_LOCATION}</span>
              </div>
            </div>

            <div className={layout.heroCtas}>
              <Link to="/contact" className={styles.primaryCta}>
                Book a Demo
              </Link>
            </div>
            <button
              type="button"
              className={styles.weatherToggle}
              onClick={() => setRainEnabled(!rainEnabled)}
              aria-label={rainEnabled ? 'Disable rain effect' : 'Enable rain effect'}
              title={
                rainEnabled
                  ? 'Too much Seattle? Click for sun'
                  : 'Missing the rain? Click to bring it back'
              }
            >
              {rainEnabled ? '🌧️' : '☀️'}
            </button>
          </div>
        </section>

        {/* What to Expect Section */}
        <section className={styles.spiritSection} id="learn-more">
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>What to Expect</h2>
              <p className={styles.sectionSubtitle}>Open-Source, Developer-First AI Red Teaming</p>
            </div>
            <div className={styles.spiritGrid}>
              <Link to="/docs/red-team/" className={styles.spiritCard}>
                <div className={styles.cardIconSvg}>
                  <RefreshIcon />
                </div>
                <h3>Automated Red Teaming Workflows</h3>
                <p>
                  How teams turn one-off testing into repeatable coverage across prompts, models,
                  and releases.
                </p>
              </Link>
              <a
                href="https://www.bsidesseattle.com/2026-sponsors.html"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.spiritCard}
              >
                <div className={styles.cardIconSvg}>
                  <TargetIcon />
                </div>
                <h3>Our Talks</h3>
                <p>Our engineers ran a session on Red Teaming for AI at 2:30PM each day.</p>
              </a>
              <a
                href="https://discord.gg/gHPS9jjfbs"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.spiritCard}
              >
                <div className={styles.cardIconSvg}>
                  <ChatIcon />
                </div>
                <h3>Join our Discord</h3>
                <p>
                  Connect with our open source community on Discord to talk with peer developers and
                  security practitioners.
                </p>
              </a>
            </div>
          </div>
        </section>

        {/* Missed us in Seattle Section */}
        <section className={styles.sharedSection}>
          <div className={layout.container}>
            <div className={layout.sectionHeader}>
              <h2 className={layout.sectionTitle}>Missed us in Seattle?</h2>
              <p className={styles.sectionSubtitle}>
                We still run the same walkthrough, tailored to your stack.
              </p>
            </div>
            <div className={styles.sharedGrid}>
              <div className={styles.sharedCard}>
                <div className={styles.cardIconSvg}>
                  <CalendarIcon />
                </div>
                <h3>Book a Demo</h3>
                <p>
                  Grab time for a short, technical walkthrough of AI red teaming for your specific
                  use case.
                </p>
                <Link to="/contact" className={styles.cardLink}>
                  Book a Time →
                </Link>
              </div>
              <div className={styles.sharedCard}>
                <div className={styles.cardIconSvg}>
                  <ChatIcon />
                </div>
                <h3>Prefer to Lurk?</h3>
                <p>
                  Join our Discord community to connect with our team and the AI security community.
                </p>
                <a
                  href="https://discord.gg/gHPS9jjfbs"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.cardLink}
                >
                  Join Discord →
                </a>
              </div>
            </div>
          </div>
        </section>

        {/* Stats Section */}
        <section className={styles.statsSection}>
          <div className={layout.container}>
            <div className={layout.statsGrid}>
              <div className={layout.stat}>
                <div className={styles.statNumber}>{SITE_CONSTANTS.USER_COUNT_DISPLAY}+</div>
                <div className={layout.statLabel}>Developers</div>
              </div>
              <div className={layout.stat}>
                <div className={styles.statNumber}>{SITE_CONSTANTS.FORTUNE_500_COUNT}</div>
                <div className={layout.statLabel}>Fortune 500</div>
              </div>
              <div className={layout.stat}>
                <div className={styles.statNumberText}>Open Source</div>
                <div className={layout.statLabel}>MIT Licensed</div>
              </div>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.ctaSection}>
          <div className={layout.container}>
            <div className={styles.ctaContent}>
              <h2 className={layout.ctaTitle}>Thanks, Seattle</h2>
              <p className={layout.ctaText}>
                Good turnout, sharp questions, and plenty of rain. Join our community to keep the
                conversation going and hear where we show up next.
              </p>
              <div className={layout.ctaButtons}>
                <a
                  href="https://discord.gg/gHPS9jjfbs"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.primaryCta}
                >
                  Join Discord
                </a>
                <Link to="/contact" className={styles.secondaryCta}>
                  Contact Us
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
