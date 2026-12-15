/* node:os for a browser: there is no computer to speak of. */

export const homedir = (): string => '/';
export const tmpdir = (): string => '/tmp';
let device = 'browser';
/** What this browser's key is called among its person's devices. */
export const hostname = (): string => device;
export const nameDevice = (name: string): void => void (device = name);
export const platform = (): string => 'browser';
export const uptime = (): number => performance.now() / 1000;
export const userInfo = (): { username: string } => ({ username: 'web' });
export const EOL = '\n';
