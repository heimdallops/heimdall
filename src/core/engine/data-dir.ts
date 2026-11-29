import { homedir } from 'node:os';
import { join } from 'node:path';

/** Directory Heimdall keeps its own data in, under the XDG data home. */
export const heimdallDataDir = (): string => {
  const xdgDataHome = process.env['XDG_DATA_HOME']?.trim();
  const dataHome =
    xdgDataHome === undefined || xdgDataHome === ''
      ? join(homedir(), '.local', 'share')
      : xdgDataHome;

  return join(dataHome, 'heimdall');
};
