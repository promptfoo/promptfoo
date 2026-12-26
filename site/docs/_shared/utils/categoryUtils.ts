export const getCategoryAnchor = (category: string): string =>
  '#' + category.toLowerCase().replace(/ and /g, '-').replace(/ /g, '-');
