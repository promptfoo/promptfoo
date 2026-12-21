import React from 'react';

import Link from '@docusaurus/Link';
import { EventHead } from '@site/src/components/Events/EventHead';
import { CalendarIcon, DetailIcon } from '@site/src/components/Events/EventIcons';
import {
  EventBanner,
  EventCard,
  EventFooter,
  EventPoint,
  SectionHeader,
} from '@site/src/components/Events/EventPage';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import page from '../../components/Events/EventPage.module.css';
import { SITE_CONSTANTS } from '../../constants';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './scaleup-ai-2025.module.css';

export default function ScaleUpAI2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo at ScaleUp:AI 2025"
      description="How Promptfoo is restoring trust and security in generative AI. Featured in Insight Partners' ScaleUp:AI 2025 Partner Series."
    >
      <EventHead
        slug="scaleup-ai-2025"
        title="Promptfoo at ScaleUp:AI 2025 - Insight Partners"
        description="How Promptfoo is restoring trust and security in generative AI. Ian Webster discusses the future of AI security."
        keywords="ScaleUp:AI 2025, Insight Partners, AI security, Promptfoo, Ian Webster, venture capital, AI investment"
      />

      <main className={styles.scaleupPage}>
        <EventBanner
          image="/img/events/scaleup-ai-2025.jpg"
          alt="ScaleUp:AI 2025"
          icon="🚀"
          badge="Insight Partners • ScaleUp:AI 2025"
        >
          Restoring <span className={page.highlight}>Trust in AI</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              Featured in Insight Partners' ScaleUp:AI 2025 Partner Series. CEO Ian Webster shares
              how Promptfoo is defining the standard for enterprise AI security.
            </p>

            <div className={page.eventDetails}>
              <div className={page.detail}>
                <CalendarIcon className={page.icon} />
                <span>December 3, 2025</span>
              </div>
              <div className={page.detail}>
                <DetailIcon name="building" className={page.icon} />
                <span>Insight Partners</span>
              </div>
              <div className={page.detail}>
                <DetailIcon name="speaker" className={page.icon} />
                <span>Ian Webster, CEO</span>
              </div>
            </div>

            <div className={page.heroCtas}>
              <a
                href="https://www.insightpartners.com/ideas/promptfoo-scale-up-ai/"
                target="_blank"
                rel="noopener noreferrer"
                className={page.primaryCta}
              >
                Read Full Article
              </a>
              <a
                href="#highlights"
                className={page.secondaryCta}
                onClick={(e) => handleSmoothScroll(e, '#highlights')}
              >
                Key Takeaways
              </a>
            </div>
          </div>
        </section>

        {/* Quote Section */}
        <section className={styles.quoteSection}>
          <div className={page.container}>
            <div className={styles.quoteContent}>
              <blockquote className={styles.quote}>
                "AI is underhyped. The software industry looks so different five to ten years from
                now."
              </blockquote>
              <div className={styles.quoteAttribution}>
                <div className={styles.quoteAuthor}>Ian Webster</div>
                <div className={styles.quoteRole}>CEO & Co-founder, Promptfoo</div>
              </div>
            </div>
          </div>
        </section>

        {/* Highlights Section */}
        <section id="highlights" className={styles.highlightsSection}>
          <div className={page.container}>
            <SectionHeader title="Key Takeaways" subtitle="Insights from the ScaleUp:AI feature" />

            <div className={page.cardGrid}>
              <EventCard icon="🔐" title="Closing the Security Gap">
                Traditional cybersecurity tools were built for predictable software. LLMs operate in
                natural language—attackers can manipulate them simply by talking to them.
              </EventCard>
              <EventCard icon="🤖" title="Machines Testing Machines">
                Promptfoo's AI models behave like attackers, red teaming applications through chat
                interfaces and APIs to uncover vulnerabilities before deployment.
              </EventCard>
              <EventCard icon="📈" title="Rapid Adoption">
                As featured by Insight Partners: 200,000+ developers and 80+ Fortune 500 companies
                use Promptfoo, backed by an $18.4M Series A led by Insight.
              </EventCard>
              <EventCard icon="🔮" title="Future of AI Security">
                As AI systems evolve into autonomous multi-agent systems, observability and
                continuous security testing become critical for enterprise deployments.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Key Points Section */}
        <section className={styles.keyPointsSection}>
          <div className={page.container}>
            <SectionHeader title="From the Article" subtitle="Why AI security matters now" />

            <div className={page.pointsGrid}>
              <EventPoint number="01" title="The Problem">
                "Old-school defenses aren't reliable because they're designed to read code, not
                conversation." Traditional security can't protect systems that operate in natural
                language.
              </EventPoint>
              <EventPoint number="02" title="The Origin">
                Ian Webster built the first version of Promptfoo while leading AI products at
                Discord—shipping to 200 million users taught him "all of the wonderful things, and
                also the terrible things" that follow.
              </EventPoint>
              <EventPoint number="03" title="The Urgency">
                "Global 2000 companies are going to be buying or making decisions in the AI security
                space in the next 12 months. There's no time to lose."
              </EventPoint>
              <EventPoint number="04" title="The Vision">
                "If we want to see a world where AI really benefits people and companies, we need to
                put those tools in the hands of developers." Building AI that's intelligent and
                accountable.
              </EventPoint>
            </div>
          </div>
        </section>

        {/* About Insight Section */}
        <section className={styles.aboutSection}>
          <div className={page.container}>
            <div className={styles.aboutContent}>
              <div className={styles.aboutText}>
                <h3>About ScaleUp:AI</h3>
                <p>
                  ScaleUp:AI is Insight Partners' premier content series highlighting insights from
                  the companies and leaders shaping the future of AI. As a global software investor
                  and operational partner, Insight Partners has backed many of the world's most
                  transformative technology companies.
                </p>
                <a
                  href="https://www.insightpartners.com/ideas/promptfoo-scale-up-ai/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.aboutLink}
                >
                  Read the Full Feature →
                </a>
              </div>
            </div>
          </div>
        </section>

        {/* CTA Section */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>Ready to Secure Your AI?</h2>
              <p className={page.ctaText}>
                Join {SITE_CONSTANTS.USER_COUNT_DISPLAY}+ developers and{' '}
                {SITE_CONSTANTS.FORTUNE_500_COUNT}+ Fortune 500 companies who trust Promptfoo to
                find and fix vulnerabilities in their AI applications.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/docs/intro" className={page.primaryCta}>
                  Get Started Free
                </Link>
                <Link to="/contact" className={page.secondaryCta}>
                  Talk to Sales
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
