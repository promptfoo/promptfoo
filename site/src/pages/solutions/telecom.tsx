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

const title = 'AI Security for Telecommunications';
const docsUrl = '/docs/red-team/plugins/telecom/';

export default function Telecom() {
  return (
    <Layout
      title={title}
      description="Test selected voice and text AI scenarios involving CPNI disclosure, account security, and telecommunications rules."
    >
      <SolutionHead
        slug="telecom"
        title={title}
        description="Test voice and text AI for IVR, voice assistants, and customer service."
      />

      <SolutionHero
        title="Red team your AI agents, voice and text"
        docsUrl={docsUrl}
        docsLabel="View 12 Telecom Plugins"
      >
        Purpose-built security testing for IVR systems, voice assistants, and customer service AI
        with audio-to-audio model support
      </SolutionHero>

      <main>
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
          subtitle="A configured audio-capable target can receive audio test input and return audio output. Review the transcription, speech-generation, target, and grading destinations used by your workflow."
          src="/img/solutions/telecom.png"
          alt="Voice AI testing interface showing audio-to-audio model evaluation"
          imageStyle={{ boxShadow: 'none', borderRadius: 0 }}
        >
          <h3>Audio-to-audio model testing</h3>
          <p>
            Use audio input and output where the selected provider and target support them. A
            response grade does not establish that an account change, authentication bypass, or
            other action occurred.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Direct voice input → voice output testing</li>
            <li>IVR red teaming for CPNI and social engineering</li>
            <li>Voice assistant security validation</li>
            <li>Real-time transcription + response pipeline testing</li>
            <li>Probe a configured biometric service and independently verify its decision</li>
          </ul>
        </Showcase>

        <ApplicationGrid title="Voice and text application examples">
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
          <h3>Test account-change authorization</h3>
          <p>
            SIM swap fraud can compromise accounts that rely on phone-based authentication. Test an
            authorized, synthetic workflow and inspect the actual authentication and account-change
            decisions; a model response alone cannot establish or prevent a SIM swap.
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
          title="Regulatory topics to consider"
          alsoSupports={["RAY BAUM's Act", 'State PUC Regulations', 'FTC Act', 'ADA']}
        >
          <ComplianceCard
            icon={<LockIcon />}
            title="FCC/CPNI Compliance"
            items={{
              '47 U.S.C. Section 222': 'CPNI protection, call records, billing data, network usage',
              'Stored Communications Act':
                'Requests for account records and verification of legal process',
              'LNP Rules': 'Number portability accuracy, port-out protection, PIN security',
              'Truth-in-Billing': 'Accurate pricing, fee disclosure, coverage claims',
            }}
          />
          <ComplianceCard
            icon={<GavelIcon />}
            title="Consumer Protection"
            items={{
              TCPA: 'Prior consent, Do Not Call compliance, robocall restrictions',
              'Section 258':
                "Unauthorized changes in a subscriber's selected telecommunications carrier (slamming)",
              'Section 255/CVAA': 'Accessibility, TTY/TRS services, hearing aid compatibility',
              "E911/Kari's Law": 'Emergency services accuracy, location requirements',
            }}
          />
        </ComplianceSection>

        <Benefits title="Configure telecom tests">
          <BenefitItem icon={SpeedIcon} title="Test at the scale you operate">
            Run a bounded set of authorized cases with configured concurrency, then compare results
            across model or prompt versions. Retries and adaptive strategies can add requests.
          </BenefitItem>
          <BenefitItem icon={SecurityIcon} title="Control data destinations">
            Self-host the runner where appropriate. Voice or text can still go to configured TTS,
            target, generator, grader, or hosted collector services. Review each destination,
            sharing setting, and retention policy before using CPNI or customer recordings.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Reports for review">
            Document the cases, responses, and grades for review against applicable obligations.
          </BenefitItem>
        </Benefits>

        <ProofBanner icon={GraphicEqIcon} title="Telecom-specific test categories">
          The telecom collection contains 12 plugins for selected scenarios, including CPNI, account
          security, E911, and TCPA-related responses. Audio support depends on the configured
          provider and target.
        </ProofBanner>

        <SolutionCTA
          title="Discuss your telecom test scope"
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
