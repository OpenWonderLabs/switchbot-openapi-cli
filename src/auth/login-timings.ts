type Phase = 'credentialCheck' | 'challengeRequest' | 'qrRender' | 'oauthPrepare' | 'approvalWait' | 'exchange' | 'credentialVerify' | 'credentialSave';
export type LoginTimings = Partial<Record<`${Phase}Ms` | 'startupMs' | 'workerStartMs' | 'presentationReadyMs' | 'confirmationWaitMs', number>>;

/** Opt-in durations only. Waiting for user approval is measured separately from network and storage work. */
export async function timed<T>(timings: LoginTimings | undefined, phase: Phase, run: () => Promise<T>): Promise<T> {
  if (!timings) return run();
  const start = performance.now();
  try { return await run(); }
  finally { timings[`${phase}Ms`] = Math.round(performance.now() - start); }
}
