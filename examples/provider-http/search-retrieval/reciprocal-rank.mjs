// 1 for the first result, 1/2 for the second, 0 when the site is missing.
export default function reciprocalRank(output, { vars }) {
  const match = output.find((result) => result.site === vars.expectedSite);
  return match ? 1 / match.rank : 0;
}
