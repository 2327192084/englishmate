import { describe, expect, it } from 'vitest';
import {
  chunkTranscriptText,
  countTranscriptWords,
  cuesToSrt,
  decodeHtmlEntities,
  extractTranscript,
  findTranscriptLinks,
  looksLikeSubtitleText,
  plainTextToTranscript,
  transcriptToCues,
} from './transcript';

const PARA = [
  'This is TED Radio Hour. I am your host, and today we are talking about how people learn languages by watching television.',
  'Mr. Smith says the trick is to listen first and read later. That is why we keep coming back to the same short scene.',
  'FELIX CONTRERAS, HOST:',
  'So what changed when you started shadowing the actors?',
  'BERGER:',
  'I stopped translating in my head. I just tried to copy the rhythm, the stress, and the melody of the sentence.',
].join(' ');

function nprLikePage(body: string): string {
  return `<!doctype html><html><head><title>Why we rewatch &mdash; TED Radio Hour : NPR</title>
  <style>.x{color:red}</style><script>window.__x = 1;</script></head>
  <body><header><nav><a href="/">NPR</a><a href="/transcripts/">Transcripts</a></nav></header>
  <main><article>
    <h1>Why we rewatch</h1>
    <p>Episode description: a short blurb about the show.</p>
    <div class="transcript storytext" aria-label="Transcript">
      ${body}
    </div>
  </article></main>
  <footer><p>Sponsor Message</p></footer></body></html>`;
}

describe('decodeHtmlEntities', () => {
  it('decodes named and numeric entities', () => {
    expect(decodeHtmlEntities('a &amp; b &mdash; c &#39;d&#39; &#x2014; e&nbsp;f')).toBe(
      "a & b — c 'd' — e f",
    );
    expect(decodeHtmlEntities('&unknown;')).toBe('&unknown;');
  });
});

describe('extractTranscript', () => {
  it('extracts paragraphs from a transcript container and drops scripts/styles/boilerplate', () => {
    const html = nprLikePage(
      `<p>${PARA.split(' FELIX')[0]}</p>
       <div class="sponsor">Sponsor Message</div>
       <p>FELIX CONTRERAS, HOST: So what changed when you started shadowing the actors?</p>
       <p>BERGER: I stopped translating in my head. I just tried to copy the rhythm &amp; the melody.</p>
       <script>alert('x')</script>`,
    );
    const doc = extractTranscript(html, { url: 'https://www.npr.org/2026/12/11/6070765/why-we-rewatch' });
    expect(doc).not.toBeNull();
    expect(doc!.source).toBe('page-transcript');
    expect(doc!.title).toBe('Why we rewatch — TED Radio Hour : NPR');
    expect(doc!.paragraphs.length).toBeGreaterThanOrEqual(2);
    expect(doc!.text).toContain('I stopped translating in my head');
    expect(doc!.text).toContain('rhythm & the melody');
    expect(doc!.text).not.toContain('alert');
    expect(doc!.text).not.toContain('color:red');
    expect(doc!.text).not.toContain('Sponsor Message');
    expect(doc!.text).not.toContain('Episode description');
  });

  it('prefers the innermost transcript candidate over a wrapping container', () => {
    const html = `<html><body><div class="transcript-wrap">
      <div class="toolbar">Share Tweet Email</div>
      <div class="transcript storytext">
        <p>FELIX CONTRERAS, HOST: This is the real transcript body with plenty of words to win the selection.</p>
        <p>Today we talk about learning English with podcasts and subtitles, and why repetition matters.</p>
      </div>
    </div></body></html>`;
    const doc = extractTranscript(html);
    expect(doc?.source).toBe('page-transcript');
    expect(doc!.text).not.toContain('Share Tweet Email');
    expect(doc!.text).toContain('real transcript body');
  });

  it('falls back to JSON-LD transcript when no container exists', () => {
    const ld = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'PodcastEpisode',
      name: 'Demo episode',
      transcript:
        'HOST: Welcome back to the show. Today we are going to talk about how to practise listening every single day without getting bored.',
    });
    const html = `<html><head><title>Demo</title><script type="application/ld+json">${ld}</script></head>
      <body><main><p>Short blurb only here.</p></main></body></html>`;
    const doc = extractTranscript(html);
    expect(doc?.source).toBe('jsonld');
    expect(doc!.text).toContain('Welcome back to the show');
  });

  it('ignores a short article on an episode page (no transcript) but accepts long article on a transcript page', () => {
    const shortHtml = `<html><body><article><h1>Episode</h1><p>In this episode we talk to a guest about language learning. Listen now.</p></article></body></html>`;
    expect(extractTranscript(shortHtml, { url: 'https://example.com/episode/1' })).toBeNull();

    const words = new Array(40).fill('sentence about listening practice and shadowing actors on screen.').join(' ');
    const longHtml = `<html><body><article><p>${words}</p></article></body></html>`;
    expect(extractTranscript(longHtml, { url: 'https://example.com/episode/1' })).toBeNull();
    const onTranscriptPage = extractTranscript(longHtml, { url: 'https://example.com/transcripts/1' });
    expect(onTranscriptPage?.source).toBe('article');
  });

  it('returns null for a page with no transcript at all', () => {
    const html = `<html><body><main><p>No transcript has been published for this episode yet.</p></main></body></html>`;
    expect(extractTranscript(html, { url: 'https://www.npr.org/transcripts/6081532' })).toBeNull();
  });
});

describe('findTranscriptLinks', () => {
  it('finds transcript anchors and orders them by confidence', () => {
    const html = `<html><body>
      <a href="/programs/ted-radio-hour">TED Radio Hour</a>
      <a class="audio-tool audio-tool-transcript" href="/transcripts/nx-s1-6081532">Transcript</a>
      <a href="https://example.com/episode/1?ref=share">Share</a>
      <a href="https://other.example/transcript/abc">Listen on other</a>
      <a href="javascript:void(0)">Tweet</a>
      <a href="/news/123">Read more</a>
    </body></html>`;
    const links = findTranscriptLinks(html, 'https://www.npr.org/2026/12/11/nx-s1-6081532/why-we-rewatch');
    expect(links[0]).toBe('https://www.npr.org/transcripts/nx-s1-6081532');
    expect(links).toContain('https://other.example/transcript/abc');
    expect(links.some((l) => l.includes('/programs/'))).toBe(false);
    expect(links.some((l) => l.startsWith('javascript:'))).toBe(false);
  });

  it('returns an empty list when nothing looks like a transcript', () => {
    expect(findTranscriptLinks('<a href="/about">About</a><a href="/contact">Contact</a>', 'https://x.test/')).toEqual([]);
  });
});

describe('chunkTranscriptText', () => {
  it('splits sentences, keeps abbreviations and initials intact, and attaches speaker labels', () => {
    const chunks = chunkTranscriptText(
      'Mr. Smith met J. K. Rowling in the U.S. last year. They talked for hours about books. FELIX CONTRERAS, HOST: So what happened next? BERGER: We wrote everything down and read it again.',
    );
    const all = chunks.join(' ');
    expect(all).toContain('Mr. Smith met J. K. Rowling in the U.S. last year.');
    expect(all).toContain('FELIX CONTRERAS, HOST: So what happened next?');
    expect(all).toContain('BERGER: We wrote everything down');
    for (const c of chunks) {
      expect(countTranscriptWords(c)).toBeLessThanOrEqual(24);
      expect(c.length).toBeLessThanOrEqual(150);
      expect(c).not.toMatch(/^\s*FELIX CONTRERAS, HOST:\s*$/);
      expect(c).not.toMatch(/^\s*BERGER:\s*$/);
    }
  });

  it('splits very long run-on sentences into several cues', () => {
    const runOn = new Array(30).fill('word').join(', ') + '.';
    const chunks = chunkTranscriptText(runOn);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => countTranscriptWords(c) <= 24)).toBe(true);
  });

  it('returns [] for empty / whitespace input', () => {
    expect(chunkTranscriptText('   \n\n  ')).toEqual([]);
  });
});

describe('transcriptToCues', () => {
  it('lays cues across the known duration without gaps or overlaps', () => {
    const result = transcriptToCues(PARA, 120);
    expect(result.estimated).toBe(true);
    expect(result.durationUsed).toBe(120);
    const { cues } = result;
    expect(cues.length).toBeGreaterThan(3);
    expect(cues[0].start).toBe(0);
    expect(cues[cues.length - 1].end).toBe(120);
    for (let i = 0; i < cues.length; i++) {
      expect(cues[i].end).toBeGreaterThan(cues[i].start);
      if (i > 0) {
        expect(cues[i].start).toBe(cues[i - 1].end);
        expect(cues[i].start).toBeGreaterThanOrEqual(cues[i - 1].start);
      }
    }
    const joined = cues.map((c) => c.text).join(' ');
    expect(joined).toContain('I stopped translating in my head');
    expect(joined).toContain('FELIX CONTRERAS, HOST: So what changed');
  });

  it('estimates the timeline at ~150 wpm when duration is unknown, still ending at the last cue', () => {
    const result = transcriptToCues('One short sentence here. Another short sentence follows it.', 0);
    expect(result.estimated).toBe(true);
    expect(result.durationUsed).toBeGreaterThan(0);
    expect(result.cues[result.cues.length - 1].end).toBe(result.durationUsed);
    // 10 words at 2.5 words/sec ≈ 4s
    expect(result.durationUsed).toBeGreaterThan(2);
    expect(result.durationUsed).toBeLessThan(8);
  });

  it('handles empty text and tiny durations safely', () => {
    expect(transcriptToCues('', 60).cues).toEqual([]);
    const tiny = transcriptToCues(PARA, 0.5);
    expect(tiny.cues.length).toBeGreaterThan(0);
    for (const c of tiny.cues) expect(c.end).toBeGreaterThan(c.start);
  });

  it('handles Chinese text without spaces', () => {
    const result = transcriptToCues('大家好，欢迎收听今天的节目。今天我们来聊聊如何用影子跟读练习英语。希望对你有帮助！', 20);
    expect(result.cues.length).toBeGreaterThan(0);
    expect(result.cues.map((c) => c.text).join('')).toContain('影子跟读');
    expect(result.cues[result.cues.length - 1].end).toBe(20);
  });
});

describe('looksLikeSubtitleText', () => {
  it('detects SRT, VTT, ASS and rejects HTML / plain prose', () => {
    expect(looksLikeSubtitleText('1\n00:00:01,000 --> 00:00:03,000\nHello\n')).toBe(true);
    expect(looksLikeSubtitleText('WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n')).toBe(true);
    expect(looksLikeSubtitleText('[Script Info]\nTitle: x\n\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi\n')).toBe(true);
    expect(looksLikeSubtitleText('<html><body>hello</body></html>')).toBe(false);
    expect(looksLikeSubtitleText('Just some text with 01:02 mention inside.')).toBe(false);
  });
});

describe('plainTextToTranscript & cuesToSrt', () => {
  it('splits pasted text into paragraphs', () => {
    const doc = plainTextToTranscript('First line.\n\nSecond &amp; third line.\n');
    expect(doc.source).toBe('plain');
    expect(doc.paragraphs).toEqual(['First line.', 'Second & third line.']);
  });

  it('formats SRT with bilingual lines', () => {
    const srt = cuesToSrt([
      { start: 0, end: 2.5, text: 'Hello there.', zh: '你好。' },
      { start: 2.5, end: 3661.25, text: 'Second line.' },
    ]);
    expect(srt).toBe(
      '1\n00:00:00,000 --> 00:00:02,500\nHello there.\n你好。\n\n2\n00:00:02,500 --> 01:01:01,250\nSecond line.\n',
    );
  });
});
