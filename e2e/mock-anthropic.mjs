// Only preloaded by the Playwright fixture. Never send a test prompt off-machine.
const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.anthropic.com") return original(input, init);
  const mock = new URL(process.env.UIM_E2E_ANTHROPIC);
  if (!["127.0.0.1", "localhost"].includes(mock.hostname)) throw new Error("Invalid mock host");
  url.protocol = mock.protocol;
  url.host = mock.host;
  return original(url, init);
};
