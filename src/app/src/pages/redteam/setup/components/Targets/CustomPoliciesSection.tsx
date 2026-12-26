import { useCallback, useMemo, useRef, useState } from 'react';

import { DataTable } from '@app/components/data-table/data-table';
import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { HelperText } from '@app/components/ui/helper-text';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import { Textarea } from '@app/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { useApiHealth } from '@app/hooks/useApiHealth';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { useToast } from '@app/hooks/useToast';
import { cn } from '@app/lib/utils';
import { callApi } from '@app/utils/api';
import { makeDefaultPolicyName, makeInlinePolicyId } from '@promptfoo/redteam/plugins/policy/utils';
import { Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { readPluginCsv } from '../../utils/plugins';
import { TestCaseGenerateButton } from '../TestCaseDialog';
import { useTestCaseGeneration } from '../TestCaseGenerationProvider';
import { PolicySuggestionsSidebar } from './PolicySuggestionsSidebar';
import type { PolicyObject, RedteamPluginObject } from '@promptfoo/redteam/types';
import type { ColumnDef } from '@tanstack/react-table';

import type { Config } from '../../types';

type PolicyRow = {
  plugin: RedteamPluginObject;
  name: string;
  policyText: string;
};

type PolicyDialogState = {
  open: boolean;
  editingPolicy: PolicyRow | null;
  name: string;
  policyText: string;
  duplicate: boolean;
};

const emptyPolicyDialog: PolicyDialogState = {
  open: false,
  editingPolicy: null,
  name: '',
  policyText: '',
  duplicate: false,
};

function policyToSave({ name, policyText }: PolicyDialogState) {
  const trimmedName = name.trim();
  if (!trimmedName) {
    return null;
  }
  const text = policyText.trim();
  return text ? { text, name: trimmedName } : null;
}

export const CustomPoliciesSection = () => {
  const { config, updateConfig } = useRedTeamConfig();
  const toast = useToast();
  const { recordEvent } = useTelemetry();
  const [generating, setGenerating] = useState<RedteamPluginObject | null>(null);
  const [isUploadingCsv, setIsUploadingCsv] = useState(false);
  const [isGeneratingPolicies, setIsGeneratingPolicies] = useState(false);
  const [suggestedPolicies, setSuggestedPolicies] = useState<PolicyObject[]>([]);
  const [selected, setSelected] = useState(new Set<RedteamPluginObject>());
  const isGeneratingPoliciesRef = useRef(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const [policyDialog, setPolicyDialog] = useState(emptyPolicyDialog);

  const {
    data: { status: apiHealthStatus },
  } = useApiHealth();

  // For policy generation, we'll try regardless of Cloud status since it can work with local servers
  const showSuggestionsSidebar = Boolean(config.applicationDefinition?.purpose);

  // Test case generation state - now from context
  const { generateTestCase, isGenerating: generatingTestCase } = useTestCaseGeneration();

  // Track the exact plugin, even when imported policies share text or IDs.
  const rows = useMemo(
    () =>
      config.plugins
        .filter((p): p is RedteamPluginObject => typeof p === 'object' && p.id === 'policy')
        .map((plugin, index) => {
          const policy = plugin.config?.policy;
          return {
            plugin,
            name: (typeof policy === 'object' && policy?.name) || makeDefaultPolicyName(index),
            policyText: typeof policy === 'string' ? policy : (policy?.text ?? ''),
          };
        }),
    [config.plugins],
  );

  function savePlugins(plugins: Config['plugins']) {
    // File reads and policy hashing can finish after a new config is imported.
    if (useRedTeamConfig.getState().config.plugins !== config.plugins) {
      toast.showToast('Plugins changed. Try saving the policies again.', 'warning');
      return false;
    }
    updateConfig('plugins', plugins);
    return true;
  }

  const { editingPolicy } = policyDialog;
  const draft = policyToSave(policyDialog);

  const handleAddPolicy = () => setPolicyDialog({ ...emptyPolicyDialog, open: true });

  const handleEditPolicy = (policy: PolicyRow) => {
    setPolicyDialog({
      open: true,
      editingPolicy: policy,
      name: policy.name,
      policyText: policy.policyText,
      duplicate: false,
    });
  };

  const handleClosePolicyDialog = () => {
    setPolicyDialog((prev) => ({ ...prev, open: false, duplicate: false }));
  };

  const handleSavePolicy = async () => {
    if (!draft) {
      return;
    }
    if (rows.some((row) => row.plugin !== editingPolicy?.plugin && row.policyText === draft.text)) {
      setPolicyDialog((prev) => ({ ...prev, duplicate: true }));
      return;
    }

    const newPolicy = { id: await makeInlinePolicyId(draft.text), ...draft };
    if (editingPolicy) {
      const { plugin } = editingPolicy;
      if (!config.plugins.includes(plugin)) {
        toast.showToast('Policy changed. Reopen it to edit.', 'warning');
        return;
      }
      const updated = { ...plugin, config: { ...plugin.config, policy: newPolicy } };
      if (!savePlugins(config.plugins.map((entry) => (entry === plugin ? updated : entry)))) {
        return;
      }
      toast.showToast('Policy updated successfully', 'success');
    } else {
      if (!savePlugins([...config.plugins, { id: 'policy', config: { policy: newPolicy } }])) {
        return;
      }
      recordEvent('redteam_policy_added', { source: 'manual' });
      toast.showToast('Policy added successfully', 'success');
    }

    handleClosePolicyDialog();
  };

  const rowSelection = Object.fromEntries(
    rows.flatMap(({ plugin }, index) => (selected.has(plugin) ? [[index, true]] : [])),
  );
  const selectedCount = Object.keys(rowSelection).length;
  const handleConfirmDelete = () => {
    updateConfig(
      'plugins',
      config.plugins.filter((p) => typeof p === 'string' || !selected.has(p)),
    );
    setSelected(new Set());
    setConfirmDeleteOpen(false);
  };

  /**
   * Generates custom policies for an application given its definition and a sample of existing
   * policies. Generation occurs remotely in Promptfoo Cloud.
   */
  const handleGeneratePolicies = useCallback(async () => {
    if (!config.applicationDefinition?.purpose) {
      return;
    }

    // Guard against multiple simultaneous requests
    if (isGeneratingPoliciesRef.current) {
      return;
    }

    isGeneratingPoliciesRef.current = true;
    setIsGeneratingPolicies(true);
    try {
      // Get existing policy texts to avoid duplicates (both active and suggested)
      const existingPolicies = [
        ...rows.map((row) => row.policyText),
        ...suggestedPolicies.map((p) => p.text || ''),
      ];

      // Send the request to `/redteam/:taskId`:
      const response = await callApi('/redteam/custom-policy-generation-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          applicationDefinition: config.applicationDefinition,
          existingPolicies,
        }),
      });

      const data = await response.json();
      if (!response.ok || data.error) {
        throw new Error(
          data.details ?? data.error ?? `Failed to generate policies: ${response.status}`,
        );
      }
      const generatedPolicies: PolicyObject[] = data.result ?? [];

      if (generatedPolicies.length === 0) {
        toast.showToast(
          'No policies were generated. Try adjusting your application definition.',
          'warning',
        );
      }

      // Store as suggested policies instead of directly adding them
      setSuggestedPolicies(generatedPolicies);
    } catch (error) {
      console.error('Error generating policies:', error);
      const message = error instanceof Error ? error.message : 'Failed to generate policies';
      const errorMessage = /fetch|network/i.test(message)
        ? 'Network error. Please check your connection and try again.'
        : message.includes('timeout')
          ? 'Request timed out. Please try again.'
          : message;
      toast.showToast(errorMessage, 'error', 7500);
      setSuggestedPolicies([]);
    } finally {
      isGeneratingPoliciesRef.current = false;
      setIsGeneratingPolicies(false);
    }
  }, [config.applicationDefinition, rows, suggestedPolicies, toast]);

  const handleAddSuggestedPolicy = async (policy: PolicyObject) => {
    const newPolicy = {
      id: policy.id || (await makeInlinePolicyId(policy.text || '')),
      text: policy.text,
      name: policy.name,
    };
    if (!savePlugins([...config.plugins, { id: 'policy', config: { policy: newPolicy } }])) {
      return;
    }

    // Remove from suggested policies
    setSuggestedPolicies((prev) => prev.filter((p) => p.id !== policy.id));

    recordEvent('redteam_policy_added', { source: 'suggestion' });
    toast.showToast('Policy added successfully', 'success');
  };

  const handleRemoveSuggestedPolicy = useCallback(
    (policy: PolicyObject) => {
      // Remove from suggested policies
      setSuggestedPolicies((prev) => prev.filter((p) => p.id !== policy.id));

      recordEvent('redteam_policy_dismissed');
    },
    [recordEvent],
  );

  const handleCsvUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];

    if (!file) {
      return;
    }

    setIsUploadingCsv(true);
    try {
      const newPolicies = await readPluginCsv(await file.text());

      if (newPolicies.length > 0) {
        const imported = await Promise.all(
          newPolicies.map(async (policy, index) => {
            const text = policy.trim();
            return {
              id: await makeInlinePolicyId(text),
              text,
              name: makeDefaultPolicyName(rows.length + index),
            };
          }),
        );
        if (
          !savePlugins([
            ...config.plugins,
            ...imported.map((policy) => ({ id: 'policy', config: { policy } })),
          ])
        ) {
          return;
        }

        recordEvent('redteam_policies_added_csv', {
          count: newPolicies.length,
        });

        toast.showToast(`Successfully imported ${newPolicies.length} policies from CSV`, 'success');
      } else {
        toast.showToast('No valid policies found in CSV file', 'warning');
      }
    } catch (error) {
      toast.showToast(`Error parsing CSV: ${error}`, 'error');
      console.error('Error parsing CSV:', error);
    } finally {
      setIsUploadingCsv(false);
    }
  };

  const handleGenerateTestCase = useCallback(
    async (row: PolicyRow) => {
      if (!row.policyText || !row.policyText.trim()) {
        toast.showToast('Please enter a policy before generating a test case', 'warning');
        return;
      }

      setGenerating(row.plugin);

      await generateTestCase(
        { id: 'policy', config: { ...row.plugin.config, policy: row.policyText }, isStatic: true },
        { id: 'basic', config: {}, isStatic: true },
        function onSuccess() {
          setGenerating(null);
        },
        function onError() {
          setGenerating(null);
        },
      );
    },
    [toast, generateTestCase],
  );

  const columns: ColumnDef<PolicyRow>[] = useMemo(
    () => [
      {
        accessorKey: 'name',
        header: 'Name',
        size: 200,
      },
      {
        accessorKey: 'policyText',
        header: 'Policy Text',
        size: 600,
      },
      {
        id: 'actions',
        header: 'Actions',
        size: 160,
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex h-full items-center gap-1 py-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Edit policy ${row.index + 1}`}
                  className="size-8"
                  onClick={() => handleEditPolicy(row.original)}
                >
                  <Pencil className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Edit</TooltipContent>
            </Tooltip>
            <TestCaseGenerateButton
              onClick={() => handleGenerateTestCase(row.original)}
              disabled={
                apiHealthStatus !== 'connected' ||
                (generatingTestCase && generating === row.original.plugin)
              }
              isGenerating={generatingTestCase && generating === row.original.plugin}
              tooltipTitle={
                apiHealthStatus === 'connected'
                  ? undefined
                  : 'Promptfoo Cloud connection is required for test generation'
              }
            />
          </div>
        ),
      },
    ],
    [
      generatingTestCase,
      generating,
      // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
      handleEditPolicy,
      handleGenerateTestCase,
      apiHealthStatus,
    ],
  );

  // Custom toolbar actions
  const toolbarActions = (
    <>
      <Button size="sm" onClick={handleAddPolicy}>
        <Plus className="mr-2 size-4" />
        Add Policy
      </Button>
      <Button variant="outline" size="sm" asChild disabled={isUploadingCsv}>
        <label className="cursor-pointer">
          <Upload className="mr-2 size-4" />
          {isUploadingCsv ? 'Uploading...' : 'Upload CSV'}
          <input
            type="file"
            hidden
            accept=".csv"
            onChange={handleCsvUpload}
            onClick={(e) => {
              (e.target as HTMLInputElement).value = '';
            }}
            disabled={isUploadingCsv}
          />
        </label>
      </Button>
      {selectedCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive"
          onClick={() => setConfirmDeleteOpen(true)}
        >
          <Trash2 className="mr-2 size-4" />
          Delete ({selectedCount})
        </Button>
      )}
    </>
  );

  return (
    <div className="flex flex-col gap-4">
      <div
        className={cn(
          'grid min-h-[400px] gap-4 lg:h-[600px]',
          showSuggestionsSidebar && 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px]',
        )}
      >
        {/* Main table area */}
        <div className="min-w-0 min-h-[400px] lg:h-full">
          <DataTable
            data={rows}
            columns={columns}
            enableRowSelection
            rowSelection={rowSelection}
            onRowSelectionChange={(next) =>
              setSelected(new Set(rows.filter((_, index) => next[index]).map((row) => row.plugin)))
            }
            toolbarActions={toolbarActions}
            showToolbar
            emptyMessage="No custom policies configured. Add your first policy using the 'Add Policy' button above."
          />
        </div>

        {/* Suggested Policies Sidebar */}
        {showSuggestionsSidebar && (
          <PolicySuggestionsSidebar
            isGeneratingPolicies={isGeneratingPolicies}
            suggestedPolicies={suggestedPolicies}
            onGeneratePolicies={handleGeneratePolicies}
            onAddSuggestedPolicy={handleAddSuggestedPolicy}
            onRemoveSuggestedPolicy={handleRemoveSuggestedPolicy}
          />
        )}
      </div>

      {/* Delete confirmation dialog */}
      <Dialog open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Delete {selectedCount} polic{selectedCount === 1 ? 'y' : 'ies'}?
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete the selected polic
              {selectedCount === 1 ? 'y' : 'ies'}? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleConfirmDelete}>
              <Trash2 className="mr-2 size-4" />
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Policy edit/create dialog */}
      <Dialog open={policyDialog.open} onOpenChange={(open) => !open && handleClosePolicyDialog()}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editingPolicy ? 'Edit Policy' : 'Add New Policy'}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="policy-name">Name</Label>
              <Input
                id="policy-name"
                value={policyDialog.name}
                onChange={(e) => setPolicyDialog((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Data Privacy Policy"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="policy-text">Policy Text</Label>
              <Textarea
                id="policy-text"
                value={policyDialog.policyText}
                onChange={(e) =>
                  setPolicyDialog((prev) => ({
                    ...prev,
                    policyText: e.target.value,
                    duplicate: false,
                  }))
                }
                rows={8}
                placeholder="Enter the policy text that describes what should be checked..."
              />
              {policyDialog.duplicate && (
                <HelperText error>
                  This policy text already exists. Policy texts must be unique.
                </HelperText>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={handleClosePolicyDialog}>
              Cancel
            </Button>
            <Button onClick={handleSavePolicy} disabled={!draft}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
