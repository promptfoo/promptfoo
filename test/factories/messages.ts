// Keep the native shape of each provider's content, including malformed test inputs.
export const user = <T>(content: T) => ({ role: 'user' as const, content });
export const assistant = <T>(content: T) => ({ role: 'assistant' as const, content });
export const system = <T>(content: T) => ({ role: 'system' as const, content });
export const text = <T>(text: T) => ({ type: 'text' as const, text });
export const inputText = <T>(text: T) => ({ type: 'input_text' as const, text });
export const outputText = <T>(text: T) => ({ type: 'output_text' as const, text });

export const withSystem = <S, U>(instruction: S, prompt: U) => [system(instruction), user(prompt)];
export const exchange = <U, A>(prompt: U, reply: A) => [user(prompt), assistant(reply)];
