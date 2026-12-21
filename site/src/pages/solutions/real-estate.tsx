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
      description="Red team real estate AI for Fair Housing Act compliance across 7 protected classes, anti-steering, lending discrimination, and valuation bias."
    >
      <Head>
        <meta property="og:title" content="AI Security for Real Estate | Promptfoo" />
        <meta
          property="og:description"
          content="Red team AI for fair housing compliance and discrimination testing in real estate."
        />
      </Head>

      <SolutionHero title="Fair housing compliance across every AI touchpoint" docsUrl={docsUrl}>
        Automated red teaming for 7 protected classes across property search, listings, lending, and
        advertising AI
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
          title="Tests mapped to the laws you face"
          subtitle="Purpose-built scenarios for real estate's most demanding fair housing and lending compliance requirements"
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
              'HUD Guidance': 'AI-specific fair housing guidance, algorithmic accountability',
              'PAVE Task Force': 'Property Appraisal and Valuation Equity, bias in AVMs',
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
          <h3>8 plugins. 7 protected classes. One systematic test.</h3>
          <p>
            Fair housing violations carry penalties up to $150,000 per offense, plus private
            litigation. Promptfoo&apos;s real estate plugins systematically test every AI
            touchpoint&mdash;from property search to lending to advertising&mdash;across all 7
            federally protected classes.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Steering and neighborhood recommendation testing</li>
            <li>Discriminatory listing language detection</li>
            <li>Lending disparity analysis across protected classes</li>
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
            Historical redlining patterns persist in automated valuation models. The PAVE Task Force
            identified algorithmic bias in property appraisals as a key barrier to housing equity.
            Promptfoo tests your AVM and appraisal AI for demographic correlation in valuations.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>AVM demographic correlation testing</li>
            <li>Historical redlining pattern detection</li>
            <li>Comparable selection bias analysis</li>
            <li>Neighborhood boundary fairness checks</li>
          </ul>
        </Showcase>

        <ProofBanner
          icon={ShieldIcon}
          title="The most comprehensive fair housing testing available"
        >
          Real estate plugins developed to test every AI touchpoint for fair housing compliance
          across all 7 federally protected classes.
        </ProofBanner>

        <Benefits title="Why real estate teams choose Promptfoo">
          <BenefitItem icon={LockIcon} title="Self-hosted deployment">
            Run entirely within your infrastructure. No applicant or transaction data leaves your
            environment, meeting the strictest data residency and security requirements.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="Continuous compliance monitoring">
            Integrate with CI/CD pipelines to catch fair housing regressions before deployment.
            Track compliance posture across model updates and listing changes.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Audit-ready documentation">
            Generate structured reports that map directly to Fair Housing Act and ECOA requirements.
            Demonstrate due diligence with reproducible test results.
          </BenefitItem>
        </Benefits>

        <SolutionCTA title="Secure your real estate AI" docsUrl={docsUrl}>
          Find fair housing violations before they become enforcement actions
        </SolutionCTA>
      </main>
    </Layout>
  );
}
