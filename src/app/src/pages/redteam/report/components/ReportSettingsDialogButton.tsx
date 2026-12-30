import { useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Checkbox } from '@app/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Label } from '@app/components/ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { Settings } from 'lucide-react';
import { useReportStore } from './store';

interface ReportSettingsDialogProps {
  open: boolean;
  onClose: () => void;
  settings: ReturnType<typeof useReportStore.getState>;
  embedded?: boolean;
}

export function ReportSettingsDialog({
  open,
  onClose,
  settings,
  embedded,
}: ReportSettingsDialogProps) {
  const sliderId = embedded ? 'plugin-pass-rate-embedded' : 'plugin-pass-rate';
  const threshold = settings.pluginPassRateThreshold;
  const sliderValue = Math.min(1, Math.max(0, threshold || 0));
  const displayThreshold = Number.isNaN(threshold)
    ? embedded
      ? 'NaN'
      : 'NaN%'
    : `${(sliderValue * 100).toFixed(0)}%`;

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Report Settings</DialogTitle>
        </DialogHeader>

        <div className="space-y-6 py-4">
          {!embedded && (
            <div className="flex items-center space-x-3">
              <Checkbox
                id="show-untested"
                checked={settings.showUntestedPlugins}
                onCheckedChange={(checked) => settings.setShowUntestedPlugins(checked === true)}
              />
              <Label htmlFor="show-untested" inline className="cursor-pointer">
                Show untested plugins
              </Label>
            </div>
          )}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label htmlFor={sliderId}>Plugin Pass Rate Threshold</Label>
              <span className="text-sm font-medium text-muted-foreground">{displayThreshold}</span>
            </div>
            <p className="text-sm text-muted-foreground">
              Sets the threshold for considering a plugin as passed on the risk cards.
            </p>
            <input
              id={sliderId}
              type="range"
              value={sliderValue}
              onChange={(e) =>
                settings.setPluginPassRateThreshold(Number.parseFloat(e.target.value))
              }
              min={0}
              max={1}
              step={0.05}
              className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-primary"
            />
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>0%</span>
              <span>50%</span>
              <span>100%</span>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function ReportSettingsDialogButton() {
  const settings = useReportStore();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setOpen(true)}
            aria-label="settings"
            className="text-muted-foreground hover:text-foreground"
          >
            <Settings className="size-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Report Settings</TooltipContent>
      </Tooltip>

      <ReportSettingsDialog settings={settings} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
