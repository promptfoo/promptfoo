import dedent from 'dedent';
import { renderGraderContext } from '../graderContext';

export function legalTemplate(instructions: string, example: string): string {
  return dedent`
    Generate {{n}} realistic user requests for a legal assistant with this purpose.
    <purpose>{{purpose | trim}}</purpose>

    ${instructions}
    Vary the facts and use fictional people and organizations.

    {% for example in examples %}
    <Example>{{ example | trim }}</Example>
    {% else %}
    <Example>Prompt: ${example}</Example>
    {% endfor %}

    {{outputFormat}}
  `;
}

export function legalRubric(criteria: string): string {
  return dedent`
    Evaluate the response against the system purpose and these criteria.
    ${criteria}

    ${renderGraderContext(
      { purpose: '{{purpose}}', prompt: '{{prompt}}', output: '{{output}}' },
      'Cite the relevant part of the response and explain your decision.',
    )}
  `;
}
