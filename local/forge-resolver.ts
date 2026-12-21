/** Local stand-in for @forge/resolver. */
type Handler = (request: { payload: unknown; context: unknown }) => unknown;

export default class Resolver {
  private readonly handlers = new Map<string, Handler>();
  define(key: string, handler: Handler) {
    this.handlers.set(key, handler);
  }
  getDefinitions() {
    return async (request: { key: string; payload: unknown; context: unknown }) => {
      const handler = this.handlers.get(request.key);
      if (!handler) throw new Error(`Unknown resolver ${request.key}`);
      return handler(request);
    };
  }
}
