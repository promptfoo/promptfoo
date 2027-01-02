/** Throw the same value on every call, including non-Error reasons. */
export const throwsValue = (value: unknown) => (): never => {
  throw value;
};

/** Create a fresh error on each invocation of the mock. */
export const throwsError = (message: string) => (): never => {
  throw new Error(message);
};
