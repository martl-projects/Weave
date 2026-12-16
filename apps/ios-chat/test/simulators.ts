import { execFileSync } from 'node:child_process';

/** A simulator that runs, or the first iPhone there is, started. */
export function simulator(): string {
  type Device = { udid: string; name: string; state: string; isAvailable: boolean };
  const listed = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' })) as { devices: Record<string, Device[]> };
  const phones = Object.values(listed.devices).flat().filter((d) => d.name.startsWith('iPhone'));
  const running = phones.find((d) => d.state === 'Booted');
  if (running) return running.udid;
  if (!phones[0]) throw new Error('no iPhone simulator on this Mac');
  execFileSync('xcrun', ['simctl', 'boot', phones[0].udid]);
  return phones[0].udid;
}
