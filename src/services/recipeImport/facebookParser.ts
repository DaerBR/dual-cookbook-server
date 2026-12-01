import { load } from 'cheerio';
import { fetchHtml } from './fetchExternal';
import type { ExternalRecipeDraft } from './types';
import { cleanText } from './cleanText';
import { HttpError } from '../../utils/httpError';

/** `m.` is the mobile site, `web.` an alternative desktop host; all of them share video ids. */
const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com']);

/** Video ids are numeric. */
const VIDEO_ID_REGEX = /^\d+$/;

/** `/reel/<id>`, `/<page>/videos/<id>` and `/<page>/videos/<slug>/<id>`. */
const ID_IN_PATH_REGEX = /^\/(?:reel|[\w.-]+\/videos(?:\/[^/]+)?)\/(\d+)(?:[/?#]|$)/;

const MAX_TITLE_LENGTH = 100;

/**
 * Counters before the caption in `og:title`: `928K views · 157K reactions | `. The counter words are listed
 * explicitly so a caption that itself starts like "2 ingredients | ..." is kept intact.
 */
const COUNTERS_PREFIX = /^(?:[\d.,]+[KMB]?\s+(?:views?|plays?|reactions?|likes?|comments?|shares?)\s*[·|]\s*)+/i;

/**
 * The page name after the caption in `og:title`: ` | Create Cook Share` (the last segment of the last line).
 * The whitespace before `|` is only checked by the lookbehind (a leading `\s+` makes the regex retry from every
 * space, quadratic on long whitespace runs); `extractCaption` trims what is left behind.
 */
const PAGE_NAME_SUFFIX = /(?<=\s)\|\s+(?:[^\s|][^|\n]*)?$/;

/**
 * Extracts the numeric video id from the common Facebook video URL forms:
 * `facebook.com/reel/<id>`, `facebook.com/<page>/videos/[<slug>/]<id>` and `facebook.com/watch?v=<id>`.
 * Share links (`/share/r/...`, `fb.watch/...`) carry no id and are not supported.
 */
export const getFacebookVideoId = (url: URL) => {
  if (!url || !FACEBOOK_HOSTS.has(url.hostname)) {
    return null;
  }

  const videoId = /^\/watch\/?$/.test(url.pathname)
    ? url.searchParams.get('v')
    : url.pathname.match(ID_IN_PATH_REGEX)?.[1];

  if (!videoId || !VIDEO_ID_REGEX.test(videoId)) {
    return null;
  }

  return videoId;
};

/**
 * `og:description` is cut at ~200 characters, but `og:title` carries the full caption wrapped as
 * `<counters> | CAPTION | <page name>`. Returns `null` when nothing is left after unwrapping.
 */
const extractCaption = (ogTitle: string): string | null => {
  const caption = ogTitle.replace(COUNTERS_PREFIX, '').replace(PAGE_NAME_SUFFIX, '').trim();

  return caption || null;
};

const extractTitle = (caption: string): string | undefined => {
  const firstLine = caption
    .split('\n')
    // Clean before picking, so an emoji- or hashtag-only first line doesn't become the title
    .map(cleanText)
    .find((line) => line.length > 0);

  return firstLine?.slice(0, MAX_TITLE_LENGTH).trim();
};

export const parseFacebookVideo = async (url: URL): Promise<ExternalRecipeDraft> => {
  const videoId = getFacebookVideoId(url);

  if (!videoId) {
    throw new HttpError(400, 'Not a supported Facebook video URL');
  }

  /**
   * Every URL form is normalized to the desktop watch page, which Facebook redirects to the video's own page
   * (`m.facebook.com` sends the crawler to the login page instead).
   */
  const canonicalUrl = new URL('https://www.facebook.com/watch/');
  canonicalUrl.searchParams.set('v', videoId);

  const html = await fetchHtml(canonicalUrl);
  const $ = load(html);

  /**
   * Facebook answers 200 even for missing/private videos, falling back to the generic "Discover Popular Videos"
   * page (`og:url` = `/watch/`). A real video's `og:url` always contains its id.
   */
  const ogTitle = $('meta[property="og:title"]').attr('content');
  const ogUrl = $('meta[property="og:url"]').attr('content');

  if (!ogTitle || !ogUrl?.includes(videoId)) {
    throw new HttpError(422, 'Facebook video is unavailable. Check that it opens without logging in (not private)');
  }

  const caption = extractCaption(ogTitle);

  if (!caption) {
    throw new HttpError(422, 'This Facebook video has no caption');
  }

  return {
    recipeTitle: extractTitle(caption),
    steps: [caption],
    imageUrl: $('meta[property="og:image"]').attr('content') || undefined,
    sourceUrl: canonicalUrl.href,
  };
};
