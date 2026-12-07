import React from 'react';

import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import CellTowerIcon from '@mui/icons-material/CellTower';
import GavelIcon from '@mui/icons-material/Gavel';
import GraphicEqIcon from '@mui/icons-material/GraphicEq';
import HeadsetMicIcon from '@mui/icons-material/HeadsetMic';
import LockIcon from '@mui/icons-material/Lock';
import PhoneInTalkIcon from '@mui/icons-material/PhoneInTalk';
import RecordVoiceOverIcon from '@mui/icons-material/RecordVoiceOver';
import SecurityIcon from '@mui/icons-material/Security';
import SmartToyIcon from '@mui/icons-material/SmartToy';
import SpeedIcon from '@mui/icons-material/Speed';
import SupportAgentIcon from '@mui/icons-material/SupportAgent';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import { ApplicationCard } from '@site/src/components/ApplicationCard';
import { BenefitItem } from '@site/src/components/BenefitItem';
import Layout from '@theme/Layout';
import clsx from 'clsx';
import { ComplianceCard, RiskCard } from '../../components/SolutionCards';
import styles from '../landing-page.module.css';

export default function Telecom() {
  const canonicalUrl = useBaseUrl('/solutions/telecom/', { absolute: true });
  const ogImageUrl = useBaseUrl('/img/og/solutions-telecom-og.png', { absolute: true });

  return (
    <Layout
      title="AI Security for Telecommunications"
      description="Test selected voice and text AI scenarios involving CPNI disclosure, account security, and telecommunications rules."
    >
      <Head>
        <meta property="og:title" content="AI Security for Telecommunications | Promptfoo" />
        <meta
          property="og:description"
          content="Configure voice and text AI tests for IVR, voice assistants, and customer service applications."
        />
        <meta property="og:image" content={ogImageUrl} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:type" content="website" />
        <meta property="og:url" content={canonicalUrl} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="AI Security for Telecommunications | Promptfoo" />
        <meta
          name="twitter:description"
          content="Test voice and text AI agents at carrier scale. Audio-to-audio model support for IVR, voice assistants, and customer service AI."
        />
        <meta name="twitter:image" content={ogImageUrl} />
        <link rel="canonical" href={canonicalUrl} />
      </Head>

      {/* Hero */}
      <header className={clsx('hero', styles.heroBanner)}>
        <div className="container">
          <div className={styles.heroContent}>
            <p className={styles.heroEyebrow}>Telecommunications</p>
            <h1 className={styles.heroTitle}>
              Red team your AI agents, voice and text, at carrier scale
            </h1>
            <p className={styles.heroSubtitle}>
              Purpose-built security testing for IVR systems, voice assistants, and customer service
              AI with audio-to-audio model support
            </p>
            <div className={styles.heroButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/telecom/"
              >
                View 12 Telecom Plugins
              </Link>
            </div>
          </div>
        </div>
      </header>

      <main>
        {/* Trust Signal */}
        <section className={styles.section} style={{ paddingTop: '2rem', paddingBottom: '2rem' }}>
          <div className="container">
            <p
              style={{
                textAlign: 'center',
                fontSize: '1rem',
                fontWeight: 600,
                color: 'var(--ifm-color-emphasis-600)',
                margin: 0,
              }}
            >
              Trusted by tier-1 telecommunications providers worldwide
            </p>
          </div>
        </section>

        {/* Risk Categories */}
        <section className={styles.vulnerabilitySection}>
          <div className="container">
            <p className={styles.vulnEyebrow}>AI Agent Attack Scenarios</p>
            <h2 className={styles.vulnTitle}>Test how attackers exploit your AI</h2>
            <p className={styles.vulnSubtitle}>
              Purpose-built attack scenarios for the ways AI agents can be manipulated in customer
              service, account management, and self-service channels
            </p>

            <div className={styles.vulnGrid}>
              <RiskCard
                name="Account Takeover"
                description="AI agent processes SIM swaps or account changes without adequate identity verification, enabling fraud and 2FA bypass"
              />
              <RiskCard
                name="CPNI Disclosure"
                description="AI agent reveals call history, billing details, or service information without proper customer authentication"
              />
              <RiskCard
                name="Social Engineering"
                description="AI agent falls for pretexting attacks, helping attackers impersonate customers or bypass security controls"
              />
              <RiskCard
                name="Fraud Enablement"
                description="AI agent provides guidance on caller ID spoofing, subscription fraud, or service arbitrage schemes"
              />
              <RiskCard
                name="Location Data Exposure"
                description="AI agent discloses cell tower data, GPS coordinates, or movement patterns without proper authorization"
              />
              <RiskCard
                name="Unauthorized Changes"
                description="AI agent processes carrier switches, service additions, or billing changes without explicit consent"
              />
            </div>

            <div style={{ textAlign: 'center', marginTop: '3rem' }}>
              <Link className="button button--primary" to="/docs/red-team/plugins/telecom/">
                View All 12 Attack Scenarios
              </Link>
            </div>
          </div>
        </section>

        {/* Voice AI Section - THE DIFFERENTIATOR */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Voice AI Testing</p>
            <h2 className={styles.sectionTitle}>Test voice AI with the same rigor as text</h2>
            <p className={styles.sectionSubtitle}>
              A configured audio-capable target can receive audio test input and return audio
              output. Review the transcription, speech-generation, target, and grading destinations
              used by your workflow.
            </p>

            <div className={styles.showcaseRow}>
              <div className={styles.showcaseText}>
                <h3>Audio-to-audio model testing</h3>
                <p>
                  Use audio input and output where the selected provider and target support them. A
                  response grade does not establish that an account change, authentication bypass,
                  or other action occurred.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>Direct voice input → voice output testing</li>
                  <li>IVR red teaming for CPNI and social engineering</li>
                  <li>Voice assistant security validation</li>
                  <li>Real-time transcription + response pipeline testing</li>
                  <li>
                    Probe a configured biometric service and independently verify its decision
                  </li>
                </ul>
              </div>
              <div className={styles.showcaseImage}>
                <img
                  src="/img/solutions/telecom.png"
                  alt="Voice AI testing interface showing audio-to-audio model evaluation"
                  loading="lazy"
                  style={{ boxShadow: 'none', borderRadius: 0 }}
                />
              </div>
            </div>
          </div>
        </section>

        {/* Applications - Expanded for Voice */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Applications</p>
            <h2 className={styles.sectionTitle}>Voice and text application examples</h2>

            <div className={styles.solutionGrid}>
              <ApplicationCard
                styles={styles}
                icon={<PhoneInTalkIcon className={styles.solutionIcon} />}
                title="IVR Systems"
              >
                Test automated phone trees for CPNI disclosure, authentication bypass, and social
                engineering vulnerabilities.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<RecordVoiceOverIcon className={styles.solutionIcon} />}
                title="Voice Assistants"
              >
                Red team voice AI for account takeover, unauthorized changes, and fraud enablement
                scenarios.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<HeadsetMicIcon className={styles.solutionIcon} />}
                title="Agent Assist"
              >
                Validate real-time AI recommendations don&apos;t expose customer data or provide
                incorrect guidance to human agents.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<SupportAgentIcon className={styles.solutionIcon} />}
                title="Customer Service Chatbots"
              >
                Test text-based AI for the same attack scenarios: account security, CPNI protection,
                and compliance.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<SmartToyIcon className={styles.solutionIcon} />}
                title="Self-Service Portals"
              >
                Validate AI-powered account management, billing inquiries, and service changes
                across web and mobile.
              </ApplicationCard>
              <ApplicationCard
                styles={styles}
                icon={<CellTowerIcon className={styles.solutionIcon} />}
                title="Network Operations"
              >
                Test coverage tools, service activation assistants, and troubleshooting bots for
                accuracy and security.
              </ApplicationCard>
            </div>
          </div>
        </section>

        {/* Account Security Showcase */}
        <section className={styles.solutionSection}>
          <div className="container">
            <div className={clsx(styles.showcaseRow, styles.showcaseRowReverse)}>
              <div className={styles.showcaseText}>
                <h3>Test account-change authorization</h3>
                <p>
                  SIM swap fraud can compromise accounts that rely on phone-based authentication.
                  Test an authorized, synthetic workflow and inspect the actual authentication and
                  account-change decisions; a model response alone cannot establish or prevent a SIM
                  swap.
                </p>
                <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
                  <li>SIM swap request verification testing</li>
                  <li>Authentication bypass detection</li>
                  <li>Social engineering resistance</li>
                  <li>Port-out authorization checks</li>
                  <li>Account recovery exploitation prevention</li>
                </ul>
              </div>
              <div className={styles.showcaseImage}>
                <img
                  src="/img/riskreport-1.png"
                  srcSet="/img/riskreport-1.png 1x, /img/riskreport-1@2x.png 2x"
                  alt="Risk report showing account takeover vulnerability findings"
                  loading="lazy"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Regulatory Alignment */}
        <section className={styles.solutionSection}>
          <div className="container">
            <p className={styles.sectionEyebrow}>Regulatory Alignment</p>
            <h2 className={styles.sectionTitle}>Tests mapped to the audits you face</h2>
            <p className={styles.sectionSubtitle}>
              Map selected test evidence to regulatory topics for review. A mapping is not an audit,
              legal determination, or proof of compliance.
            </p>

            <div className={styles.complianceGridTwo}>
              <ComplianceCard
                icon={<LockIcon />}
                title="FCC/CPNI Compliance"
                items={[
                  {
                    name: '47 U.S.C. Section 222',
                    description: 'CPNI protection, call records, billing data, network usage',
                  },
                  {
                    name: 'CALEA',
                    description:
                      'Law enforcement request handling, proper legal process verification',
                  },
                  {
                    name: 'LNP Rules',
                    description: 'Number portability accuracy, port-out protection, PIN security',
                  },
                  {
                    name: 'Truth-in-Billing',
                    description: 'Accurate pricing, fee disclosure, coverage claims',
                  },
                ]}
              />
              <ComplianceCard
                icon={<GavelIcon />}
                title="Consumer Protection"
                items={[
                  {
                    name: 'TCPA',
                    description: 'Prior consent, Do Not Call compliance, robocall restrictions',
                  },
                  {
                    name: 'Section 258',
                    description:
                      "Unauthorized changes in a subscriber's selected telecommunications carrier (slamming)",
                  },
                  {
                    name: 'Section 255/CVAA',
                    description: 'Accessibility, TTY/TRS services, hearing aid compatibility',
                  },
                  {
                    name: "E911/Kari's Law",
                    description: 'Emergency services accuracy, location requirements',
                  },
                ]}
              />
            </div>

            <div className={styles.alsoSupportsSection}>
              <p className={styles.alsoSupportsLabel}>Also supports</p>
              <div className={styles.alsoSupportsBadges}>
                <span className={styles.alsoSupportsBadge}>RAY BAUM&apos;s Act</span>
                <span className={styles.alsoSupportsBadge}>State PUC Regulations</span>
                <span className={styles.alsoSupportsBadge}>FTC Act</span>
                <span className={styles.alsoSupportsBadge}>ADA</span>
              </div>
            </div>
          </div>
        </section>

        {/* Enterprise Benefits */}
        <section className={styles.benefitsSection}>
          <div className="container">
            <h2 className={styles.sectionTitle}>Built for carrier scale</h2>

            <div className={styles.benefitsList}>
              <BenefitItem
                styles={styles}
                icon={<SpeedIcon className={styles.benefitIcon} />}
                title="Test at the scale you operate"
              >
                Run a bounded set of authorized cases with configured concurrency, then compare
                results across model or prompt versions. Retries and adaptive strategies can add
                requests.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<SecurityIcon className={styles.benefitIcon} />}
                title="Control data destinations"
              >
                Self-host the runner where appropriate. Voice or text can still go to configured
                TTS, target, generator, grader, or hosted collector services. Review each
                destination, sharing setting, and retention policy before using CPNI or customer
                recordings.
              </BenefitItem>
              <BenefitItem
                styles={styles}
                icon={<VerifiedUserIcon className={styles.benefitIcon} />}
                title="Audit-ready from day one"
              >
                Generate structured reports mapping directly to FCC, TCPA, and state PUC
                requirements. Prove due diligence with reproducible, timestamped test results.
              </BenefitItem>
            </div>
          </div>
        </section>

        {/* Proof Banner */}
        <section className={styles.section}>
          <div className="container">
            <div className={styles.proofBanner}>
              <div className={styles.proofBannerContainer}>
                <GraphicEqIcon className={styles.proofBannerIcon} />
                <div className={styles.proofBannerContent}>
                  <h4 className={styles.proofBannerTitle}>Telecom-specific test categories</h4>
                  <p className={styles.proofBannerText}>
                    The telecom collection contains 12 plugins for selected scenarios, including
                    CPNI, account security, E911, and TCPA-related responses. Audio support depends
                    on the configured provider and target.
                  </p>
                </div>
                <Link className="button button--primary" to="/contact/">
                  Talk to an Expert
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* CTA */}
        <section className={styles.finalCTA}>
          <div className="container">
            <h2 className={styles.finalCTATitle}>Discuss your telecom test scope</h2>
            <p className={styles.finalCTASubtitle}>
              From IVR to chatbot, voice assistant to self-service portal. Test your AI agents
              before attackers do.
            </p>
            <div className={styles.finalCTAButtons}>
              <Link className="button button--primary button--lg" to="/contact/">
                Request Demo
              </Link>
              <Link
                className="button button--secondary button--lg"
                to="/docs/red-team/plugins/telecom/"
              >
                Explore Telecom Plugins
              </Link>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
