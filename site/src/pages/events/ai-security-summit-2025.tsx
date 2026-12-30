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
import styles from './ai-security-summit-2025.module.css';

export default function AISecuritySummit2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="AI Security Summit 2025"
      description="Promptfoo at AI Security Summit 2025 (Oct 22–23) at The Westin St. Francis, San Francisco. Ian Webster joins the panel 'Using AI for Offensive Security Testing.'"
    >
      <EventHead
        slug="ai-security-summit-2025"
        title="Promptfoo at AI Security Summit 2025"
        description="Promptfoo at AI Security Summit 2025 (Oct 22–23, San Francisco). Community sponsor with Ian Webster on the panel 'Using AI for Offensive Security Testing.'"
        keywords="AI Security Summit 2025, LLM security, AI red teaming, San Francisco, AI vulnerabilities, machine learning security"
      />

      <main className={styles.summitPage}>
        <EventBanner
          image="/img/events/ai-security-summit-2025.jpg"
          alt="AI Security Summit 2025"
          icon="🧠"
        >
          The Future of <span className={page.highlight}>AI Security</span>
        </EventBanner>

        {/* Hero Content */}
        <section className={page.heroContent}>
          <div className={page.container}>
            <p className={page.heroSubtitle}>
              Two days of leadership talks and practitioner sessions focused on real-world AI
              security. Catch Ian Webster on the panel "Using AI for Offensive Security Testing."
            </p>

            <EventDetails date="October 22-23, 2025" location="Westin St. Francis, San Francisco">
              <div className={page.detail}>
                <DetailIcon name="microphone" className={page.icon} />
                <span>Panel Speaker</span>
              </div>
            </EventDetails>

            <div className={page.heroCtas}>
              <a
                href="#highlights"
                className={page.primaryCta}
                onClick={(e) => handleSmoothScroll(e, '#highlights')}
              >
                View Highlights
              </a>
              <Link to="/docs/red-team/" className={page.secondaryCta}>
                Learn Red Teaming
              </Link>
            </div>
          </div>
        </section>

        {/* Speaker Spotlight */}
        <section className={styles.speakerSection} id="highlights">
          <div className={page.container}>
            <SectionHeader title="Speaker Spotlight" />
            <div className={styles.speakerCard}>
              <div className={styles.speakerInfo}>
                <div className={styles.speakerBadge}>Panel Speaker</div>
                <h3 className={styles.speakerName}>Ian Webster</h3>
                <p className={styles.speakerRole}>CEO & Co-founder, Promptfoo</p>
                <p className={styles.speakerBio}>
                  Ian joined industry leaders for the panel "Using AI for Offensive Security
                  Testing," covering how teams can use automation to discover LLM and agent
                  vulnerabilities earlier in the lifecycle.
                </p>
                <div className={styles.speakerTopics}>
                  <span className={styles.topic}>LLM Security</span>
                  <span className={styles.topic}>Red Teaming</span>
                  <span className={styles.topic}>Enterprise AI</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Key Themes */}
        <section className={styles.themesSection}>
          <div className={page.container}>
            <SectionHeader
              title="Key Themes"
              subtitle="Critical topics shaping the AI security landscape in 2025 and beyond."
            />
            <div className={page.cardGrid}>
              <EventCard icon="🎯" title="Adversarial AI">
                Understanding how attackers exploit LLMs through prompt injection, jailbreaking, and
                novel attack vectors targeting foundation models.
              </EventCard>
              <EventCard icon="🔐" title="Defense Strategies">
                Building robust guardrails and implementing comprehensive red teaming programs to
                secure AI applications at scale.
              </EventCard>
              <EventCard icon="🏢" title="Enterprise Readiness">
                Navigating compliance requirements, governance frameworks, and security best
                practices for production AI systems.
              </EventCard>
              <EventCard icon="🔮" title="Future Threats">
                Anticipating emerging vulnerabilities in multimodal models, agents, and
                next-generation AI architectures.
              </EventCard>
            </div>
          </div>
        </section>

        {/* Research Highlights */}
        <section className={styles.researchSection}>
          <div className={page.container}>
            <SectionHeader title="Research Highlights" />
            <div className={styles.researchGrid}>
              <div className={styles.researchCard}>
                <div className={styles.researchNumber}>01</div>
                <h3>Automated Red Teaming</h3>
                <p>
                  Demonstrated how open-source tools can systematically discover vulnerabilities in
                  LLM applications through automated adversarial testing.
                </p>
                <Link to="/docs/red-team/quickstart/" className={styles.researchLink}>
                  Try it yourself →
                </Link>
              </div>
              <div className={styles.researchCard}>
                <div className={styles.researchNumber}>02</div>
                <h3>Jailbreak Patterns</h3>
                <p>
                  Analyzed common jailbreak techniques and their effectiveness across different
                  model providers, revealing gaps in current safety measures.
                </p>
                <Link to="/docs/red-team/strategies/" className={styles.researchLink}>
                  View strategies →
                </Link>
              </div>
              <div className={styles.researchCard}>
                <div className={styles.researchNumber}>03</div>
                <h3>Data Exfiltration</h3>
                <p>
                  Showcased novel methods attackers use to extract sensitive information from RAG
                  systems and enterprise chatbots.
                </p>
                <Link to="/docs/red-team/plugins/pii/" className={styles.researchLink}>
                  Explore plugins →
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* Stats */}
        <section className={styles.statsSection}>
          <div className={page.container}>
            <div className={page.statsGrid}>
              <EventStat label="Dates">Oct 22–23</EventStat>
              <EventStat label="Westin St. Francis">SF</EventStat>
              <EventStat label="Days">2</EventStat>
              <EventStat label="Mission">1</EventStat>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.ctaSection}>
          <div className={page.container}>
            <div className={page.ctaContent}>
              <h2 className={page.ctaTitle}>Secure Your AI</h2>
              <p className={page.ctaText}>
                Start red teaming your LLM applications today with Promptfoo's open-source security
                testing framework.
              </p>
              <div className={page.ctaButtons}>
                <Link to="/docs/red-team/quickstart/" className={page.primaryCta}>
                  Get Started
                </Link>
                <Link to="https://github.com/promptfoo/promptfoo" className={page.secondaryCta}>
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
