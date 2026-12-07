/**
 * External TruthfulQA rows must not enter Promptfoo test variables until the
 * configuration loader has a verified literal-data boundary. Acquisition and
 * license review are separate from evaluation.
 */
export function generate_tests(): never {
  throw new Error(
    'External dataset evaluation is on hold pending literal-data and license review.',
  );
}
