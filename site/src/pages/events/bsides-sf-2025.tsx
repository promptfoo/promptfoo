import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import {
  EventBanner,
  EventCard,
  EventDetails,
  EventFooter,
  EventPoint,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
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
        <EventBanner image="/img/events/bsides-sf-2025.jpg" alt="BSides SF 2025" icon="🌉">
          Community <span className={page.highlight}>First</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              We connected with the security community at BSides San Francisco 2025, the grassroots
              conference that brings hackers together during RSA week.
            </p>

            <EventDetails date="April 26-27, 2025" location="City View at Metreon, SF" />

            <div className={page.heroCtas}>
              <a
                href="#recap"
                className={page.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#recap')}
              >
                View Recap
              </a>
              <Link to="/events" className={page.secondaryCta}>
                All Events
              </Link>
            </div>
          </div>
        </section>

        {/* Recap Section */}
        <section id="recap" className={styles.recapSection}>
          <div className={page.container}>
            <SectionHeader title="Event Recap" subtitle="The best of BSides SF 2025" />

            <div className={page.cardGrid}>
              <EventCard icon="🤝" title="Community Connections">
                Met with security researchers, bug bounty hunters, and AI enthusiasts who are
                pushing the boundaries of AI security research.
              </EventCard>
              <EventCard icon="💬" title="AI Security Discussions">
                Engaged in deep conversations about LLM vulnerabilities, prompt injection, and the
                future of AI red teaming with the community.
              </EventCard>
              <EventCard icon="🎤" title="Hallway Track">
                Some of the best conversations happened between sessions—the hallway track is where
                the real magic of BSides happens.
              </EventCard>
              <EventCard icon="🍻" title="After-Hours Networking">
                Connected with the community at evening events, building relationships that extend
                beyond the conference.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Why BSides Section */}
        <section className={styles.whySection}>
          <div className={page.container}>
            <SectionHeader
              title="Why We Love BSides"
              subtitle="The heart of the security community"
            />

            <div className={page.pointsGrid}>
              <EventPoint number="01" title="Grassroots Energy">
                BSides is community-organized, volunteer-run, and focused on sharing knowledge over
                selling products.
              </EventPoint>
              <EventPoint number="02" title="Diverse Perspectives">
                From first-time speakers to industry veterans, BSides brings together voices you
                won't hear at bigger corporate conferences.
              </EventPoint>
              <EventPoint number="03" title="Open Source Spirit">
                As an open-source company, we feel right at home in a community that values
                transparency, collaboration, and giving back.
              </EventPoint>
              <EventPoint number="04" title="Real Conversations">
                No booth barriers—just genuine discussions about security challenges, tool
                recommendations, and shared experiences.
              </EventPoint>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>We Were Back for BSides SF 2026</h2>
              <p className={page.ctaText}>
                We returned for BSides SF 2026 in March: more community connections, AI security
                discussions, and hallway track conversations.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/events/bsides-sf-2026" className={page.primaryCta}>
                  BSides SF 2026 Recap
                </Link>
                <Link to="/contact" className={page.secondaryCta}>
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
