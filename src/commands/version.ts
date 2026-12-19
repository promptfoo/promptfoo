import { VERSION } from '../version';

export { VERSION };

export function printStandaloneVersion(args: readonly string[]): boolean {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    process.stdout.write(`${VERSION}\n`);
    return true;
  }
  return false;
}
