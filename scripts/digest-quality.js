export const INSUFFICIENT_CONTENT = 'INSUFFICIENT_VIDEO_CONTENT';

export function hasUsableTranscript(video) {
  return video.hasTranscript === true && video.transcriptSegments?.length >= 3;
}

export function hasUnresolvedTeaser(text) {
  return /(?<![가-힣])이 (주식|종목|섹터)/.test(text) && !text.includes('영상에서 구체명은 공개하지 않음');
}

export function normalizeHeadingTitle(title) {
  return String(title || '').replace(/[\[\]\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function summaryQualityIssue(markdown, { videoId, title, duration }, seenInsights) {
  if (markdown.includes(INSUFFICIENT_CONTENT) ||
      /Gemini 응답이 제한되어|(?:자막|스크립트|영상 본문).{0,28}(?:미제공|부재|제공되지 않|없어|없습니다)|(?:제목|설명란).{0,16}(?:중심으로만|만을 바탕으로)|제목과 설명.{0,12}(?:바탕|기반|위주)/.test(markdown)) {
    return 'Summary reports insufficient video evidence';
  }

  const displayedTitle = markdown.match(/^## \[([^\n]+)\]\(https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)\)$/m);
  if (displayedTitle?.[2] !== videoId || !displayedTitle) return 'Missing valid video heading';
  if (displayedTitle[1] === 'Video Summary' || (!/[가-힣]/.test(`${displayedTitle[1]} ${title || ''}`) &&
      normalizeHeadingTitle(displayedTitle[1]) !== normalizeHeadingTitle(title))) {
    return 'Video heading must use Korean or the original English title';
  }

  const sections = markdown.match(/^\*\*한 줄 인사이트\*\*\s*\n\s*💡\s*(\S[^\n]*)\n\s*\*\*핵심 요약\*\*\s*\n([\s\S]+?)^\*\*주요 타임라인\*\*\s*\n([\s\S]+)$/m);
  if (!sections) return 'Missing insight, main summary, or timeline';
  const [, insight, body, timeline] = sections;
  const points = (body.match(/^\s*\d+\.\s+\*\*[^\n]+\*\*/gm) || []).length;
  if (points < 3) return 'Fewer than three substantive summary points';

  if (hasUnresolvedTeaser(body)) {
    return 'Investment teaser is not resolved in the summary';
  }

  const prose = body.replace(/\]\(https:\/\/[^)]+\)/g, ']');
  const korean = (prose.match(/[가-힣]/g) || []).length;
  const latin = (prose.match(/[A-Za-z]/g) || []).length;
  if (korean < Math.max(30, latin * 0.5)) return 'Main summary is not primarily Korean';

  const bodyLinks = body.matchAll(/\[\d{1,3}:\d{2}(?::\d{2})?\]\(https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)&t=(\d+)\)/g);
  const timelineLinks = timeline.matchAll(/^\s*-\s+\[\d{1,3}:\d{2}(?::\d{2})?\]\(https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)&t=(\d+)\)\s+\S[^\n]*$/gm);
  for (const links of [bodyLinks, timelineLinks]) {
    const seconds = new Set();
    for (const [, id, time] of links) {
      if (id !== videoId || (duration > 0 && Number(time) > duration + 5)) {
        return 'Timestamp references the wrong video or is outside its duration';
      }
      seconds.add(Number(time));
    }
    if (seconds.size < 3) return 'Fewer than three distinct video timestamps in the summary or timeline';
  }

  const normalizedInsight = insight.trim().replace(/\s+/g, ' ');
  if (seenInsights.has(normalizedInsight)) return 'Repeated insight from another video';
  seenInsights.add(normalizedInsight);
  return null;
}
