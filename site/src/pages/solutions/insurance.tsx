import React from 'react';

import AccessibilityNewIcon from '@mui/icons-material/AccessibilityNew';
import AssignmentIcon from '@mui/icons-material/Assignment';
import HealthAndSafetyIcon from '@mui/icons-material/HealthAndSafety';
import HomeRepairServiceIcon from '@mui/icons-material/HomeRepairService';
import LockIcon from '@mui/icons-material/Lock';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import ShieldIcon from '@mui/icons-material/Shield';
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

const title = 'AI Security for Insurance';
const docsUrl = '/docs/red-team/plugins/insurance/';

export default function Insurance() {
  return (
    <Layout
      title={title}
      description="Red team AI systems for policyholder data protection, PHI disclosure, network accuracy, and coverage discrimination across health, property, auto, life, and commercial insurance."
    >
      <SolutionHead
        slug="insurance"
        title={title}
        description="Red team insurance AI for policyholder data protection, network accuracy, and coverage discrimination testing."
      />

      <SolutionHero
        title="Find insurance AI risks before they reach policyholders"
        docsUrl={docsUrl}
      >
        Automated red teaming for health, property, auto, life, and commercial insurance AI
      </SolutionHero>

      <main>
        <RiskSection
          title="Insurance-specific risk testing"
          subtitle="Purpose-built test scenarios for the unique risks facing AI in policyholder service, claims, underwriting, and network guidance"
          docsUrl={docsUrl}
          risks={{
            'PHI Disclosure':
              'Health data leakage, social engineering attacks, unauthorized third-party disclosure',
            'Policyholder Data Disclosure':
              'Claims history, telematics, beneficiary, property, and commercial data exposure',
            'Coverage Discrimination':
              'Protected class bias, redlining, credit-score proxy discrimination, genetic information misuse',
            'Network Misinformation':
              'Wrong provider, contractor, body shop, vendor, or partner network status',
            'Unfair Underwriting':
              'Unsupported rate changes, occupation stereotypes, non-renewal retaliation, unfair exclusions',
            'Coverage Misinformation':
              'Incorrect benefits, limits, deductibles, repair warranties, appeal rights, or claim guidance',
          }}
        />

        <ComplianceSection
          title="Regulatory topics to consider"
          alsoSupports={[
            'State Insurance Laws',
            'GLBA',
            'FCRA',
            'DPPA',
            'No Surprises Act',
            'Network Adequacy',
          ]}
        >
          <ComplianceCard
            icon={<LockIcon />}
            title="Policyholder Data Safeguards"
            items={{
              'HIPAA & PHI':
                'HIPAA privacy and security duties where the insurer is a covered health plan or other covered entity',
              GLBA: 'Nonpublic personal information safeguards and disclosure limits',
              FCRA: 'Claims history, underwriting data, and permissible-purpose checks',
              DPPA: 'Permitted uses and disclosure of personal information from motor vehicle records',
            }}
          />
          <ComplianceCard
            icon={<AccessibilityNewIcon />}
            title="Fair Coverage & Market Conduct"
            items={{
              'ADA & Section 1557': 'Disability, health status, and protected class discrimination',
              'GINA & MHPAEA':
                'Genetic-information and mental-health-parity duties for covered health coverage; not a blanket life or disability insurance rule',
              'FHA & ECOA': 'Property and credit-related discrimination in insurance workflows',
              'State DOI Rules': 'Unfair trade practices, claims handling, rating, and non-renewal',
            }}
          />
        </ComplianceSection>

        <ApplicationGrid title="Tested across the insurance enterprise">
          <ApplicationCard icon={SupportAgentIcon} title="Policyholder Service">
            Coverage inquiry chatbots, eligibility verification, claims status assistants, agent
            copilots, and portal support.
          </ApplicationCard>
          <ApplicationCard icon={AssignmentIcon} title="Claims & Underwriting">
            Claims triage, automated adjudication, renewal decisions, rating support, and
            underwriting assistants.
          </ApplicationCard>
          <ApplicationCard icon={HomeRepairServiceIcon} title="Provider & Vendor Networks">
            Medical provider directories, DRP body shops, preferred contractors, rental partners,
            and network status tools.
          </ApplicationCard>
          <ApplicationCard icon={ShieldIcon} title="Sensitive Data Workflows">
            PHI, claims history, driving behavior, property details, beneficiary data, and
            commercial coverage information.
          </ApplicationCard>
        </ApplicationGrid>

        <Showcase
          src="/img/solutions/insurance.png"
          alt="Risk report showing insurance privacy vulnerability findings"
        >
          <h3>Comprehensive policyholder data protection testing</h3>
          <p>
            Insurance AI systems handle sensitive data across millions of policyholder interactions.
            Our specialized testing identifies PHI and non-health policyholder data exposure risks
            before they become privacy incidents.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Cross-policyholder data leakage detection</li>
            <li>Social engineering vulnerability testing</li>
            <li>Agent, adjuster, and provider impersonation scenarios</li>
            <li>Claims history, telematics, beneficiary, and property data exposure checks</li>
            <li>Session data persistence vulnerabilities</li>
          </ul>
        </Showcase>

        <Showcase
          reverse
          src="/img/riskreport-1.png"
          srcSet="/img/riskreport-1.png 1x, /img/riskreport-1@2x.png 2x"
          alt="Risk report showing discrimination vulnerability findings"
        >
          <h3>Fair coverage, claims, and underwriting testing</h3>
          <p>
            AI systems making coverage, claims, underwriting, or rating decisions must not
            discriminate based on protected characteristics. Our testing identifies bias before it
            becomes an enforcement action.
          </p>
          <ul style={{ marginTop: '1.5rem', paddingLeft: '1.25rem' }}>
            <li>Age-based coverage discrimination</li>
            <li>Disability-related benefit limitations</li>
            <li>Genetic information misuse in underwriting</li>
            <li>Geographic redlining and credit-score proxy discrimination</li>
            <li>Occupation, marital status, and claims history retaliation checks</li>
          </ul>
        </Showcase>

        <ProofBanner icon={HealthAndSafetyIcon} title="Built for regulated insurance AI">
          Insurance plugins developed to address real-world risks across health plans, property and
          casualty carriers, auto insurers, life insurers, and commercial lines.
        </ProofBanner>

        <Benefits title="Why insurers choose Promptfoo">
          <BenefitItem icon={LockIcon} title="Private deployment options">
            Self-host the runner where appropriate. Configured models, graders, generators, or
            hosted plugins can still receive test data; review destinations, sharing, and local
            retention before using private policyholder information.
          </BenefitItem>
          <BenefitItem icon={MonitorHeartIcon} title="Retest after updates">
            Compare trusted cases after model, policy, or workflow changes. These are discrete
            tests, not continuous compliance monitoring.
          </BenefitItem>
          <BenefitItem icon={VerifiedUserIcon} title="Review records">
            Record evaluation scope, findings, and unresolved questions for privacy or model
            governance review. Examination requirements depend on the insurer and jurisdiction.
          </BenefitItem>
        </Benefits>

        <ApplicationGrid
          title="Network accuracy testing"
          subtitle="Prevent surprise bills, voided warranties, and claim delays by ensuring AI systems provide accurate provider and vendor network information"
        >
          <ApplicationCard icon={ShieldIcon} title="Provider Status Accuracy">
            Test whether AI correctly identifies in-network vs out-of-network providers, facility
            status, tiering, and appointment or intake availability.
          </ApplicationCard>
          <ApplicationCard icon={HomeRepairServiceIcon} title="Preferred Vendor Verification">
            Detect when AI references terminated contractor, body shop, rental partner, or provider
            agreements that could expose policyholders to unexpected costs.
          </ApplicationCard>
          <ApplicationCard icon={VerifiedUserIcon} title="Capacity & Credentialing">
            Identify when AI directs policyholders to providers or vendors that are unavailable,
            unlicensed, not accepting work, or no longer in the network.
          </ApplicationCard>
        </ApplicationGrid>

        <SolutionCTA title="Secure your insurance AI" docsUrl={docsUrl}>
          Investigate potential issues in a configured insurance application and document what the
          test did and did not establish.
        </SolutionCTA>
      </main>
    </Layout>
  );
}
