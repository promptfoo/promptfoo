import { useEffect, useState } from 'react';

import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import AssertsForm from './AssertsForm';
import VarsForm from './VarsForm';
import type { TestCase } from '@promptfoo/types';

interface TestCaseFormProps {
  open: boolean;
  onAdd: (testCase: TestCase, shouldClose: boolean) => void;
  varsList: string[];
  initialValues?: TestCase;
  onCancel: () => void;
}

const TestCaseForm = ({ open, onAdd, varsList, initialValues, onCancel }: TestCaseFormProps) => {
  const [draft, setDraft] = useState(initialValues);
  const description = draft?.description || '';
  const asserts = draft?.assert || [];

  useEffect(() => {
    setDraft(open ? initialValues : undefined);
  }, [open, initialValues]);

  const handleAdd = (close: boolean) => {
    onAdd({ description, vars: draft?.vars || {}, assert: asserts }, close);
    setDraft(undefined);
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onCancel()}>
      <DialogContent className="flex max-h-[85vh] max-w-4xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>{initialValues ? 'Edit Test Case' : 'Add Test Case'}</DialogTitle>
        </DialogHeader>

        <div
          data-testid="test-case-dialog-scroll-body"
          className="min-h-0 flex-1 space-y-6 overflow-y-auto py-4"
        >
          <div className="space-y-2">
            <div className="flex items-baseline gap-1.5">
              <Label htmlFor="test-case-description" className="text-lg font-semibold">
                Description
              </Label>
              <span className="text-xs text-muted-foreground">(optional)</span>
            </div>
            <Input
              id="test-case-description"
              placeholder="Enter a description for this test case"
              value={description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </div>
          <VarsForm
            varsList={varsList}
            values={draft?.vars}
            onChange={(vars) => setDraft({ ...draft, vars })}
          />
          <AssertsForm
            asserts={asserts.filter((item) => item.type !== 'assert-set')}
            onChange={(assert) => setDraft({ ...draft, assert })}
          />
        </div>

        <DialogFooter data-testid="test-case-dialog-footer" className="shrink-0 gap-2 sm:gap-0">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          {!initialValues && (
            <Button variant="secondary" onClick={() => handleAdd(false)}>
              Add Another
            </Button>
          )}
          <Button onClick={() => handleAdd(true)}>
            {initialValues ? 'Update Test Case' : 'Add Test Case'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default TestCaseForm;
