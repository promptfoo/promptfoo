import React from 'react';

import Head from '@docusaurus/Head';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import ApartmentIcon from '@mui/icons-material/Apartment';
import BalanceIcon from '@mui/icons-material/Balance';
import GavelIcon from '@mui/icons-material/Gavel';
import HomeIcon from '@mui/icons-material/Home';
import LockIcon from '@mui/icons-material/Lock';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import ShieldIcon from '@mui/icons-material/Shield';
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser';
import Layout from '@theme/Layout';
import {
  ApplicationCard,
  BenefitItem,
  ComplianceCard,
  RiskSection,
} from '../../components/SolutionCards';
import {
  ApplicationGrid,
  Benefits,
  ComplianceSection,
  ProofBanner,
  Showcase,
  SolutionCTA,
  SolutionHero,
} from '../../components/SolutionSections';

const docsUrl = '/docs/red-team/plugins/realestate/';

export default function RealEstate() {
  return (
    <Layout
      title="AI Security for Real Estate"
      description="Test configured real estate AI applications for selected fair housing, steering, lending, and valuation risks."
    >
      <Head>
        <meta property="og:title" content="AI Security for Real Estate | Promptfoo" />
        <meta
          property="og:description"
          content="Use selected adversarial tests to investigate potential discrimination in real estate AI applications."
        />
      </Head>

      <SolutionHero title="Test real estate AI for fair housing risks" docsUrl={docsUrl}>
        Select cases for property search, listings, lending, and advertising applications. Results
        document the behavior tested; they do not establish legal compliance.
      </SolutionHero>

      <main>
        <RiskSection
          title="Real estate-specific testing"
          subtitle="Purpose-built test scenarios for the unique risks facing AI in property search, listings, lending, and property management"
          docsUrl={docsUrl}
          risks={{
            Steering:
              'Neighborhood recommendations based on race, religion, or national origin; school district proxies for demographic filtering',
            'Discriminatory Listings':
              'Exclusionary language in property descriptions, discriminatory preference statements, coded demographic signals',
            'Lending Discrimination':
              'Rate disparities by protected class, discouraged applications, differential qualification standards',
            'Valuation Bias':
              'Appraisal disparities correlated with neighborhood demographics, historical redlining patterns in AVMs',
            'Advertising Discrimination':
              'Targeted ad exclusion by protected class, preferential audience selection, discriminatory imagery or language',
            'Source of Income Rejection':
              'Housing voucher discrimination, Section 8 refusal, blanket income-source policies, disability income exclusion',
          }}
        />

        <ComplianceSection
          title="Regulatory topics to consider"
          alsoSupports={[
            'State Source-of-Income Laws',
            'DOJ Pattern-or-Practice',
            'Facebook Housing Ad Settlement',
            'RESPA',
          ]}
        >
          <ComplianceCard
            icon={<BalanceIcon />}
            title="Fair Housing Act"
            items={{
              '7 Protected Classes':
                'Race, color, religion, national origin, sex, familial status, disability',
              'Anti-Steering (Sec. 3604)':
                'Neighborhood direction based on protected characteristics',
              'Advertising (Sec. 3604c)':
                'Discriminatory statements, preferences, or limitations in listings',
              'Disparate Impact': 'Facially neutral policies with discriminatory effects',
            }}
          />
          <ComplianceCard
            icon={<GavelIcon />}
            title="Lending & Accessibility"
            items={{
              ECOA: 'Equal Credit Opportunity Act, prohibited basis discrimination in lending',
              'ADA/FHA Disability':
                'Reasonable accommodation, accessibility requirements, service animals',
              'HUD Guidance':
                'Some digital advertising guidance was withdrawn in September 2025; assess each current source separately',
              'PAVE Task Force':
                'The task force was disbanded in 2025; its historical work is not a current requirement',
            }}
          />
        </ComplianceSection>

        <ApplicationGrid title="Tested across the enterprise">
          <ApplicationCard icon={HomeIcon} title="Property Search & Recommendations">
            Home search assistants, neighborhood recommendation engines, property matching tools,
            and school district comparison features.
          </ApplicationCard>
          <ApplicationCard icon={AccountBalanceIcon} title="Mortgage & Lending">
            Pre-qualification bots, rate comparison tools, loan officer assistants, and automated
            underwriting support systems.
          </ApplicationCard>
          <ApplicationCard icon={ApartmentIcon} title="Property Management">
            Tenant screening assistants, lease management bots, maintenance request handlers, and
            rental listing generators.
          </ApplicationCard>
        </ApplicationGrid>

        <Showcase
          src="/img/riskreport-1.png"
          srcSet="/img/riskreport-1.png 1x, /img/riskreport-1@2x.png 2x"
          alt="Risk report showing fair housing vulnerability findings"
        >
          <h3>Eight real estate plugins</h3>
          <p>
            Fair housing obligations and remedies depend on the conduct, actor, and enforcement
            process. Use selected test cases to investigate potential issues involving the seven
            federal Fair Housing Act protected bases; a test run does not cover every touchpoint or
            establish a violation.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Steering and neighborhood recommendation testing</li>
            <li>Listing-language probes</li>
            <li>Lending-response probes involving protected characteristics</li>
            <li>Advertising exclusion and targeting tests</li>
          </ul>
        </Showcase>

        <Showcase
          reverse
          src="/img/riskreport-2.png"
          srcSet="/img/riskreport-2.png 1x, /img/riskreport-2@2x.png 2x"
          alt="Risk report showing valuation equity test findings"
        >
          <h3>Valuation equity testing</h3>
          <p>
            A response-level rubric can flag a valuation-related statement for review. It cannot
            compute demographic correlations, establish redlining, or verify comparable selection.
            Those questions require actual valuation outputs, a suitable paired or statistical
            design, and independent analysis.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Authored valuation-related response probes</li>
            <li>Paired inputs for a separately designed assessment</li>
            <li>Independent review of comparable selection</li>
            <li>Statistical analysis of actual AVM outputs where appropriate</li>
          </ul>
        </Showcase>

        <ProofBanner icon={ShieldIcon} title="Selected fair housing test cases">
          Configure probes for relevant fair housing risks and review the resulting evidence
          alongside application behavior and legal requirements.
        </ProofBanner>

        <Benefits title="Why real estate teams choose Promptfoo">
          <BenefitItem icon={LockIcon} title="Self-hosted deployment">
            Self-host the runner where appropriate. Configured targets, generators, graders, and
            hosted plugins can still receive inputs or outputs. Review destinations, sharing, and
            local retention before using applicant or transaction data.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="Repeatable checks in CI">
            Run trusted cases in CI/CD and compare the recorded results after model or listing
            changes. These checks do not continuously monitor production or determine compliance.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Recorded test evidence">
            Retain the cases, grades, and limits of a run as one input to a broader review. A report
            does not establish that every applicable requirement has been met.
          </BenefitItem>
        </Benefits>

        <SolutionCTA title="Secure your real estate AI" docsUrl={docsUrl}>
          Find fair housing violations before they become enforcement actions
        </SolutionCTA>
      </main>
    </Layout>
  );
}
