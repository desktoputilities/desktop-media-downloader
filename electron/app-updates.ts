// Each platform is added to a release when its own build finishes. An update is
// only offered once the file this platform installs from is there.
export const releaseCoversPlatform = (
  assets: Array<{ name?: string }> | undefined,
  platform: string,
): boolean => {
  const names = (assets || []).map((asset) => asset.name || '')
  if (platform === 'win32') return names.includes('latest.yml')
  if (platform === 'darwin') return names.some((name) => name.endsWith('.dmg'))
  return names.includes('latest-linux.yml')
}
