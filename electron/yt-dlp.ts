import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'

export const MIN_YOUTUBE_JS_NODE_MAJOR = 22
export const PROGRESS_PREFIX = 'desktop-media-progress'
export const DEFAULT_CONCURRENT_FRAGMENTS = 4

export interface YtDlpRuntimeContext {
  executablePath: string
  nodeVersion: string
  isElectron: boolean
}

export interface ParsedProgress {
  progress: number
  speed?: string
  eta?: string
}

export interface DownloadFailureClassification {
  transient: boolean
  geoBlocked: boolean
  authRelated: boolean
  // HTTP 403: expired links or a refused client.
  forbidden?: boolean
  // HTTP 429: retry later, not at once.
  rateLimited?: boolean
  message: string
}

const getNodeMajor = (version: string): number => {
  const parsed = Number.parseInt(version.split('.')[0] || '', 10)
  return Number.isFinite(parsed) ? parsed : 0
}

export const getDefaultRuntimeContext = (): YtDlpRuntimeContext => ({
  executablePath: process.execPath,
  nodeVersion: process.versions.node,
  isElectron: Boolean(process.versions.electron),
})

export const getYtDlpRuntimeConfig = (context: YtDlpRuntimeContext = getDefaultRuntimeContext()) => {
  const nodeMajor = getNodeMajor(context.nodeVersion)
  if (nodeMajor < MIN_YOUTUBE_JS_NODE_MAJOR) {
    return { args: [] as string[], env: {} as NodeJS.ProcessEnv, nodeMajor }
  }

  return {
    args: ['--js-runtimes', `node:${context.executablePath}`],
    env: context.isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    nodeMajor,
  }
}

export const buildYtDlpArgs = (
  args: string[],
  context: YtDlpRuntimeContext = getDefaultRuntimeContext(),
): string[] => {
  const runtime = getYtDlpRuntimeConfig(context)
  return [
    '--ignore-config',
    '--no-colors',
    // Piped output otherwise uses the system code page and garbles names.
    '--encoding', 'utf-8',
    ...runtime.args,
    ...args,
  ]
}

export const spawnYtDlp = (
  executable: string,
  args: string[],
  options: SpawnOptionsWithoutStdio = {},
): ChildProcessWithoutNullStreams => {
  const runtime = getYtDlpRuntimeConfig()
  return spawn(executable, buildYtDlpArgs(args), {
    ...options,
    windowsHide: true,
    env: {
      ...process.env,
      ...options.env,
      ...runtime.env,
    },
  })
}

export const buildVideoFormatSelector = ({
  quality,
  ffmpegAvailable,
  directMedia = false,
}: {
  quality?: string
  ffmpegAvailable: boolean
  directMedia?: boolean
}): string => {
  if (directMedia) return 'b'

  const parsedQuality = Number.parseInt(quality || '', 10)
  const hasQualityLimit = Number.isFinite(parsedQuality) && parsedQuality > 0 && quality !== 'best'

  if (!ffmpegAvailable) {
    return hasQualityLimit
      ? `b[height<=${parsedQuality}]/b`
      : 'b'
  }

  return hasQualityLimit
    ? `bv*[height<=${parsedQuality}]+ba/b[height<=${parsedQuality}]/bv*+ba/b`
    : 'bv*+ba/b'
}

// Prefer plain HTTPS over HLS at the same resolution. It is the same stream on
// YouTube and far faster to fetch. `res,br` alone favoured the fragmented copy.
// Keep `br` so generic extractors with custom labels (HQ/LQ) still pick the best.
export const getVideoFormatSortArgs = (): string[] => ['-S', 'res,proto,br']

// Network resilience defaults for unstable links/VPN transitions. A bare
// --retry-sleep covers HTTP only, so fragments need their own backoff.
export const getNetworkRetryArgs = (): string[] => [
  '--retries', '8',
  '--fragment-retries', '20',
  '--retry-sleep', '3',
  '--retry-sleep', 'fragment:exp=1:20',
  '--socket-timeout', '30',
]

export const getProgressTemplateArgs = (): string[] => [
  '--progress-template',
  `download:${PROGRESS_PREFIX}\t%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.total_bytes_estimate)s\t%(progress.speed)s\t%(progress.eta)s\t%(progress._percent_str)s\t%(info.format_id)s`,
]

const formatSpeed = (bytesPerSecond: number): string | undefined => {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return undefined
  const units = ['B/s', 'KiB/s', 'MiB/s', 'GiB/s']
  let value = bytesPerSecond
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`
}

const formatEta = (seconds: number): string | undefined => {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  const wholeSeconds = Math.round(seconds)
  const hours = Math.floor(wholeSeconds / 3600)
  const minutes = Math.floor((wholeSeconds % 3600) / 60)
  const remainingSeconds = wholeSeconds % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
    : `${minutes}:${String(remainingSeconds).padStart(2, '0')}`
}

const parseProgressNumber = (value: string | undefined): number | undefined => {
  if (!value || value === 'NA' || value === 'None') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export interface ProgressRecord {
  downloadedBytes?: number
  totalBytes?: number
  speedBps?: number
  etaSeconds?: number
  percent?: number
  formatId?: string
}

export const readProgressRecord = (line: string): ProgressRecord | null => {
  const markerIndex = line.indexOf(PROGRESS_PREFIX)
  if (markerIndex < 0) return null

  const fields = line.slice(markerIndex).trim().split('\t')
  if (fields[0] !== PROGRESS_PREFIX) return null

  const downloadedBytes = parseProgressNumber(fields[1])
  const totalBytes = parseProgressNumber(fields[2]) || parseProgressNumber(fields[3])
  const reportedPercent = Number.parseFloat((fields[6] || '').replace('%', '').trim())
  const formatId = fields[7] && fields[7] !== 'NA' ? fields[7] : undefined

  const calculatedPercent = downloadedBytes !== undefined && totalBytes !== undefined && totalBytes > 0
    ? (downloadedBytes / totalBytes) * 100
    : undefined
  const percent = calculatedPercent ?? (Number.isFinite(reportedPercent) ? reportedPercent : undefined)
  if (percent === undefined) return null

  return {
    downloadedBytes,
    totalBytes,
    speedBps: parseProgressNumber(fields[4]),
    etaSeconds: parseProgressNumber(fields[5]),
    percent: Math.max(0, Math.min(100, percent)),
    formatId,
  }
}

export const parseYtDlpProgress = (line: string): ParsedProgress | null => {
  const record = readProgressRecord(line)
  if (!record || record.percent === undefined) return null

  return {
    progress: record.percent,
    speed: formatSpeed(record.speedBps || 0),
    eta: formatEta(record.etaSeconds ?? -1),
  }
}

export interface AggregatedProgress extends ParsedProgress {
  speedBps?: number
}

// yt-dlp reports each stream of a merged download (video, then audio) from 0 to
// 100%. This folds them into one figure for the whole download. With the
// expected total from the format panel it is exact; without it, finished
// streams count in full and progress never moves backwards.
export const createProgressAggregator = (expectedBytes?: number) => {
  let currentFormat: string | undefined
  let currentTotal = 0
  let finishedBytes = 0
  let lastProgress = 0

  return (record: ProgressRecord): AggregatedProgress => {
    if (record.formatId && currentFormat !== undefined && record.formatId !== currentFormat) {
      finishedBytes += currentTotal
      currentTotal = 0
    }
    if (record.formatId) currentFormat = record.formatId
    if (record.totalBytes) currentTotal = record.totalBytes

    const downloaded = finishedBytes + (record.downloadedBytes || 0)
    const hasExpected = Boolean(expectedBytes && expectedBytes > 0)
    let progress: number
    let remainingBytes: number | undefined

    if (hasExpected && record.downloadedBytes !== undefined) {
      progress = (downloaded / (expectedBytes as number)) * 100
      remainingBytes = Math.max(0, (expectedBytes as number) - downloaded)
    } else if (currentTotal > 0 && record.downloadedBytes !== undefined) {
      progress = (downloaded / (finishedBytes + currentTotal)) * 100
      remainingBytes = Math.max(0, currentTotal - (record.downloadedBytes || 0))
    } else {
      progress = record.percent ?? lastProgress
    }

    // Leave 100% for the moment the file is finalized.
    lastProgress = Math.max(lastProgress, Math.min(99.9, Math.max(0, progress)))
    const etaSeconds = remainingBytes !== undefined && record.speedBps && record.speedBps > 0
      ? remainingBytes / record.speedBps
      : record.etaSeconds

    return {
      progress: Math.round(lastProgress * 10) / 10,
      speed: formatSpeed(record.speedBps || 0),
      eta: formatEta(etaSeconds ?? -1),
      speedBps: record.speedBps,
    }
  }
}

export const normalizeHttpUrl = (rawUrl: string): string => {
  if (typeof rawUrl !== 'string') throw new Error('URL must be a string')
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 4096) throw new Error('Enter a valid media URL')

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Enter a valid media URL')
  }

  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('Only HTTP and HTTPS media URLs are supported')
  }

  return parsed.toString()
}

// Only the ERROR lines say why a download failed; warnings mention cookies,
// logins and challenges even when those are not the problem.
const errorLinesOf = (stderrText: string): string => {
  const lines = (stderrText || '').split(/\r?\n/).map((line) => line.trim())
  const errors = lines.filter((line) => /^error:/i.test(line))
  return (errors.length > 0 ? errors : lines).join('\n')
}

export const classifyDownloadFailure = (
  stderrText: string,
  code: number | null,
  { ffmpegAvailable = true }: { ffmpegAvailable?: boolean } = {},
): DownloadFailureClassification => {
  const text = errorLinesOf(stderrText)
  const result = (
    message: string,
    flags: Partial<Omit<DownloadFailureClassification, 'message'>> = {},
  ): DownloadFailureClassification => ({ transient: false, geoBlocked: false, authRelated: false, ...flags, message })

  if (/not a bot/i.test(text)) {
    return result(
      'The site wants to confirm this connection is not a bot. Import cookies from a signed-in browser in Settings → Account, turn off any VPN, or try again later.',
      { authRelated: true },
    )
  }

  if (/http error 429|too many requests|rate.?limit/i.test(text) && !/login required/i.test(text)) {
    return result('The site is limiting requests from this connection. Wait a few minutes, then retry.', { rateLimited: true })
  }

  if (/http error (?:404|410)/i.test(text)) {
    return result('This media was not found. It may have been removed, or the link is wrong.')
  }

  if (/no space left|errno 28|not enough space/i.test(text)) {
    return result('There is not enough free disk space for this download.')
  }

  if (/(no supported javascript runtime|external javascript runtime|ejs challenge|failed to solve|no video formats found)/i.test(text)) {
    return result(/youtube/i.test(text)
      ? 'YouTube did not expose playable formats. Update yt-dlp and ensure its Node 22+ JavaScript runtime is available, then retry.'
      : 'No downloadable media was found at this link.')
  }

  if (/requested format (?:is )?not available/i.test(text)) {
    return result(ffmpegAvailable
      ? 'The selected quality is not available for this video. Choose another quality or Best and retry.'
      : 'This video has separate video and audio streams, which need ffmpeg to be joined. Install ffmpeg (see System), restart the app and retry.')
  }

  if (/(not available in your country|not made this video available in your country|geo.?restrict|geo.?block|unavailable in your country|http error 451)/i.test(text)) {
    return result(
      'Download is geo-restricted for the current network location. Reconnect the same VPN/location used when starting the download, then resume.',
      { geoBlocked: true },
    )
  }

  // Media links expire and some sites refuse plain clients, so a 403 is worth
  // another attempt with freshly read links before asking for an account.
  if (/http error 403|403:? forbidden/i.test(text)) {
    return result('The site refused the download (403). Retry, or import cookies for this site in Settings → Account.', { forbidden: true })
  }

  if (/(sign in|log ?in\b|login|cookies|authentication|http error 401)/i.test(text)) {
    return result(
      'Download requires valid session cookies or account access. Import cookies for this site in Settings → Account and retry.',
      { authRelated: true },
    )
  }

  if (/(timed out|timeout|temporar|connection (?:was )?(?:reset|aborted|refused)|forcibly closed|remote end closed|network is unreachable|name or service not known|getaddrinfo|failed to resolve|incompleteread|more expected|bytes read|proxy error|\btls\b|\bssl\b|http error 5\d\d|unable to download webpage)/i.test(text)) {
    return result(
      'Temporary network problem detected. Automatic retries were used; resume to continue from partial data.',
      { transient: true },
    )
  }

  const errorLine = text.split('\n').reverse().find((line) => /^error:/i.test(line))
  return result(errorLine?.replace(/^error:\s*/i, '').slice(0, 500) || `Download failed with code ${code}`)
}

export interface AttemptState {
  attempt: number
  // Subtitles, metadata and thumbnail embedding are requested.
  extras: boolean
  impersonate: boolean
  // The current target is a media file found on the page, not the page itself.
  usingDirectUrl: boolean
}

export interface RetryPlan {
  delayMs: number
  extras: boolean
  impersonate: boolean
  useOriginalUrl: boolean
  discardPartial: boolean
}

export const MAX_AUTO_RETRIES = 2

// What to change for the next automatic attempt, or null when retrying cannot help.
export const planRetry = (
  stderrText: string,
  failure: DownloadFailureClassification,
  state: AttemptState,
): RetryPlan | null => {
  if (state.attempt >= MAX_AUTO_RETRIES) return null
  const text = errorLinesOf(stderrText)
  const plan: RetryPlan = {
    delayMs: 2000 * (state.attempt + 1),
    extras: state.extras,
    impersonate: state.impersonate,
    useOriginalUrl: false,
    discardPartial: false,
  }

  // An optional extra must not cost the video itself.
  if (state.extras && /subtitle|thumbnail|metadata|embed/i.test(text)) {
    return { ...plan, extras: false }
  }
  // The partial file no longer matches what the server offers.
  if (/http error 416|range not satisfiable|conflicting range/i.test(text)) {
    return { ...plan, discardPartial: true }
  }
  if (failure.forbidden) {
    // First read the page again for fresh links, then use a browser's TLS profile.
    return { ...plan, useOriginalUrl: true, impersonate: state.attempt > 0 }
  }
  if (failure.rateLimited) return { ...plan, delayMs: 20_000 * (state.attempt + 1), useOriginalUrl: true }
  if (failure.transient) return { ...plan, useOriginalUrl: true }
  if (state.usingDirectUrl) return { ...plan, useOriginalUrl: true }
  return null
}

// ==================== FILE NAMES ====================
// Windows paths stop at 260 characters and Linux names at 255 bytes. yt-dlp adds
// suffixes such as ".f137.mp4.part-Frag12.part", so names stay well below both.
export const limitFileName = (value: string, maxChars = 120, maxBytes = 180): string => {
  let result = ''
  let bytes = 0
  for (const char of value) {
    const size = Buffer.byteLength(char)
    if (result.length + char.length > maxChars || bytes + size > maxBytes) break
    result += char
    bytes += size
  }
  // Windows drops trailing dots and spaces, which breaks finding the file again.
  return result.replace(/[. ]+$/, '')
}

export const sanitizeFileComponent = (value: string): string => limitFileName(value
  .replace(/[<>:"/\\|?*]/g, '_')
  .replace(/[\x00-\x1f]/g, '')
  .trim())

// Builds the name part of yt-dlp's -o value. Literal text is escaped, because
// "%" starts a field there ("50%(off)s" would be replaced).
export const buildOutputName = (
  template: string | undefined,
  vars: { title?: string; quality?: string; date?: string },
): string => {
  const title = sanitizeFileComponent(vars.title || '')
  const values: Record<string, string> = {
    '{title}': title ? title.replace(/%/g, '%%') : '%(title).150B',
    '{quality}': vars.quality || 'best',
    '{date}': vars.date || new Date().toISOString().slice(0, 10),
    '{uploader}': '%(uploader).50B',
  }
  const literal = (text: string) => text.replace(/[<>:"/\\|?*]/g, '_').replace(/%/g, '%%')
  const name = limitFileName(template || '{title}', 80, 120)
    .split(/(\{(?:title|quality|date|uploader)\})/)
    .map((part) => values[part] ?? literal(part))
    .join('')
    .trim()
  return name || values['{title}']
}

// Match yt-dlp's temporary suffixes only at the end of the name, so titles such
// as "Movie.Part 2.mp4" are kept.
export const isStagedTempFile = (fileName: string): boolean => (
  /\.part(-frag\d+(\.part)?)?$|\.(ytdl|temp|tmp)$/i.test(fileName)
)

// yt-dlp's --dump-pages prints each fetched page base64-encoded on its own line,
// mixed with plain log lines. Decode the page lines and drop the rest.
export const decodeDumpedPages = (output: string): string => {
  const pages: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length < 16 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) continue
    pages.push(Buffer.from(trimmed, 'base64').toString('utf-8'))
  }
  return pages.join('\n')
}
