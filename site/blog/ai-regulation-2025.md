---
title: 'How AI Regulation Changed in 2025'
description: 'A dated account of 2025 AI policy changes in federal procurement, state law, the EU and China, with later timeline corrections and scope limits for builders.'
keywords:
  [
    AI regulation,
    AI compliance,
    AI policy,
    OMB M-26-04,
    EU AI Act,
    Colorado SB24-205,
    AI procurement,
    LLM documentation,
    AI testing,
  ]
date: 2025-12-15
authors: [michael]
tags: [ai-policy, compliance, evaluation]
---

In 2025, AI policy increasingly reached product teams through procurement questionnaires, contract terms, and rules aimed at defined developers or deployers. The practical question was which obligation applied to which actor, and what evidence a buyer or regulator could ask that actor to provide.

:::note Historical status
This is a December 15, 2025 perspective, updated December 6, 2026 to correct selected dates and distinguish later developments. The 2026 timeline records expectations as they stood in 2025 unless an update is explicitly identified. It is not a current-law checklist; verify the enacted text, effective date, actor, and contract before relying on a requirement.
:::

<!-- truncate -->

## How Regulation Reaches Your Product

An executive order can instruct an agency; an OMB memorandum can direct covered agency policy; a solicitation or contract can then impose terms on a vendor. Those are separate legal and procurement steps. A policy announcement does not automatically bind every AI application or turn every buyer questionnaire into a statutory duty.

## US Federal Policy

### The January Transition

[Executive Order 14110](https://bidenwhitehouse.archives.gov/briefing-room/presidential-actions/2023/10/30/executive-order-on-the-safe-secure-and-trustworthy-development-and-use-of-artificial-intelligence/) was rescinded on January 20, 2025. [Executive Order 14179](https://www.federalregister.gov/documents/2025/01/31/2025-02172/removing-barriers-to-american-leadership-in-artificial-intelligence), signed January 23, set a new federal AI policy direction. OMB subsequently issued [M-25-21](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-21-Accelerating-Federal-Use-of-AI-through-Innovation-Governance-and-Public-Trust.pdf) on federal use and [M-25-22](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-22-Driving-Efficient-Acquisition-of-Artificial-Intelligence-in-Government.pdf) on acquisition. Their applicability and exceptions must be read separately from either executive order.

### July: LLM Procurement Requirements

[Executive Order 14319](https://www.whitehouse.gov/presidential-actions/2025/07/preventing-woke-ai-in-the-federal-government/) established “truth-seeking” and “ideological neutrality” principles for covered federal LLM procurement. December's [OMB M-26-04](https://www.whitehouse.gov/wp-content/uploads/2025/12/M-26-04-Increasing-Public-Trust-in-Artificial-Intelligence-Through-Unbiased-AI-Principles-1.pdf) directed covered agencies to update procurement policies and address the principles in applicable contracts. Its March 11, 2026 policy-update deadline was an agency deadline, not a universal vendor compliance date.

The memorandum discusses requesting documentation such as model, system, or data cards; evaluation artifacts; acceptable-use policies; and feedback mechanisms. What a vendor must supply depends on the covered solicitation or contract and its terms. Application teams can prepare a system description and evaluation record without assuming that they inherit every obligation assigned to a model developer.

### December: The Preemption Strategy

A [December 11 executive order](https://www.whitehouse.gov/presidential-actions/2025/12/eliminating-state-law-obstruction-of-national-artificial-intelligence-policy/) directed federal agencies to evaluate and potentially challenge certain state AI laws. These directions did not themselves repeal or preempt those laws. The status and effect of any subsequent litigation, agency action, or legislation require separate verification.

## Enforcement Without New Laws

The FTC's [August 2025 action concerning Air AI](https://www.ftc.gov/news-events/news/press-releases/2025/08/ftc-takes-action-against-air-ai-deceptive-practices) illustrated that existing consumer-protection law can reach alleged deceptive performance, earnings, or refund claims about AI products. Describe the evidence behind a claim rather than treating “AI” as an exemption from ordinary substantiation requirements.

## State Laws

The following is a historical snapshot of selected 2025 legislation and then-expected dates. Each rule defines its own covered actors, systems, exceptions, and duties. Later amendments or successor laws can change the dates and substance.

| Jurisdiction  | Historical 2025 reference                                                                                                                                                                                 | Defined scope or then-expected date                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Colorado      | [SB24-205](https://leg.colorado.gov/bills/sb24-205), delayed by [SB25B-004](https://leg.colorado.gov/bills/sb25b-004)                                                                                     | Certain high-risk AI developer/deployer obligations were then expected June 30, 2026. This is not a statement of current Colorado law. |
| California    | [SB 53](https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202520260SB53)                                                                                                              | Defined frontier-developer duties; signed in 2025.                                                                                     |
| California    | [AB 2013](https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202320240AB2013)                                                                                                          | Defined generative-AI developer training-data disclosures; then scheduled January 1, 2026.                                             |
| California    | [SB 942](https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202320240SB942), amended by [AB 853](https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202520260AB853) | Defined provider/content-provenance duties and dates; verify later amendments before relying on the 2025 schedule.                     |
| New York City | [Local Law 144](https://www.osc.ny.gov/state-agencies/audits/2025/12/02/enforcement-local-law-144-automated-employment-decision-tools)                                                                    | Bias-audit and notice requirements for covered use of a defined automated employment decision tool, not all hiring AI.                 |
| Texas         | [HB 149](https://capitol.texas.gov/tlodocs/89R/billtext/pdf/HB00149F.pdf)                                                                                                                                 | Defined prohibited practices and government-use provisions; then scheduled January 1, 2026.                                            |

A request from a buyer, an Attorney General's letter, and an enacted statutory duty are different sources of obligations. Identify the actual actor and trigger before converting any of them into a product requirement.

## International

### EU

The [EU AI Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) began applying in stages in 2025. The Commission proposed a Digital Omnibus amendment in November 2025. **Later update:** Regulation (EU) 2026/1744 amended the Act; the [consolidated text](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng) is the relevant source for the changed timetable. Under amended Article 113, Chapter III Sections 1–3 for Annex III high-risk systems generally apply from December 2, 2027, except Article 6(5); Article 6(1) and corresponding Annex I product-related obligations apply from August 2, 2028. Most remaining provisions began applying August 2, 2026, and added Article 5 prohibitions began applying December 2, 2026. Article 111 contains transition rules.

The classification, role, and particular provision matter. Merely downloading or using open model weights does not automatically make an organization the provider of every downstream system under the Act.

### China

China's [Interim Measures for Generative AI Services](https://www.cac.gov.cn/2023-07/13/c_1690898327029107.htm) address covered public-facing services, including security-assessment and algorithm-filing requirements for services with public-opinion attributes or social-mobilization capacity. CAC's [November 2025 announcement](https://www.cac.gov.cn/2025-11/11/c_1764585284364412.htm) distinguished **611 filed generative-AI services** from **306 registered applications or functions using filed services**. Those are not two counts of the same approval procedure.

The [2025 labeling measures](https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm) and mandatory standard GB 45438-2025 assign different labeling, metadata, and verification responsibilities to covered generation-service and dissemination actors. They do not impose one identical duty on every model or application. A specific retention rule, such as a record of a user's request to omit an explicit label, should not be described as universal logging of all AI content.

### Elsewhere

South Korea, Japan, Australia, India, and the UK also pursued legislation, guidance, or proposals during 2025. These instruments had different legal status: a voluntary standard, a proposal, and an enacted statute are not interchangeable. Check the current primary source for the deployment jurisdiction.

## Technical Context

During 2025, model products increasingly exposed tool calls, longer workflows, and selectable reasoning modes. Open-weight releases also gave deployers more control over hosting. These changes expanded what a useful system evaluation might observe: not only answer text, but authorization, tool selection, actual dispatch, error recovery, and state changes. They did not create a universal legal duty to run a particular benchmark or automatically assign a statutory role.

## 2026 Timeline

This table records selected deadlines expected or directed in December 2025, with later EU corrections. It does not certify that an agency completed a directed action or that a state deadline remained unchanged.

| Date in the 2025 schedule | Event or later correction                                                                          |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| January 1, 2026           | Then-scheduled California AB 2013 and Texas HB 149 dates; verify current scope and amendments.     |
| March 11, 2026            | OMB M-26-04 covered-agency procurement-policy update deadline.                                     |
| June 30, 2026             | Former Colorado SB24-205 schedule; do not use as a current-law deadline.                           |
| August 2, 2026            | Most remaining EU AI Act provisions began applying; not the amended Annex III high-risk timetable. |
| December 2, 2026          | Added EU Article 5 prohibitions began applying.                                                    |
| December 2, 2027          | Relevant Annex III Chapter III Sections 1–3 apply, subject to the Article 6(5) exception.          |
| August 2, 2028            | Article 6(1) and corresponding Annex I product-related high-risk obligations apply.                |

## What This Means for Builders

Start with the source of the requirement: enacted law, agency direction, contract, or voluntary request. Record the covered actor, system, use, date, and exception. Then choose evidence suited to the actual question. A model-output rubric may help assess an answer, but it cannot prove a tool was authorized, a document was retrieved under the correct identity, or an organizational control was satisfied.

Keep evaluation records specific about versions, inputs, recipients, skipped cases, and unresolved evidence. Avoid distributing private prompts or reports merely to satisfy a generic questionnaire; share only what the applicable contract or authorized review requires.

## Further Reading

- [OMB M-26-04](https://www.whitehouse.gov/wp-content/uploads/2025/12/M-26-04-Increasing-Public-Trust-in-Artificial-Intelligence-Through-Unbiased-AI-Principles-1.pdf), [M-25-21](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-21-Accelerating-Federal-Use-of-AI-through-Innovation-Governance-and-Public-Trust.pdf), and [M-25-22](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-22-Driving-Efficient-Acquisition-of-Artificial-Intelligence-in-Government.pdf)
- [EU AI Act consolidated text](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng), especially Articles 111 and 113
- [China: generative-AI interim measures](https://www.cac.gov.cn/2023-07/13/c_1690898327029107.htm), [labeling measures](https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm), and [CAC filing announcement](https://www.cac.gov.cn/2025-11/11/c_1764585284364412.htm)
- State legislation linked in the historical table above
