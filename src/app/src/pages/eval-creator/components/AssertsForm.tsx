import { Badge } from '@app/components/ui/badge';
import { Button } from '@app/components/ui/button';
import { Card } from '@app/components/ui/card';
import { DeleteIcon } from '@app/components/ui/icons';
import { Label } from '@app/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { Textarea } from '@app/components/ui/textarea';
import type { Assertion, AssertionOrSet, AssertionType } from '@promptfoo/types';

interface AssertsFormProps {
  asserts: AssertionOrSet[];
  onChange: (asserts: AssertionOrSet[]) => void;
}

// Most common assertion types first, then alphabetically by category
const assertTypes: AssertionType[] = [
  // Most common LLM-based assertions
  'similar',
  'llm-rubric',
  'factuality',
  'model-graded-closedqa',

  // Common string matching
  'contains',
  'icontains',
  'equals',
  'starts-with',
  'regex',

  // Multiple value matching
  'contains-all',
  'contains-any',

  // Format validation
  'is-json',
  'contains-json',
  'is-xml',
  'contains-xml',
  'is-sql',
  'contains-sql',

  // Other LLM-based
  'answer-relevance',
  'context-faithfulness',
  'context-recall',
  'context-relevance',
  'g-eval',
  'moderation',
  'pi',
  'select-best',

  // Function call validation
  'is-valid-function-call',
  'is-valid-openai-function-call',
  'is-valid-openai-tools-call',
  'skill-used',
  'trajectory:goal-success',
  'trajectory:tool-args-match',
  'trajectory:tool-used',
  'trajectory:tool-sequence',
  'trajectory:step-count',

  // Metrics
  'bleu',
  'cost',
  'finish-reason',
  'latency',
  'perplexity',
  'perplexity-score',
  'rouge-l',
  'rouge-n',
  'rouge-s',
  'webhook',

  // Negations
  'not-contains',
  'not-contains-all',
  'not-contains-any',
  'not-contains-json',
  'not-equals',
  'not-icontains',
  'not-is-json',
  'not-regex',
  'not-rouge-l',
  'not-rouge-n',
  'not-rouge-s',
  'not-similar',
  'not-starts-with',
  'not-webhook',
];

// Assertion types that accept comma-separated values
const ARRAY_VALUE_ASSERTION_TYPES = new Set<AssertionType>([
  'contains-any',
  'contains-all',
  'not-contains-any',
  'not-contains-all',
]);

// Assertion types that require an LLM
const LLM_ASSERTION_TYPES = new Set<AssertionType>([
  'similar',
  'llm-rubric',
  'factuality',
  'model-graded-closedqa',
  'answer-relevance',
  'context-faithfulness',
  'context-recall',
  'context-relevance',
  'g-eval',
  'moderation',
  'pi',
  'select-best',
  'trajectory:goal-success',
]);

const AssertsForm = ({ asserts, onChange }: AssertsFormProps) => {
  const updateAssert = (index: number, changes: Partial<Assertion>) => {
    onChange(
      asserts.map((assert, i) =>
        i === index && assert.type !== 'assert-set' ? { ...assert, ...changes } : assert,
      ),
    );
  };

  return (
    <div className="space-y-4">
      <h3 className="text-lg font-semibold">Assertions</h3>

      {asserts.length > 0 && (
        <div className="space-y-3">
          {asserts.map((assert, index) =>
            assert.type === 'assert-set' ? (
              <p key={index} className="text-sm text-muted-foreground">
                Edit this assertion set in YAML.
              </p>
            ) : (
              <Card key={index} className="p-4">
                <div className="space-y-3">
                  {/* Header: Type selector and delete button */}
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Label htmlFor={`assert-type-${index}`} className="text-sm font-medium">
                        Type
                      </Label>
                      {LLM_ASSERTION_TYPES.has(assert.type) && (
                        <Badge variant="secondary" className="text-xs">
                          LLM
                        </Badge>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => onChange(asserts.filter((_, i) => i !== index))}
                      className="shrink-0"
                      aria-label="Remove assertion"
                    >
                      <DeleteIcon className="size-4" />
                    </Button>
                  </div>

                  {/* Type selector */}
                  <Select
                    value={assert.type}
                    onValueChange={(type) => updateAssert(index, { type: type as AssertionType })}
                  >
                    <SelectTrigger id={`assert-type-${index}`}>
                      <SelectValue placeholder="Select type" />
                    </SelectTrigger>
                    <SelectContent className="max-h-[300px]">
                      {assertTypes.map((type) => (
                        <SelectItem key={type} value={type}>
                          {type}
                          {LLM_ASSERTION_TYPES.has(type) && ' (LLM)'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {/* Value textarea */}
                  <div className="space-y-2">
                    <Label htmlFor={`assert-value-${index}`} className="text-sm font-medium">
                      Value
                    </Label>
                    <Textarea
                      id={`assert-value-${index}`}
                      placeholder="Enter expected value or criteria..."
                      value={
                        typeof assert.value === 'string'
                          ? assert.value
                          : typeof assert.value === 'number' || typeof assert.value === 'boolean'
                            ? String(assert.value)
                            : ''
                      }
                      onChange={(e) => updateAssert(index, { value: e.target.value })}
                      className="min-h-20 resize-y"
                    />
                    {ARRAY_VALUE_ASSERTION_TYPES.has(assert.type) && (
                      <p className="text-xs text-muted-foreground">
                        Separate values with commas, e.g.{' '}
                        <code className="rounded bg-muted px-1 py-0.5 font-mono">hello, world</code>
                      </p>
                    )}
                    {(assert.type === 'regex' || assert.type === 'not-regex') && (
                      <p className="text-xs text-muted-foreground">
                        Enter a regular expression pattern, e.g.{' '}
                        <code className="rounded bg-muted px-1 py-0.5 font-mono">hello.*world</code>
                      </p>
                    )}
                  </div>
                </div>
              </Card>
            ),
          )}
        </div>
      )}

      <Button
        variant="outline"
        onClick={() => onChange([...asserts, { type: 'equals', value: '' }])}
      >
        Add Assertion
      </Button>
    </div>
  );
};

export default AssertsForm;
