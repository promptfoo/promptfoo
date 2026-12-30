---
name: search-params
description: URL search param and hash state management. Use when adding or modifying URL search params, working with useSearchParams, setSearchParams, useSearchParamState, or navigate() with query strings or hash fragments, or fixing browser back/forward button issues.
---

# URL Search Param State Management

## When to push or replace a history entry

When you change a search parameter or hash, decide what the browser's Back button should do.

| What Back should do         | Examples                                                   | History behavior                           |
| --------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| Leave the page              | Filters, sorting, pagination, tab switches, search queries | Use `replace` to update the current entry. |
| Return to the previous step | Wizards, multi-step forms                                  | Use `push` to add an entry.                |

If each filter change adds a history entry, users have to undo each change before Back takes them off the page. If the intended behavior is unclear, ask the developer before choosing.

## Updating the URL

### Single search param - use `useSearchParamState` (preferred)

The hook validates the parameter with Zod when reading it and uses `replace: true` when updating it.

```tsx
import { useSearchParamState } from '@app/hooks/useSearchParamState';
import { z } from 'zod';

const TabSchema = z.enum(['overview', 'details', 'settings']);
const [activeTab, setActiveTab] = useSearchParamState('tab', TabSchema, 'overview');
```

### Multiple search params - use `setSearchParams` with `replace: true`

To update several in-page parameters together, pass `{ replace: true }` to `setSearchParams`.

```tsx
const [searchParams, setSearchParams] = useSearchParams();

// Updating filters (in-page state -> replace)
setSearchParams(
  (params) => {
    params.set('status', 'active');
    params.set('sort', 'name');
    return params;
  },
  { replace: true },
);
```

### Hash-based navigation - `navigate()` with replace or push

By default, `navigate()` adds a history entry. Use that behavior when Back should return to the previous step.

```tsx
// Wizard step navigation - push so back button works between steps
// See: src/app/src/pages/redteam/setup/page.tsx
const updateHash = (newStep: string) => {
  navigate(`#${newStep}`); // push (default) - intentional
};
```

For an in-page change such as switching tabs, pass `{ replace: true }`.

```tsx
// Tab switch on a detail page - replace to avoid history clutter
navigate(`#${section}`, { replace: true });
```

### URL normalization after save

If saving a new record adds its ID to the current URL, replace the history entry so Back skips the URL without the ID.

```tsx
// After first save, update URL to include new ID without adding history entry
navigate(`/evals/${newConfigId}`, { replace: true });
```

## Common mistakes

### Pushing in-page state changes (breaks back button)

```tsx
// WRONG - every filter change adds a history entry
setSearchParams((params) => {
  params.set('filter', value);
  return params;
});

// WRONG - navigate without replace for state change
navigate(`?tab=${newTab}`);
```

### Using raw `useSearchParams` for a single param without validation

```tsx
// WRONG - no validation, easy to forget { replace: true }
const [searchParams, setSearchParams] = useSearchParams();
const tab = searchParams.get('tab');
const setTab = (v: string) => {
  setSearchParams((p) => {
    p.set('tab', v);
    return p;
  });
};

// RIGHT - use the hook instead
const [tab, setTab] = useSearchParamState('tab', TabSchema, 'overview');
```

### Using empty strings instead of null

```tsx
// WRONG - useSearchParamState will throw an invariant error
setTab('');

// RIGHT - use null to clear a param
setTab(null);
```

## Key Files

- `src/app/src/hooks/useSearchParamState.ts` defines the hook.
- `src/app/src/pages/eval/components/ResultsView.tsx` uses `{ replace: true }` for in-page changes.
- `src/app/src/pages/redteam/setup/page.tsx` adds a history entry for each wizard step.
