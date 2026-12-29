export function onShutdown(fn: () => Promise<void>) {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await fn().catch((e) => {
      console.error('Error during shutdown', (e as Error).message);
      process.exitCode = 1;
    });
    process.exit();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
