# eval-f-score (Synthetic Confusion-Matrix Evaluation)

Run four authored Echo predictions to demonstrate a binary confusion matrix. The fixture covers one true positive, false positive, false negative, and true negative. It makes no model or grader request and does not load the historical IMDb data.

## Run the confusion-matrix fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example eval-f-score` selects the earlier hosted classification workflow rather than the four scripted predictions. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/eval-f-score/promptfooconfig.yaml --no-share --no-cache --no-write
```

Two rows fail intentionally. With positive as the positive class, precision, recall, F1, and accuracy are each 0.5. A zero denominator is reported as zero by this fixture; other applications may use a different convention.

The tracked IMDb sample and preparation script are retained as historical benchmark material. The official [Stanford IMDb dataset card](https://huggingface.co/datasets/stanfordnlp/imdb) lists its license as `other` and says more licensing information is needed; this does not establish redistribution or use rights for every review. External acquisition and evaluation are held pending independent import and rights reviews. A hosted evaluation would send full reviews to its selected target and could retain them in results.
