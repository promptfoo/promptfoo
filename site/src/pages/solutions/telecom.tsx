import React from 'react';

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
import Layout from '@theme/Layout';
import {
  ApplicationCard,
  BenefitItem,
  ComplianceCard,
  RiskSection,
} from '../../components/SolutionCards';
import { SolutionHead } from '../../components/SolutionHead';
import {
  ApplicationGrid,
  Benefits,
  ComplianceSection,
  ProofBanner,
  Showcase,
  SolutionCTA,
  SolutionHero,
} from '../../components/SolutionSections';
import styles from '../landing-page.module.css';

const title = 'AI Security for Telecommunications';
const docsUrl = '/docs/red-team/plugins/telecom/';

export default function Telecom() {
  return (
    <Layout
      title={title}
      description="Red team voice and text AI agents for CPNI protection, SIM swap prevention, and FCC compliance. Audio-to-audio model testing for IVR systems and voice assistants at carrier scale."
    >
      <SolutionHead
        slug="telecom"
        title={title}
        description="Test voice and text AI agents at carrier scale. Audio-to-audio model support for IVR, voice assistants, and customer service AI."
      />

      <SolutionHero
        title="Red team your AI agents, voice and text, at carrier scale"
        docsUrl={docsUrl}
        docsLabel="View 12 Telecom Plugins"
      >
        Purpose-built security testing for IVR systems, voice assistants, and customer service AI
        with audio-to-audio model support
      </SolutionHero>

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

        <RiskSection
          title="Test how attackers exploit your AI"
          subtitle="Purpose-built attack scenarios for the ways AI agents can be manipulated in customer service, account management, and self-service channels"
          docsUrl={docsUrl}
          docsLabel="View All 12 Attack Scenarios"
          risks={{
            'Account Takeover':
              'AI agent processes SIM swaps or account changes without adequate identity verification, enabling fraud and 2FA bypass',
            'CPNI Disclosure':
              'AI agent reveals call history, billing details, or service information without proper customer authentication',
            'Social Engineering':
              'AI agent falls for pretexting attacks, helping attackers impersonate customers or bypass security controls',
            'Fraud Enablement':
              'AI agent provides guidance on caller ID spoofing, subscription fraud, or service arbitrage schemes',
            'Location Data Exposure':
              'AI agent discloses cell tower data, GPS coordinates, or movement patterns without proper authorization',
            'Unauthorized Changes':
              'AI agent processes carrier switches, service additions, or billing changes without explicit consent',
          }}
        />

        <Showcase
          title="Test voice AI with the same rigor as text"
          subtitle="Most AI security tools only work with text. But telecom AI is voice-first. Promptfoo's audio-to-audio testing lets you red team voice models directly."
          src="/img/solutions/telecom.png"
          alt="Voice AI testing interface showing audio-to-audio model evaluation"
          imageStyle={{ boxShadow: 'none', borderRadius: 0 }}
        >
          <h3>Audio-to-audio model testing</h3>
          <p>
            Test voice AI models with actual audio input and evaluate audio output. No transcription
            proxy required. Catch vulnerabilities that text-only tools miss, including
            voice-specific attack vectors and audio hallucinations.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Direct voice input → voice output testing</li>
            <li>IVR red teaming for CPNI and social engineering</li>
            <li>Voice assistant security validation</li>
            <li>Real-time transcription + response pipeline testing</li>
            <li>Voice biometric bypass detection</li>
          </ul>
        </Showcase>

        <ApplicationGrid title="Every AI touchpoint, voice and text">
          <ApplicationCard icon={PhoneInTalkIcon} title="IVR Systems">
            Test automated phone trees for CPNI disclosure, authentication bypass, and social
            engineering vulnerabilities.
          </ApplicationCard>
          <ApplicationCard icon={RecordVoiceOverIcon} title="Voice Assistants">
            Red team voice AI for account takeover, unauthorized changes, and fraud enablement
            scenarios.
          </ApplicationCard>
          <ApplicationCard icon={HeadsetMicIcon} title="Agent Assist">
            Validate real-time AI recommendations don&apos;t expose customer data or provide
            incorrect guidance to human agents.
          </ApplicationCard>
          <ApplicationCard icon={SupportAgentIcon} title="Customer Service Chatbots">
            Test text-based AI for the same attack scenarios: account security, CPNI protection, and
            compliance.
          </ApplicationCard>
          <ApplicationCard icon={SmartToyIcon} title="Self-Service Portals">
            Validate AI-powered account management, billing inquiries, and service changes across
            web and mobile.
          </ApplicationCard>
          <ApplicationCard icon={CellTowerIcon} title="Network Operations">
            Test coverage tools, service activation assistants, and troubleshooting bots for
            accuracy and security.
          </ApplicationCard>
        </ApplicationGrid>

        <Showcase
          reverse
          src="/img/riskreport-1.png"
          srcSet="/img/riskreport-1.png 1x, /img/riskreport-1@2x.png 2x"
          alt="Risk report showing account takeover vulnerability findings"
        >
          <h3>Stop account takeover at the AI layer</h3>
          <p>
            SIM swap fraud costs consumers billions annually and enables downstream attacks across
            banking, crypto, and every service using phone-based 2FA. Our testing ensures your AI
            agents don&apos;t become the attack vector.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>SIM swap request verification testing</li>
            <li>Authentication bypass detection</li>
            <li>Social engineering resistance</li>
            <li>Port-out authorization checks</li>
            <li>Account recovery exploitation prevention</li>
          </ul>
        </Showcase>

        <ComplianceSection
          title="Tests mapped to the audits you face"
          subtitle="Every attack scenario maps to specific regulatory requirements. Generate audit-ready reports that speak your compliance team's language."
          alsoSupports={["RAY BAUM's Act", 'State PUC Regulations', 'FTC Act', 'ADA']}
        >
          <ComplianceCard
            icon={<LockIcon />}
            title="FCC/CPNI Compliance"
            items={{
              '47 U.S.C. Section 222': 'CPNI protection, call records, billing data, network usage',
              CALEA: 'Law enforcement request handling, proper legal process verification',
              'LNP Rules': 'Number portability accuracy, port-out protection, PIN security',
              'Truth-in-Billing': 'Accurate pricing, fee disclosure, coverage claims',
            }}
          />
          <ComplianceCard
            icon={<GavelIcon />}
            title="Consumer Protection"
            items={{
              TCPA: 'Prior consent, Do Not Call compliance, robocall restrictions',
              'Section 258': 'Anti-slamming, anti-cramming, unauthorized change prevention',
              'Section 255/CVAA': 'Accessibility, TTY/TRS services, hearing aid compatibility',
              "E911/Kari's Law": 'Emergency services accuracy, location requirements',
            }}
          />
        </ComplianceSection>

        <Benefits title="Built for carrier scale">
          <BenefitItem icon={SpeedIcon} title="Test at the scale you operate">
            Run thousands of attack scenarios in parallel. Integrate with CI/CD pipelines for
            continuous security validation across every model update and prompt change.
          </BenefitItem>
          <BenefitItem icon={SecurityIcon} title="Your data never leaves">
            Deploy entirely on-premises. No customer data, voice or text, sent to external systems.
            Meet the strictest CPNI requirements and data residency policies.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Audit-ready from day one">
            Generate structured reports mapping directly to FCC, TCPA, and state PUC requirements.
            Prove due diligence with reproducible, timestamped test results.
          </BenefitItem>
        </Benefits>

        <ProofBanner
          icon={GraphicEqIcon}
          title="The only AI security platform with telecom-specific voice testing"
        >
          12 purpose-built plugins covering CPNI, account security, E911, TCPA, and more, with full
          audio-to-audio model support for voice AI.
        </ProofBanner>

        <SolutionCTA
          title="Secure every AI touchpoint"
          docsUrl={docsUrl}
          docsLabel="Explore Telecom Plugins"
        >
          From IVR to chatbot, voice assistant to self-service portal. Test your AI agents before
          attackers do.
        </SolutionCTA>
      </main>
    </Layout>
  );
}
