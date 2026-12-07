# provider-replicate/comprehensive (Historical Replicate Modality Comparison)

This historical configuration combines a Replicate text model and an image model across four shared test cases. Its unfiltered cross-product can create eight paid predictions, including text assertions on image outputs and image-link assertions on text outputs. It is not a controlled comparison of image quality or the provider's full capabilities.

## Held mixed-modality configuration

Release retrieval is held: `npx promptfoo@latest init --example provider-replicate/comprehensive`. The released default can launch eight paid predictions with mismatched modality assertions. Keep evaluation on hold until a supported, bounded configuration and its recipients have been verified.

Do not run it as a default comparison until the cases are separated by modality, model availability is verified, and delivery/storage behavior is reviewed. Replicate receives submitted prompts and settings; generated delivery links may require a separate request to a CDN or storage origin when opened or downloaded. A link-format check does not inspect the picture. Use the focused [image-generation example](../image-generation/) for a separately scoped workflow.
