import invariant from '../util/invariant';

export function getTextReference(value: unknown, assertion: string): string {
  invariant(
    typeof value === 'string' || Number.isFinite(value),
    `Each ${assertion} reference must be a string or finite number`,
  );
  return String(value);
}

export function getTextReferences(value: unknown, assertion: string): string[] {
  const items = Array.isArray(value) ? value : [value];
  return Array.from(items, (item) => getTextReference(item, assertion));
}
