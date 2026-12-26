export default function (output: string, context: { vars: { keyword: string } }) {
  const words = output.toLowerCase().split(/\W+/);
  return words.includes(context.vars.keyword.toLowerCase());
}
