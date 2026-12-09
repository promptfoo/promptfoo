import { fileURLToPath } from 'node:url';

export async function launchCli(mainUrl: URL): Promise<void> {
  // A standalone version probe should never initialize logging, check for updates,
  // or migrate the user's database. Leave all other invocations to Commander.
  if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-V')) {
    const { VERSION } = await import('./commands/version.js');
    console.log(VERSION);
    return;
  }

  // Point argv[1] at main so its isMainModule() check detects CLI execution.
  process.argv[1] = fileURLToPath(mainUrl);
  await import('./main.js');
}
