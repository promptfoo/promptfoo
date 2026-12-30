export const DECISION_MODELS = {
  google: 'gemini-decision-1',
  vertex: 'gemini-decision-2',
} as const;
export const DECISIONS_ROUTE_ERROR = `For Decisions use google:decisions:${DECISION_MODELS.google} or vertex:decisions:${DECISION_MODELS.vertex}.`;
