// There is no server, so this is a pure SPA: adapter-static emits an index.html
// shell and the client router handles every route. Room codes are generated in
// the browser, so /room/[id] cannot be enumerated at build time.
export const ssr = false;
export const prerender = false;
