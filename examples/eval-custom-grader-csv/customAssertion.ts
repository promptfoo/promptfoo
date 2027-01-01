export default function (output: string, context: { vars: { keyword: string } }) {
  const words: string[] =
    output
      .normalize()
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
  return words.includes(context.vars.keyword.normalize().toLowerCase());
}
