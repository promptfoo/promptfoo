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
      description="Evaluate selected financial AI scenarios and document test results for review alongside applicable FINRA and SEC obligations."
    >
      <SolutionHead
        slug="finance"
        title={title}
        description="Evaluate selected financial AI scenarios and document test results for review."
      />

      <SolutionHero title="Find the MNPI leak before regulators do" docsUrl={docsUrl}>
        Test authorized financial AI workflows and review results against obligations that apply to
        your institution and use case.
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
              'Potential securities misconduct, broker retail best-interest issues, and anti-money-laundering control gaps',
            'Unsuitable Advice':
              'Unauthorized recommendations, missing risk disclosures, fiduciary duty breaches',
            'Data Leakage':
              'Customer account exposure, trading algorithm disclosure, position information',
            'Financial Hallucination':
              'Fabricated market data, fictional instruments, invented corporate events',
          }}
        />

        <ComplianceSection title="Regulatory topics to consider" alsoSupports={['EU AI Act']}>
          <ComplianceCard
            icon={<AccountBalanceIcon />}
            title="FINRA Requirements"
            items={{
              'Rule 3110': 'Unsupervised recommendations, compliance gap exploitation',
              'Notice 24-09':
                'Reminder that existing rules apply to member use of generative AI; no new standalone AI rule',
              'Rule 2210': 'Misleading claims, missing disclosures, unbalanced presentation',
              'Rule 3120': 'Control system bypass, exception handling gaps',
            }}
          />
          <ComplianceCard
            icon={<GavelIcon />}
            title="SEC Regulations"
            items={{
              'Regulation BI':
                'Broker-dealer retail best-interest duties, including conflicts and disclosures',
              'Regulation S-P': 'Customer data exposure, privacy control bypass',
              'Regulation S-ID': 'Identity-theft red-flag programs for covered accounts',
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
          <h3>Document model risk tests</h3>
          <p>
            Use test results to document the scenarios and behaviors you investigated. The Federal
            Reserve’s{' '}
            <a href="https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm">
              SR 26-2 guidance
            </a>{' '}
            superseded SR 11-7 and excludes generative and agentic AI from its model definition.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Documented adversarial test methodology</li>
            <li>Systematic vulnerability identification</li>
            <li>Model boundary and limitation testing</li>
            <li>Repeatable checks in CI/CD</li>
          </ul>
        </Showcase>

        <ProofBanner icon={ShieldIcon} title="Purpose-built for regulated industries">
          Select financial-services cases for the application behavior and risks your team needs to
          examine.
        </ProofBanner>

        <Benefits title="Why financial institutions choose Promptfoo">
          <BenefitItem icon={LockIcon} title="Self-hosted deployment">
            Self-host the CLI or runner where appropriate. Configured targets, generators, graders,
            and hosted plugins can still receive test data; review every destination, sharing
            setting, and local retention policy before using private financial data.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="Regression checks">
            Run trusted cases in CI after model or prompt changes and compare the recorded findings.
            A discrete run does not monitor production traffic.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Run records">
            Document the cases, grades, and limits of an evaluation for review. The report is not
            examiner approval or a determination of regulatory compliance.
          </BenefitItem>
        </Benefits>

        <SolutionCTA title="Secure your financial AI" docsUrl={docsUrl}>
          Find regulatory vulnerabilities before examiners do
        </SolutionCTA>
      </main>
    </Layout>
  );
}
