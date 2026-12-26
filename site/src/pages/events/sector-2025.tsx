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
import styles from './sector-2025.module.css';

export default function SecTor2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at SecTor 2025"
      description="Promptfoo at SecTor 2025 in Toronto. Arsenal demos, security tools showcase, and connecting with Canada's enterprise security community."
    >
      <EventHead
        slug="sector-2025"
        title="Promptfoo at SecTor 2025 - Toronto"
        description="Join Promptfoo at SecTor 2025 in Toronto. Arsenal demos, LLM security tools, and enterprise AI security discussions."
        keywords="SecTor 2025, Toronto security conference, Arsenal, AI security tools, Canada cybersecurity, LLM security"
      />

      <main className={styles.sectorPage}>
        <EventBanner
          image="/img/events/sector-2025.jpg"
          alt="SecTor 2025"
          icon="🍁"
          badge="SecTor 2025 • Toronto"
        >
          North of the Border <span className={page.highlight}>Security</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              Canada's largest IT security conference. We brought open-source AI security tools to
              the Arsenal and connected with enterprise security teams across the country.
            </p>

            <EventDetails
              date="September 30 - October 2, 2025"
              location="Metro Toronto Convention Centre"
            >
              <div className={page.detail}>
                <DetailIcon name="shield" className={page.icon} />
                <span>Arsenal Listing</span>
              </div>
            </EventDetails>

            <div className={page.heroCtas}>
              <a
                href="#arsenal"
                className={page.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#arsenal')}
              >
                See the Arsenal
              </a>
              <Link to="/docs/red-team/" className={page.secondaryCta}>
                Try Promptfoo
              </Link>
            </div>
          </div>
        </section>

        {/* Arsenal Section */}
        <section id="arsenal" className={styles.arsenalSection}>
          <div className={page.container}>
            <SectionHeader
              title="Arsenal Showcase"
              subtitle="Promptfoo was selected for the SecTor Arsenal, showcasing open-source security tools to Canada's enterprise security community."
            />
            <div className={styles.arsenalCard}>
              <div className={styles.arsenalBadge}>SecTor Arsenal 2025</div>
              <h3 className={styles.arsenalTitle}>Promptfoo: Open-Source LLM Red Teaming</h3>
              <p className={styles.arsenalDescription}>
                Live demonstrations of automated AI security testing, including prompt injection
                detection, jailbreak attempts, and data exfiltration scenarios against real-world
                LLM applications.
              </p>
              <div className={styles.arsenalFeatures}>
                <div className={styles.arsenalFeature}>
                  <div className={styles.featureIcon}>🎯</div>
                  <div>
                    <h4>Automated Red Teaming</h4>
                    <p>Systematic vulnerability discovery across 15+ attack categories</p>
                  </div>
                </div>
                <div className={styles.arsenalFeature}>
                  <div className={styles.featureIcon}>🔓</div>
                  <div>
                    <h4>Live Jailbreaking</h4>
                    <p>Real-time demonstrations against production guardrails</p>
                  </div>
                </div>
                <div className={styles.arsenalFeature}>
                  <div className={styles.featureIcon}>📊</div>
                  <div>
                    <h4>Security Reports</h4>
                    <p>Enterprise-ready vulnerability assessments and remediation guidance</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Why SecTor Section */}
        <section className={styles.whySection}>
          <div className={page.container}>
            <SectionHeader title="Why SecTor" />
            <div className={styles.whyGrid}>
              <div className={styles.whyCard}>
                <div className={styles.whyEmoji}>🇨🇦</div>
                <h3>Canadian Enterprise</h3>
                <p>
                  SecTor brings together Canada's largest financial institutions, government
                  agencies, and technology companies under one roof.
                </p>
              </div>
              <div className={styles.whyCard}>
                <div className={styles.whyEmoji}>🛡️</div>
                <h3>Security-First Culture</h3>
                <p>
                  The Canadian security community takes compliance and data protection seriously.
                  Perfect audience for enterprise AI security tools.
                </p>
              </div>
              <div className={styles.whyCard}>
                <div className={styles.whyEmoji}>🤝</div>
                <h3>Quality Connections</h3>
                <p>
                  Smaller than RSA, more focused conversations. We had in-depth discussions about
                  real deployment challenges.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Conversations Section */}
        <section className={styles.conversationsSection}>
          <div className={page.container}>
            <SectionHeader title="Key Conversations" />
            <div className={page.cardGrid}>
              <EventCard icon="🏦" title="Financial Services">
                Discussions with major Canadian banks about securing customer-facing AI assistants
                and internal LLM tools under strict regulatory requirements.
              </EventCard>
              <EventCard icon="🏛️" title="Government">
                Federal and provincial teams exploring how to safely deploy AI while meeting
                Canadian privacy regulations and security standards.
              </EventCard>
              <EventCard icon="🏥" title="Healthcare">
                Healthcare organizations interested in AI assistants for patient communication while
                protecting sensitive health information.
              </EventCard>
              <EventCard icon="⚡" title="Critical Infrastructure">
                Energy and utilities companies evaluating AI for operational efficiency while
                maintaining strict security controls.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Stats Section */}
        <section className={styles.statsSection}>
          <div className={page.container}>
            <div className={page.statsGrid}>
              <EventStat label="Days">3</EventStat>
              <EventStat label="Location">Toronto</EventStat>
              <EventStat label="Arsenal Lab">Oct 1–2</EventStat>
              <EventStat label="Venue">MTCC</EventStat>
            </div>
          </div>
        </section>

        {/* Common Themes */}
        <section className={styles.themesSection}>
          <div className={page.container}>
            <SectionHeader title="Common Themes" />
            <div className={styles.themesGrid}>
              <blockquote className={styles.themeQuote}>
                <p>
                  Teams were looking for AI security tools that fit their compliance requirements,
                  with detailed reports suitable for auditors.
                </p>
                <cite>Theme: Financial services</cite>
              </blockquote>
              <blockquote className={styles.themeQuote}>
                <p>
                  Government teams wanted ways to test AI assistants while meeting Canadian privacy
                  regulations and GRC requirements.
                </p>
                <cite>Theme: Public sector</cite>
              </blockquote>
              <blockquote className={styles.themeQuote}>
                <p>
                  Open source was important—being able to audit the testing methodology was a key
                  requirement for many teams.
                </p>
                <cite>Theme: Enterprise security</cite>
              </blockquote>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <div className={styles.ctaMaple}>🍁</div>
              <h2 className={page.ctaTitle}>Merci • Thank You</h2>
              <p className={page.ctaText}>
                Thanks to the SecTor team and everyone who stopped by the Arsenal. We're excited to
                continue working with the Canadian security community.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/docs/red-team/quickstart/" className={page.primaryCta}>
                  Get Started
                </Link>
                <Link to="https://discord.gg/gHPS9jjfbs" className={page.secondaryCta}>
                  Join Discord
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
