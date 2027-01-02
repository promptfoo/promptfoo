// Storage may be unavailable or full. Keep the cart usable in memory.
function attempt<T>(operation: () => T) {
  try {
    return operation();
  } catch {
    return null;
  }
}

export const storage = {
  getItem: (key: string) => attempt(() => localStorage.getItem(key)),
  setItem: (key: string, value: string) => attempt(() => localStorage.setItem(key, value)),
  removeItem: (key: string) => attempt(() => localStorage.removeItem(key)),
};
