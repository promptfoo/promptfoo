# provider-imagineart (ImagineArt Image and Video Generation Example)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-imagineart
cd provider-imagineart
```

It evaluates one ImagineArt image model and one video model against the same prompts, so you can compare what each returns side by side.

## Setup

1. **Get your API key** from the [ImagineArt API dashboard](https://www.imagine.art/api)
2. **Set the environment variable**:

   ```bash
   export IMAGINE_API_KEY=your-api-key-here
   ```

3. **Run the evaluation**:

   ```bash
   promptfoo eval
   ```

Generation runs as an async job on ImagineArt's side, so each test takes a little while to come back.

## Documentation

- [promptfoo ImagineArt provider](https://promptfoo.dev/docs/providers/imagineart)
- [ImagineArt API docs](https://docs.imagine.art)
