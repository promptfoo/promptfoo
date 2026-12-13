import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import type { Vars } from '@promptfoo/types';

interface VarsFormProps {
  varsList: string[];
  values?: Vars;
  onChange: (vars: Vars) => void;
}

const VarsForm = ({ varsList, values, onChange }: VarsFormProps) => {
  const vars: Vars = {};
  for (const name of varsList) {
    vars[name] = values?.[name] || '';
  }

  return (
    <div className="space-y-4">
      <h3 className="text-lg font-semibold">Variables</h3>
      {varsList.length > 0 ? (
        <div className="space-y-3">
          {Object.keys(vars).map((varName) => (
            <div
              key={varName}
              className="grid gap-2 sm:grid-cols-[minmax(8rem,12.5rem)_1fr] sm:items-center sm:gap-4"
            >
              <Label htmlFor={`var-${varName}`} className="font-medium">
                {varName}
              </Label>
              <Input
                id={`var-${varName}`}
                placeholder={`Enter value for ${varName}`}
                value={vars[varName] as string}
                onChange={(e) => onChange({ ...vars, [varName]: e.target.value })}
              />
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Add variables to your prompt using the {'{{varname}}'} syntax.
        </p>
      )}
    </div>
  );
};

export default VarsForm;
