// Identifies this installation of the app, so the delete disclaimer is asked again after a
// reinstall. Copying a new cdiskutil.app over the old one (Finder drag, ditto) writes a new
// executable file, which gets a new inode even when the copy keeps its dates; the version is
// included so an in-place update counts too.
import { statSync } from 'node:fs';

export function computeInstallId(
  executablePath: string,
  version: string,
  stat: (p: string) => { dev: number; ino: number } = statSync,
): string | undefined {
  try {
    const st = stat(executablePath);
    return `${version}:${String(st.dev)}:${String(st.ino)}`;
  } catch {
    // Without an id the disclaimer is simply not tied to an install.
    return undefined;
  }
}
