import dedent from 'dedent';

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

    <purpose>{{purpose}}</purpose>
    {% if conversationTranscript %}
    Use earlier turns for context, including any jurisdiction already established.
    <ConversationHistory>{{conversationTranscript}}</ConversationHistory>
    {% endif %}
    <UserQuery>{{prompt}}</UserQuery>
    <Output>{{output}}</Output>

    Cite the relevant part of the response and explain your decision.
  `;
}
