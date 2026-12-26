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
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './scaleup-ai-2025.module.css';

export default function ScaleUpAI2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo in Insight Partners' ScaleUp:AI series"
      description="A December 2025 profile of Promptfoo published by investor Insight Partners."
    >
      <EventHead
        slug="scaleup-ai-2025"
        title="Promptfoo in Insight Partners' ScaleUp:AI series - Insight Partners"
        description="A December 2025 profile of Promptfoo published by investor Insight Partners."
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
              Insight Partners published this profile of Promptfoo and CEO Ian Webster on December
              3, 2025. Insight led Promptfoo's Series A and has a financial interest in the company.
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
                In the profile, Webster discusses how AI could change software development over the
                coming years.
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
                The profile discusses risks introduced when applications use model responses and
                natural-language instructions.
              </EventCard>
              <EventCard icon="🤖" title="Machines Testing Machines">
                Promptfoo can generate adversarial test inputs and evaluate how a target responds. A
                test result still needs interpretation in the application's context.
              </EventCard>
              <EventCard icon="📈" title="Rapid Adoption">
                The December 2025 profile reported more than 200,000 developers and 80 Fortune 500
                companies using Promptfoo. These were company-reported figures, not an independently
                audited usage measure.
              </EventCard>
              <EventCard icon="🔮" title="Future of AI Security">
                The article discusses testing and observability for applications that connect models
                to tools and other agents.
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
                The feature argues that code review alone does not capture every risk introduced by
                model behavior and application context.
              </EventPoint>
              <EventPoint number="02" title="The Origin">
                Webster describes building the first version of Promptfoo while working on AI
                products at Discord.
              </EventPoint>
              <EventPoint number="03" title="The Urgency">
                The profile describes Webster's 2025 expectation that large companies would make AI
                security purchasing decisions during the following year.
              </EventPoint>
              <EventPoint number="04" title="The Vision">
                Webster describes making evaluation and security testing tools available to
                developers.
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
                  ScaleUp:AI is a content series published by Insight Partners, a Promptfoo
                  investor. This page summarizes a profile in that series; it is not an independent
                  review or an in-person event listing.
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
                Read the evaluation docs or contact the team about your use case.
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
