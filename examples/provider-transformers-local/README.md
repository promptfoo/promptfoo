# provider-transformers-local (Local LLM Evaluation)

Generate three explanations with a local Transformers.js pipeline and compare each with a reference using local embeddings. No hosted model or grader API key is required.

## Prepare the local pipelines

```bash
npx promptfoo@latest init --example provider-transformers-local
cd provider-transformers-local
npm install promptfoo @huggingface/transformers@^4.0.0
npx promptfoo eval --no-share
```

The config uses `onnx-community/Qwen3-0.6B-ONNX` for three generations and `Xenova/all-MiniLM-L6-v2` for six logical embedding operations. Each similarity threshold compares the output and reference vectors; it does not prove factual correctness. The length checks run locally.

Installation and initial model/tokenizer downloads can contact npm and Hugging Face or configured artifact hosts. Runtime selection defaults to `device: auto`; WebGPU and `dtype: q4` depend on the runtime, hardware, and available model files. Model-file caching is separate from Promptfoo's eval-response cache. `--no-share` prevents automatic Cloud result sharing, but local results, caches, telemetry, and other CLI network behavior are separate controls.
