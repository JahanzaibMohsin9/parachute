// Browser stub for jito-ts. Pyth's solana-utils imports it only to send Jito
// bundles, which Parachute never does, and the real package pulls in an old
// web3.js that breaks the browser build.
export class Bundle {
  constructor() {
    throw new Error("Jito bundles are not supported in this app");
  }
}
