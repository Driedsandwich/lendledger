// Stand-in for node:fs and node:path in the browser bundle. Only the file and GitHub backends use them, and the page
// never creates those: it uses the in-memory backend, so nothing here can run. If one is ever called it says so.
const no = (name: string) => (): never => {
  throw new Error(`${name} is not available in the browser; this page only uses the in-memory ledger`);
};
export const appendFileSync = no("appendFileSync");
export const existsSync = no("existsSync");
export const mkdirSync = no("mkdirSync");
export const readFileSync = no("readFileSync");
export const dirname = no("dirname");
