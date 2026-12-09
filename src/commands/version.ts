import { VERSION } from '../version';

export { VERSION };

export function getStandaloneVersion(args: readonly string[]): string | undefined {
  return args.length === 1 && (args[0] === '--version' || args[0] === '-V') ? VERSION : undefined;
}
