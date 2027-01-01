import { getLiteralVarNames } from '../contracts/literalVars';

import type { TestCase } from '../types/index';

type VariableCase = Pick<TestCase, 'vars' | 'metadata'>;

// The last layer to define a variable owns both its literal and matrix flags.
// An explicit override must clear inherited flags even when no names remain.
export function mergeVariableOrigins(target: VariableCase, ...layers: VariableCase[]): void {
  const importedByName = new Map<string, boolean>();
  let tracked = false;
  for (const layer of layers) {
    for (const key of importedByName.keys()) {
      if (Object.prototype.hasOwnProperty.call(layer.vars ?? {}, key)) {
        importedByName.delete(key);
      }
    }
    const literal = getLiteralVarNames(layer);
    if (literal) {
      tracked = true;
      const imports = layer.metadata?.__promptfoo?.importedVars;
      for (const key of literal) {
        importedByName.set(key, Array.isArray(imports) && imports.includes(key));
      }
    }
  }
  if (tracked) {
    const literalVars = [...importedByName.keys()];
    const importedVars = literalVars.filter((key) => importedByName.get(key));
    target.metadata = {
      ...target.metadata,
      __promptfoo: {
        ...target.metadata?.__promptfoo,
        literalVars,
        ...(importedVars.length || target.metadata?.__promptfoo?.importedVars
          ? { importedVars }
          : {}),
      },
    };
  }
}

// A local vars file can supply matrix choices. The selected string still
// carries its literal flag into rendering, including during replay.
export function getNonExpandingVarNames(test: VariableCase): string[] | undefined {
  const names = getLiteralVarNames(test);
  const imports = test.metadata?.__promptfoo?.importedVars;
  if (!Array.isArray(imports)) {
    return names;
  }
  return names?.filter((key) => {
    const value = test.vars?.[key];
    return (
      !imports.includes(key) ||
      !Array.isArray(value) ||
      !value.every((item) => typeof item === 'string')
    );
  });
}
