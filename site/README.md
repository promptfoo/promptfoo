# Website

This website is built using [Docusaurus 3](https://docusaurus.io/).

### Installation

```sh
npm install
```

### Local Development

```sh
npm start
```

This command starts a local development server and opens up a browser window. Most changes are reflected live without having to restart the server.

Before starting or building, the site refreshes statistics from GitHub and npm APIs. If the refresh fails, it uses stored fallback figures. A GitHub token in the environment may be sent to GitHub for that request.

### Build

```sh
npm run build
```

This command generates static content into the `build` directory and can be served using any static content hosting service.

## LLMs.txt Plugin

This website includes a custom Docusaurus plugin that generates two files during the build process:

1. `llms-full.txt` - Concatenated Markdown and MDX source from the docs directory, separated by dividers. It reads source files directly and may include nonpublished or protected files, so review the output before publishing it.
2. `llms.txt` - An index of `/docs/` routes with titles inferred from their paths. It does not include page descriptions.

These files are generated to support LLM-based tools that need to analyze or search through the documentation.

### Usage

No additional configuration is needed. The plugin runs automatically during the build process, and the files are created in the root of the build output directory.
