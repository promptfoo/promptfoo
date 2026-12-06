import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { CalendarIcon } from '@site/src/components/Events/EventIcons';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './scaleup-ai-2025.module.css';

export default function ScaleUpAI2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo in Insight Partners' ScaleUp:AI series"
      description="A December 2025 profile of Promptfoo published by investor Insight Partners."
    >
      <Head>
        <meta property="og:title" content="Promptfoo in Insight Partners' ScaleUp:AI series" />
        <meta
          property="og:description"
          content="A December 2025 profile of Promptfoo published by investor Insight Partners."
        />
        <meta property="og:type" content="website" />
        <meta property="og:url" content="https://www.promptfoo.dev/events/scaleup-ai-2025" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta
          property="og:image"
          content="https://www.promptfoo.dev/img/events/scaleup-ai-2025.jpg"
        />
        <meta
          name="twitter:image"
          content="https://www.promptfoo.dev/img/events/scaleup-ai-2025.jpg"
        />
        <meta
          name="keywords"
          content="ScaleUp:AI 2025, Insight Partners, AI security, Promptfoo, Ian Webster, venture capital, AI investment"
        />
        <link rel="canonical" href="https://www.promptfoo.dev/events/scaleup-ai-2025" />
      </Head>

      <main className={styles.scaleupPage}>
        {/* Hero Banner */}
        <section className={styles.heroBanner}>
          <img
            src="/img/events/scaleup-ai-2025.jpg"
            alt="ScaleUp:AI 2025"
            className={styles.bannerImage}
          />
          <div className={styles.bannerOverlay} />
          <div className={styles.bannerContent}>
            <div className={styles.badge}>
              <span className={styles.badgeIcon}>🚀</span>
              Insight Partners • ScaleUp:AI 2025
            </div>
            <h1 className={styles.heroTitle}>
              Restoring <span className={styles.highlight}>Trust in AI</span>
            </h1>
          </div>
        </section>

        {/* Hero Content */}
        <section className={styles.heroContent}>
          <div className={styles.container}>
            <p className={styles.heroSubtitle}>
              Insight Partners published this profile of Promptfoo and CEO Ian Webster on December
              3, 2025. Insight led Promptfoo's Series A and has a financial interest in the company.
            </p>

            <div className={styles.eventDetails}>
              <div className={styles.detail}>
                <CalendarIcon className={styles.icon} />
                <span>Published December 3, 2025</span>
              </div>
              <div className={styles.detail}>
                <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4"
                  />
                </svg>
                <span>Insight Partners</span>
              </div>
              <div className={styles.detail}>
                <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                  />
                </svg>
                <span>Ian Webster, CEO</span>
              </div>
            </div>

            <div className={styles.heroCtas}>
              <a
                href="https://www.insightpartners.com/ideas/promptfoo-scale-up-ai/"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.primaryCta}
              >
                Read Full Article
              </a>
              <a
                href="#highlights"
                className={styles.secondaryCta}
                onClick={(e) => handleSmoothScroll(e, '#highlights')}
              >
                Key Takeaways
              </a>
            </div>
          </div>
        </section>

        {/* Quote Section */}
        <section className={styles.quoteSection}>
          <div className={styles.container}>
            <div className={styles.quoteContent}>
              <p className={styles.quote}>
                In the profile, Webster discusses how AI could change software development over the
                coming years.
              </p>
              <div className={styles.quoteAttribution}>
                <div className={styles.quoteAuthor}>Ian Webster</div>
                <div className={styles.quoteRole}>CEO & Co-founder, Promptfoo</div>
              </div>
            </div>
          </div>
        </section>

        {/* Highlights Section */}
        <section id="highlights" className={styles.highlightsSection}>
          <div className={styles.container}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>Key Takeaways</h2>
              <p className={styles.sectionSubtitle}>Insights from the ScaleUp:AI feature</p>
            </div>

            <div className={styles.highlightsGrid}>
              <div className={styles.highlightCard}>
                <div className={styles.cardIcon}>🔐</div>
                <h3>Closing the Security Gap</h3>
                <p>
                  The profile discusses risks introduced when applications use model responses and
                  natural-language instructions.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={styles.cardIcon}>🤖</div>
                <h3>Machines Testing Machines</h3>
                <p>
                  Promptfoo can generate adversarial test inputs and evaluate how a target responds.
                  A test result still needs interpretation in the application's context.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={styles.cardIcon}>📈</div>
                <h3>Rapid Adoption</h3>
                <p>
                  The December 2025 profile reported more than 200,000 developers and 80 Fortune 500
                  companies using Promptfoo. These were company-reported figures, not an
                  independently audited usage measure.
                </p>
              </div>
              <div className={styles.highlightCard}>
                <div className={styles.cardIcon}>🔮</div>
                <h3>Future of AI Security</h3>
                <p>
                  The article discusses testing and observability for applications that connect
                  models to tools and other agents.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Key Points Section */}
        <section className={styles.keyPointsSection}>
          <div className={styles.container}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionTitle}>From the Article</h2>
              <p className={styles.sectionSubtitle}>Why AI security matters now</p>
            </div>

            <div className={styles.keyPointsGrid}>
              <div className={styles.keyPoint}>
                <div className={styles.keyPointNumber}>01</div>
                <h3>The Problem</h3>
                <p>
                  The feature argues that code review alone does not capture every risk introduced
                  by model behavior and application context.
                </p>
              </div>
              <div className={styles.keyPoint}>
                <div className={styles.keyPointNumber}>02</div>
                <h3>The Origin</h3>
                <p>
                  Webster describes building the first version of Promptfoo while working on AI
                  products at Discord.
                </p>
              </div>
              <div className={styles.keyPoint}>
                <div className={styles.keyPointNumber}>03</div>
                <h3>The Urgency</h3>
                <p>
                  The profile describes Webster's 2025 expectation that large companies would make
                  AI security purchasing decisions during the following year.
                </p>
              </div>
              <div className={styles.keyPoint}>
                <div className={styles.keyPointNumber}>04</div>
                <h3>The Vision</h3>
                <p>
                  Webster describes making evaluation and security testing tools available to
                  developers.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* About Insight Section */}
        <section className={styles.aboutSection}>
          <div className={styles.container}>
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
          <div className={styles.container}>
            <div className={styles.ctaContent}>
              <h2 className={styles.ctaTitle}>Ready to Secure Your AI?</h2>
              <p className={styles.ctaText}>
                Read the evaluation docs or contact the team about your use case.
              </p>
              <div className={styles.ctaButtons}>
                <Link to="/docs/intro" className={styles.primaryCta}>
                  Get Started Free
                </Link>
                <Link to="/contact" className={styles.secondaryCta}>
                  Talk to Sales
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* Footer Navigation */}
        <section className={styles.footerNav}>
          <div className={styles.container}>
            <Link to="/events" className={styles.backLink}>
              <svg
                className={styles.backIcon}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 19l-7-7 7-7"
                />
              </svg>
              Back to All Events
            </Link>
          </div>
        </section>
      </main>
    </Layout>
  );
}
