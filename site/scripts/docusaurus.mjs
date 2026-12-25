// Adds the default port here because `${PORT:-3100}` doesn't work in Windows' cmd.exe.
// It goes right after the command, so a `--port` passed by the user still wins.
process.argv.splice(3, 0, '--port', process.env.PORT || '3100');

await import('@docusaurus/core/bin/docusaurus.mjs');
