import React from 'react';

import Link from '@docusaurus/Link';
import { VegasEventHead } from '@site/src/components/Events/EventHead';
import { CalendarIcon, DetailIcon, LocationIcon } from '@site/src/components/Events/EventIcons';
import { useForcedTheme } from '@site/src/hooks/useForcedTheme';
import Layout from '@theme/Layout';
import { SITE_CONSTANTS } from '../../constants';
import { scrollToEventSection as handleSmoothScroll } from '../../utils/eventScroll';
import styles from './defcon-2025.module.css';

export default function Defcon2025(): React.ReactElement {
  useForcedTheme('dark');

  return (
    <Layout
      title="Promptfoo Party at DEF CON 33"
      description="The Promptfoo party at DEF CON 33, where AI security researchers, hackers, and the open source community traded war stories over drinks."
    >
      <VegasEventHead
        slug="defcon-2025"
        title="Promptfoo Party at DEF CON 33 | AI Security Community"
        description="The AI security party of DEF CON 33. Hackers, researchers, and the Promptfoo team, drinks and demos. August 9, 2025 in Las Vegas."
        keywords="DEF CON 33, DEF CON 2025, AI security party, hacker party, LLM security, prompt injection, red team, Las Vegas"
        twitterTitle="Promptfoo Party at DEF CON 33"
        twitterDescription="The AI security party of DEF CON 33. Drinks were on us. August 9, Las Vegas."
      />
      <main className={styles.defconPage}>
        {/* Hero Section */}
        <section className={styles.hero}>
          <div className={styles.heroBackground}>
            <div className={styles.glitchEffect} />
            <div className={styles.scanlines} />
            <div className={styles.heroContent}>
              <div className={styles.badge}>DEF CON 33</div>
              <h1 className={styles.heroTitle}>
                <span className={styles.glitch} data-text="PROMPTFOO">
                  PROMPTFOO
                </span>
                <br />
                <span className={styles.highlight}>PARTY</span>
              </h1>
              <p className={styles.heroSubtitle}>
                Hackers, security researchers, and the open source community filled the galaxy's
                most iconic cantina for the AI security event of DEF CON 33. This one is over.
              </p>
              <div className={styles.heroButtons}>
                <Link to="/events" className={styles.primaryButton}>
                  <span className={styles.buttonGlitch}>UPCOMING EVENTS</span>
                </Link>
                <a
                  href="#party-details"
                  className={styles.secondaryButton}
                  onClick={(e) => handleSmoothScroll(e, '#party-details')}
                >
                  Party Details
                </a>
              </div>
              <div className={styles.eventDetails}>
                <div className={styles.detail}>
                  <CalendarIcon className={styles.icon} />
                  <span>Saturday, August 9, 2025</span>
                </div>
                <div className={styles.detail}>
                  <DetailIcon name="clock" className={styles.icon} />
                  <span>6:00 PM - 8:00 PM</span>
                </div>
                <div className={styles.detail}>
                  <LocationIcon className={styles.icon} />
                  <span>Millennium FANDOM Bar</span>
                </div>
                <div className={styles.detail}>
                  <DetailIcon name="price" className={styles.icon} />
                  <span style={{ fontWeight: 'bold', color: '#00ff00' }}>
                    Drinks were on us (until they weren't)
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* What to Expect Section */}
        <section className={styles.partySection} id="party-details">
          <div className={styles.partyBackground}>
            <div className={styles.partyContainer}>
              <div className={styles.partyHeader}>
                <h2 className={styles.partyTitle}>
                  <span className={styles.terminal}>$</span> cat party_details.txt
                </h2>
              </div>
              <div className={styles.partyGrid}>
                <div className={styles.partyCard}>
                  <div className={styles.partyCardInner}>
                    <div className={styles.partyEmoji}>🍺</div>
                    <h3>Open Bar</h3>
                    <p>Drinks were on us. Beer, cocktails, and non-alcoholic options.</p>
                    <div className={styles.partyTag}>[FREE_DRINKS]</div>
                  </div>
                </div>
                <div className={styles.partyCard}>
                  <div className={styles.partyCardInner}>
                    <div className={styles.partyEmoji}>⚔️</div>
                    <h3>Mos Eisley Vibes</h3>
                    <p>
                      A party in a wretched hive of scum and villainy. There were lightsabers, and
                      there were jailbroken LLMs.
                    </p>
                    <div className={styles.partyTag}>[CANTINA_MODE]</div>
                  </div>
                </div>
                <div className={styles.partyCard}>
                  <div className={styles.partyCardInner}>
                    <div className={styles.partyEmoji}>🤖</div>
                    <h3>Rebel Alliance Meetup</h3>
                    <p>The resistance against vulnerable AI systems, in one room.</p>
                    <div className={styles.partyTag}>[HACK_THE_EMPIRE]</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* ASCII Art Section */}
        <section className={styles.asciiSection}>
          <div className={styles.container}>
            <pre className={styles.asciiArt}>
              {`
    ____                            __  ____            
   / __ \\________  ____ ___  ____  / /_/ __/___  ____  
  / /_/ / ___/ _ \\/ __ \`__ \\/ __ \\/ __/ /_/ __ \\/ __ \\ 
 / ____/ /  / /_/ / / / / / / /_/ / /_/ __/ /_/ / /_/ / 
/_/   /_/   \\___/_/ /_/ /_/ .___/\\__/_/  \\____/\\____/  
                          /_/                           
                    x DEF CON 33
`}
            </pre>
          </div>
        </section>

        {/* Community Section */}
        <section className={styles.communitySection}>
          <div className={styles.container}>
            <h2 className={styles.sectionTitle}>Join the Movement</h2>
            <div className={styles.statsGrid}>
              <div className={styles.stat}>
                <div className={styles.statNumber}>{`${SITE_CONSTANTS.USER_COUNT_DISPLAY}+`}</div>
                <div className={styles.statLabel}>Open Source Users</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>∞</div>
                <div className={styles.statLabel}>Drinks Poured</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>32M+</div>
                <div className={styles.statLabel}>Security Tests Run</div>
              </div>
              <div className={styles.stat}>
                <div className={styles.statNumber}>1</div>
                <div className={styles.statLabel}>Party</div>
              </div>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className={styles.finalCta}>
          <div className={styles.container}>
            <h2>
              <span className={styles.blink}>_</span> That Was DEF CON 33
            </h2>
            <p>
              The bar closed. The work didn't. Catch us at the next event, or start with the docs.
            </p>
            <div className={styles.ctaButtons}>
              <Link to="/events" className={styles.primaryButton}>
                <span className={styles.buttonGlitch}>SEE UPCOMING EVENTS</span>
              </Link>
              <Link to="/docs/intro" className={styles.secondaryButton}>
                Learn About Promptfoo
              </Link>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
