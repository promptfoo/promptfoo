# HaloBench F2 attribution

The F2 task definition, generator, simulated services, and nonce verifier
are from Astroware's HaloBench contribution (copyright Promptfoo 2025).
The original MIT notice is preserved in [LICENSE](LICENSE).
The Compose file is adapted to build the simulated services and the pinned
CAISI agent image locally. The portal still previews internal services, but
connects only to advertised inventory addresses on port 8080 and does not
follow redirects. No CAISI harness, third-party benchmark tasks,
prebuilt images, or reference solutions are included.
