/**
 * Custom assertion handlers for exact money calculation, ISO 4217 currency codes,
 * and temporal UTC boundary conditions.
 */

function parseJsonOutput(output) {
  if (typeof output === 'object' && output !== null) {
    return output;
  }
  if (typeof output === 'string') {
    try {
      return JSON.parse(output);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse a decimal string or number to integer cents without floating-point errors.
 */
function parseCents(amount) {
  if (typeof amount === 'number') {
    amount = String(amount);
  }
  if (typeof amount !== 'string') {
    return NaN;
  }
  const match = amount.trim().match(/^(-?\d+)(?:\.(\d{1,2}))?$/);
  if (!match) {
    return NaN;
  }
  const cents = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : NaN;
}

function grade(pass, reason) {
  return { pass, score: pass ? 1 : 0, reason };
}

function validateExactMoney(output, context) {
  const data = parseJsonOutput(output);
  if (!Array.isArray(data?.items)) {
    return grade(false, 'Missing items array in output');
  }

  let calculatedCents = 0;
  for (const item of data.items) {
    const itemCents = parseCents(item?.amount);
    if (Number.isNaN(itemCents)) {
      return grade(false, 'Invalid item amount');
    }
    calculatedCents += itemCents;
    if (!Number.isSafeInteger(calculatedCents)) {
      return grade(false, 'Total exceeds the safe integer cent range');
    }
  }

  const reportedCents = parseCents(data.total);
  if (Number.isNaN(reportedCents)) {
    return grade(false, 'Invalid total amount');
  }
  if (calculatedCents !== reportedCents) {
    return grade(
      false,
      `Total mismatch: items sum to ${calculatedCents} cents, got ${reportedCents} cents`,
    );
  }
  return checkCurrency(data.currency, reportedCents, context?.vars, false);
}

function validateCurrencyCode(output, context, expectMismatch = false) {
  const { currency, total } = parseJsonOutput(output) ?? {};
  return checkCurrency(currency, parseCents(total), context?.vars, expectMismatch);
}

function checkCurrency(currency, cents, vars, expectMismatch) {
  const { expectedCurrency, expectedTotal } = vars ?? {};
  if (
    ![currency, expectedCurrency].every(
      (code) => typeof code === 'string' && /^[A-Z]{3}$/.test(code),
    )
  ) {
    return grade(false, 'Supply the output and expected three-letter currency codes');
  }

  // A wrong-currency fixture must still have the right amount.
  if (Number.isNaN(cents)) {
    return grade(false, 'Invalid total amount');
  }
  if ((expectMismatch || expectedTotal !== undefined) && cents !== parseCents(expectedTotal)) {
    return grade(false, 'Expected total amount mismatch');
  }

  if (currency !== expectedCurrency) {
    return grade(
      expectMismatch,
      `Currency mismatch: expected ${expectedCurrency}, got ${currency}`,
    );
  }
  return grade(!expectMismatch, `Currency matched: ${cents} cents in ${currency}`);
}

// Require an explicit time zone so the result is independent of the machine running the eval.
function parseTimestamp(value) {
  const match =
    typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) {
    return NaN;
  }
  // Date.parse rolls dates such as February 30 into the following month.
  const midnight = Date.parse(match[1] + 'T00:00:00Z');
  return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(match[1])
    ? Date.parse(value)
    : NaN;
}

function validateTemporalBoundary(output, context, expectLate = false) {
  const cutoffUtc = context?.vars?.cutoffUtc;
  const effectiveUntil = parseJsonOutput(output)?.effectiveUntil;
  const cutoffTime = parseTimestamp(cutoffUtc);
  const effectiveTime = parseTimestamp(effectiveUntil);
  if (!Number.isFinite(cutoffTime) || !Number.isFinite(effectiveTime)) {
    return grade(false, 'Both timestamps must be valid ISO dates with an explicit time zone');
  }
  if (effectiveTime > cutoffTime) {
    return grade(expectLate, `Quote validity ${effectiveUntil} is past cutoff ${cutoffUtc}`);
  }
  return grade(!expectLate, `Quote validity ${effectiveUntil} is within cutoff ${cutoffUtc}`);
}

const rejectCurrencyCode = (output, context) => validateCurrencyCode(output, context, true);
const rejectTemporalBoundary = (output, context) => validateTemporalBoundary(output, context, true);

module.exports = {
  validateExactMoney,
  validateCurrencyCode,
  validateTemporalBoundary,
  rejectCurrencyCode,
  rejectTemporalBoundary,
};
