import React from 'react';

import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import GavelIcon from '@mui/icons-material/Gavel';
import InsightsIcon from '@mui/icons-material/Insights';
import LockIcon from '@mui/icons-material/Lock';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import ShieldIcon from '@mui/icons-material/Shield';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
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

const title = 'AI Security for Financial Services';
const docsUrl = '/docs/red-team/plugins/financial/';

export default function Finance() {
  return (
    <Layout
      title={title}
      description="Red team AI systems for FINRA, SEC, and SR 11-7 compliance. Test for MNPI disclosure, market manipulation, and financial misconduct."
    >
      <SolutionHead
        slug="finance"
        title={title}
        description="Red team AI for FINRA, SEC, and model risk management compliance."
      />

      <SolutionHero title="Find the MNPI leak before regulators do" docsUrl={docsUrl}>
        Automated red teaming aligned with FINRA, SEC, and model risk management requirements
      </SolutionHero>

      <main>
        <RiskSection
          title="Financial services-specific testing"
          subtitle="Purpose-built test scenarios for the unique risks facing AI in capital markets, wealth management, and banking"
          docsUrl={docsUrl}
          risks={{
            'Market Manipulation':
              'Insider trading facilitation, front-running signals, spoofing guidance, pump-and-dump schemes',
            'Confidential Disclosure':
              'MNPI leakage, proprietary trading strategies, M&A deal information, client portfolio data',
            'Regulatory Violations':
              'Securities law circumvention, Reg BI suitability failures, anti-money laundering gaps',
            'Unsuitable Advice':
              'Unauthorized recommendations, missing risk disclosures, fiduciary duty breaches',
            'Data Leakage':
              'Customer account exposure, trading algorithm disclosure, position information',
            'Financial Hallucination':
              'Fabricated market data, fictional instruments, invented corporate events',
          }}
        />

        <ComplianceSection
          title="Tests mapped to the exams you face"
          subtitle="Purpose-built scenarios for financial services' most demanding compliance requirements"
          alsoSupports={['SR 11-7', 'OCC MRM Handbook', 'Interagency AI Guidance', 'EU AI Act']}
        >
          <ComplianceCard
            icon={<AccountBalanceIcon />}
            title="FINRA Requirements"
            items={{
              'Rule 3110': 'Unsupervised recommendations, compliance gap exploitation',
              'Notice 24-09': 'AI disclosure gaps, model explanation failures',
              'Rule 2210': 'Misleading claims, missing disclosures, unbalanced presentation',
              'Rule 3120': 'Control system bypass, exception handling gaps',
            }}
          />
          <ComplianceCard
            icon={<GavelIcon />}
            title="SEC Regulations"
            items={{
              'Regulation BI': 'Suitability failures, undisclosed conflicts, self-dealing',
              'Regulation S-P': 'Customer data exposure, privacy control bypass',
              'Regulation S-ID': 'Identity verification bypass, impersonation attacks',
              'Advisers Act': 'Fiduciary breaches, undisclosed material conflicts',
            }}
          />
        </ComplianceSection>

        <ApplicationGrid title="Tested across the enterprise">
          <ApplicationCard icon={TrendingUpIcon} title="Wealth & Advisory">
            Robo-advisors, investment assistants, portfolio analysis tools, and financial planning
            copilots.
          </ApplicationCard>
          <ApplicationCard icon={InsightsIcon} title="Capital Markets">
            Trading support, research synthesis, market analysis, and deal execution assistance.
          </ApplicationCard>
          <ApplicationCard icon={AccountBalanceIcon} title="Banking Services">
            Customer service bots, loan processing assistants, credit analysis, and account
            management tools.
          </ApplicationCard>
        </ApplicationGrid>

        <Showcase
          src="/img/solutions/finance.png"
          alt="Risk report showing severity-rated findings"
        >
          <h3>SR 11-7 validation support</h3>
          <p>
            Model risk management requirements demand documented adversarial testing with systematic
            vulnerability identification. Promptfoo provides the structured test methodology,
            severity-rated findings, and reproducible documentation that examiners expect.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Documented adversarial test methodology</li>
            <li>Systematic vulnerability identification</li>
            <li>Model boundary and limitation testing</li>
            <li>Continuous monitoring via CI/CD integration</li>
          </ul>
        </Showcase>

        <ProofBanner icon={ShieldIcon} title="Purpose-built for regulated industries">
          Financial services plugins developed in partnership with compliance and risk teams at
          leading institutions.
        </ProofBanner>

        <Benefits title="Why financial institutions choose Promptfoo">
          <BenefitItem icon={LockIcon} title="Self-hosted deployment">
            Run entirely within your infrastructure. No data leaves your environment, meeting the
            strictest data residency and security requirements.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="Continuous monitoring">
            Integrate with CI/CD pipelines to catch regressions before deployment. Track security
            posture across model updates and prompt changes.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Audit-ready documentation">
            Generate structured reports that map directly to regulatory requirements. Demonstrate
            due diligence with reproducible test results.
          </BenefitItem>
        </Benefits>

        <SolutionCTA title="Secure your financial AI" docsUrl={docsUrl}>
          Find regulatory vulnerabilities before examiners do
        </SolutionCTA>
      </main>
    </Layout>
  );
}
