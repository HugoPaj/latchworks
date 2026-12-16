// A test file split by package, so `npm run test:engine` runs the packages side by side: `onPdk`
// loads the shared file with LATCHWORKS_PDKS narrowed to one package (and any other variables
// given, such as LATCHWORKS_SIGNOFF_PART), and loads nothing when LATCHWORKS_PDKS is set and
// leaves that package out.

export async function onPdk(id: string, load: () => Promise<unknown>, env: Record<string, string> = {}): Promise<void> {
  const chosen = process.env.LATCHWORKS_PDKS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (chosen?.length && !chosen.includes(id)) return;
  Object.assign(process.env, env, { LATCHWORKS_PDKS: id });
  await load();
}
