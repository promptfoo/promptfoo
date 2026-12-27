// Track only the current path so references shared by siblings are serialized in full.
export function createCircularReplacer(
  circularValue?: string,
  transform?: (value: unknown) => unknown,
) {
  const ancestors: object[] = [];
  return function (this: object, _key: string, input: unknown) {
    const value = transform ? transform(input) : input;
    if (value !== null && typeof value === 'object') {
      while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(value)) {
        return circularValue;
      }
      ancestors.push(value);
    }
    return value;
  };
}
