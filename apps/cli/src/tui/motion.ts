/** Static indicators for screen readers, recordings and low-motion terminals. */
export function reducedMotion(): boolean {
  return process.env.ORCHENTRA_REDUCED_MOTION === '1' || process.env.TERM === 'dumb'
}
