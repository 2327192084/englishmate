/**
 * RSS 2.0 / Atom 1.0 解析器单元测试（纯函数，Node 环境，不依赖 DOMParser）。
 */
import { describe, expect, it } from 'vitest';
import { parseFeed, parseFeedDuration, stableHash } from './rss';

/** 典型播客 RSS 2.0：itunes 扩展、HTML/CDATA 描述、实体与两种时长写法 */
const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>EnglishMate 每日英语</title>
    <link>https://podcast.example.com/</link>
    <description><![CDATA[<p>每天十分钟 &amp; 练听力的播客</p>]]></description>
    <itunes:image href="https://podcast.example.com/cover.jpg" />
    <item>
      <title>Episode 1: Friends &amp; Food</title>
      <guid isPermaLink="false">ep-001</guid>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="12345" />
      <pubDate>Mon, 01 Jan 2024 08:00:00 GMT</pubDate>
      <itunes:duration>01:02:03</itunes:duration>
      <description><![CDATA[<p>Hello <b>world</b> &amp; friends!</p>]]></description>
    </item>
    <item>
      <title>Episode 2 &#x2019;s talk</title>
      <guid>ep-002</guid>
      <enclosure url="https://cdn.example.com/ep2.mp3" type="audio/mpeg" />
      <pubDate>Tue, 02 Jan 2024 08:00:00 GMT</pubDate>
      <itunes:duration>3600</itunes:duration>
      <description>Plain text &amp; more</description>
    </item>
  </channel>
</rss>`;

/** Atom 1.0：feed 元信息、entry 的 id/published/summary、alternate 与 enclosure 链接 */
const ATOM_XML = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom 播客</title>
  <subtitle>Atom 副标题</subtitle>
  <link rel="self" href="https://atom.example.com/feed.xml" />
  <link rel="alternate" href="https://atom.example.com/" />
  <entry>
    <id>tag:atom.example.com,2024:1</id>
    <title>Atom 第 1 集</title>
    <published>2024-03-04T05:06:07Z</published>
    <summary>Atom 摘要 &amp; 说明</summary>
    <link rel="alternate" href="https://atom.example.com/episodes/1" />
    <link rel="enclosure" href="https://cdn.example.com/atom1.mp3" type="audio/mpeg" />
  </entry>
  <entry>
    <id>tag:atom.example.com,2024:2</id>
    <title>Atom 第 2 集</title>
    <published>2024-03-05T05:06:07Z</published>
    <link rel="alternate" href="https://atom.example.com/episodes/2" />
  </entry>
  <entry>
    <id>tag:atom.example.com,2024:3</id>
    <title>没有可播放地址的条目</title>
  </entry>
</feed>`;

/** 相对地址 + media:content 兜底 + channel 的 image/url 相对地址 */
const RELATIVE_XML = `<?xml version="1.0"?>
<rss version="2.0"
  xmlns:media="http://search.yahoo.com/mrss/"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>相对地址频道</title>
    <link>/</link>
    <image><url>cover.png</url></image>
    <item>
      <title>只有 media:content 的视频</title>
      <media:content url="../media/a.mp4" type="video/mp4" duration="125" />
    </item>
    <item>
      <title>enclosure 相对路径</title>
      <guid>rel-b</guid>
      <enclosure url="/audio/b.mp3" type="audio/mpeg" />
      <itunes:duration>59:30</itunes:duration>
    </item>
  </channel>
</rss>`;

describe('parseFeed · RSS 2.0', () => {
  it('解析频道元信息与播客条目', () => {
    const feed = parseFeed(RSS_XML);

    expect(feed.title).toBe('EnglishMate 每日英语');
    expect(feed.description).toBe('每天十分钟 & 练听力的播客');
    expect(feed.imageUrl).toBe('https://podcast.example.com/cover.jpg');
    expect(feed.siteUrl).toBe('https://podcast.example.com/');
    expect(feed.episodes).toHaveLength(2);

    // 第 1 条：CDATA 里的 HTML 被去标签、实体被解码；itunes:duration 用 HH:MM:SS
    expect(feed.episodes[0]).toEqual({
      guid: 'ep-001',
      title: 'Episode 1: Friends & Food',
      url: 'https://cdn.example.com/ep1.mp3',
      type: 'audio/mpeg',
      duration: 3723,
      publishedAt: '2024-01-01T08:00:00.000Z',
      description: 'Hello world & friends!',
    });

    // 第 2 条：纯秒数时长、十六进制实体（’）解码、纯文本描述里的 &amp;
    expect(feed.episodes[1]).toEqual({
      guid: 'ep-002',
      title: 'Episode 2 ’s talk',
      url: 'https://cdn.example.com/ep2.mp3',
      type: 'audio/mpeg',
      duration: 3600,
      publishedAt: '2024-01-02T08:00:00.000Z',
      description: 'Plain text & more',
    });
  });
});

describe('parseFeed · Atom 1.0', () => {
  it('解析 feed/entry，优先 enclosure、其次 alternate，无地址条目被跳过', () => {
    const feed = parseFeed(ATOM_XML);

    expect(feed.title).toBe('Atom 播客');
    expect(feed.description).toBe('Atom 副标题');
    expect(feed.siteUrl).toBe('https://atom.example.com/');
    expect(feed.imageUrl).toBeUndefined();
    expect(feed.episodes).toHaveLength(2);

    // 第 1 条：link rel="enclosure" 作为媒体地址；alternate link 保留为单集网页地址
    expect(feed.episodes[0]).toEqual({
      guid: 'tag:atom.example.com,2024:1',
      title: 'Atom 第 1 集',
      url: 'https://cdn.example.com/atom1.mp3',
      link: 'https://atom.example.com/episodes/1',
      type: 'audio/mpeg',
      duration: undefined,
      publishedAt: '2024-03-04T05:06:07.000Z',
      description: 'Atom 摘要 & 说明',
    });

    // 第 2 条：没有 enclosure，退回到 link rel="alternate"
    expect(feed.episodes[1]).toEqual({
      guid: 'tag:atom.example.com,2024:2',
      title: 'Atom 第 2 集',
      url: 'https://atom.example.com/episodes/2',
      link: 'https://atom.example.com/episodes/2',
      type: undefined,
      duration: undefined,
      publishedAt: '2024-03-05T05:06:07.000Z',
      description: undefined,
    });
  });
});

describe('parseFeed · 相对地址与 media:content 兜底', () => {
  it('用 baseUrl 解析相对 URL，无 enclosure 时使用 media:content', () => {
    const feed = parseFeed(RELATIVE_XML, 'https://feeds.example.com/show/rss.xml');

    expect(feed.title).toBe('相对地址频道');
    expect(feed.siteUrl).toBe('https://feeds.example.com/');
    expect(feed.imageUrl).toBe('https://feeds.example.com/show/cover.png');
    expect(feed.episodes).toHaveLength(2);

    // 第 1 条：只有 media:content（无 enclosure），url/type/duration 均取自此标签
    expect(feed.episodes[0]).toEqual({
      guid: 'https://feeds.example.com/media/a.mp4',
      title: '只有 media:content 的视频',
      url: 'https://feeds.example.com/media/a.mp4',
      type: 'video/mp4',
      duration: 125,
      publishedAt: undefined,
      description: undefined,
    });

    // 第 2 条：enclosure 相对路径 + itunes:duration 的 MM:SS 写法
    expect(feed.episodes[1]).toEqual({
      guid: 'rel-b',
      title: 'enclosure 相对路径',
      url: 'https://feeds.example.com/audio/b.mp3',
      type: 'audio/mpeg',
      duration: 3570,
      publishedAt: undefined,
      description: undefined,
    });
  });
});

describe('parseFeed · 异常与空结果', () => {
  it('条目没有可解析 URL 时被跳过，只保留有效条目', () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0">
  <channel>
    <title>含无效条目</title>
    <item><title>没有链接的条目</title><guid>no-url</guid></item>
    <item><title>空链接</title><link></link></item>
    <item><title>非法链接</title><link>not a url</link></item>
    <item>
      <title>有效条目</title>
      <link>https://example.com/valid</link>
    </item>
  </channel>
</rss>`;

    const feed = parseFeed(xml);

    expect(feed.episodes).toHaveLength(1);
    expect(feed.episodes[0]).toEqual({
      guid: 'https://example.com/valid',
      title: '有效条目',
      url: 'https://example.com/valid',
      link: 'https://example.com/valid',
      type: undefined,
      duration: undefined,
      publishedAt: undefined,
      description: undefined,
    });
  });

  it('无有效条目时 episodes 为空数组', () => {
    const noItems = parseFeed('<rss version="2.0"><channel><title>空频道</title></channel></rss>');
    expect(noItems.title).toBe('空频道');
    expect(noItems.episodes).toEqual([]);

    const allSkipped = parseFeed(
      '<rss version="2.0"><channel><title>孤立条目</title><item><title>无地址</title></item></channel></rss>',
    );
    expect(allSkipped.title).toBe('孤立条目');
    expect(allSkipped.episodes).toEqual([]);
  });

  it('非 RSS / Atom 文本抛出明确错误', () => {
    const expected = '这不是有效的 RSS / Atom 订阅源';
    expect(() => parseFeed('<html><body>hello</body></html>')).toThrow(expected);
    expect(() => parseFeed('just some plain text')).toThrow(expected);
    expect(() => parseFeed('')).toThrow(expected);
  });
});

describe('parseFeed · 单集网页地址与 podcast:transcript', () => {
  it('保留 <link> 单集网页地址，并按类型优先级挑出文字稿', () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>文字稿播客</title>
    <link>https://show.example.com/</link>
    <item>
      <title>带文字稿与网页地址</title>
      <guid>t-1</guid>
      <link>https://show.example.com/episodes/t-1</link>
      <enclosure url="https://cdn.example.com/t1.mp3" type="audio/mpeg" />
      <podcast:transcript url="https://cdn.example.com/t1.html" type="text/html" />
      <podcast:transcript url="https://cdn.example.com/t1.srt" type="text/srt" />
      <podcast:transcript url="https://cdn.example.com/t1.vtt" type="text/vtt; charset=utf-8" />
      <podcast:transcript url="https://cdn.example.com/t1.json" type="application/json" />
    </item>
    <item>
      <title>相对地址且没写类型</title>
      <guid>t-2</guid>
      <link>https://show.example.com/episodes/t-2</link>
      <enclosure url="https://cdn.example.com/t2.mp3" type="audio/mpeg" />
      <podcast:transcript url="/transcripts/t2.txt" />
    </item>
    <item>
      <title>没有文字稿声明</title>
      <guid>t-3</guid>
      <link>https://show.example.com/episodes/t-3</link>
      <podcast:transcript url="https://cdn.example.com/t3.json" type="application/json" />
    </item>
  </channel>
</rss>`;

    const feed = parseFeed(xml, 'https://show.example.com/rss.xml');
    expect(feed.episodes).toHaveLength(3);

    // 第 1 条：html/srt/vtt/json 里挑 VTT（json 跳过，VTT 优先于 SRT/HTML）
    expect(feed.episodes[0].link).toBe('https://show.example.com/episodes/t-1');
    expect(feed.episodes[0].transcriptUrl).toBe('https://cdn.example.com/t1.vtt');
    expect(feed.episodes[0].transcriptType).toBe('text/vtt');

    // 第 2 条：相对地址按 base 补全，没写 type 时 transcriptType 为 undefined
    expect(feed.episodes[1].link).toBe('https://show.example.com/episodes/t-2');
    expect(feed.episodes[1].transcriptUrl).toBe('https://show.example.com/transcripts/t2.txt');
    expect(feed.episodes[1].transcriptType).toBeUndefined();

    // 第 3 条：只有认不出的 JSON 文字稿 → 视为没有
    expect(feed.episodes[2].link).toBe('https://show.example.com/episodes/t-3');
    expect(feed.episodes[2].transcriptUrl).toBeUndefined();
    expect(feed.episodes[2].transcriptType).toBeUndefined();
  });
});

describe('parseFeedDuration', () => {
  it('解析纯秒数', () => {
    expect(parseFeedDuration('3600')).toBe(3600);
    expect(parseFeedDuration(' 90 ')).toBe(90);
    expect(parseFeedDuration('125.5')).toBe(125.5);
  });

  it('解析 MM:SS 与 HH:MM:SS', () => {
    expect(parseFeedDuration('59:30')).toBe(3570);
    expect(parseFeedDuration('1:02:03')).toBe(3723);
  });

  it('非法输入返回 undefined', () => {
    expect(parseFeedDuration('')).toBeUndefined();
    expect(parseFeedDuration('   ')).toBeUndefined();
    expect(parseFeedDuration('abc')).toBeUndefined();
    expect(parseFeedDuration('12:ab')).toBeUndefined();
    expect(parseFeedDuration('1:2:3:4')).toBeUndefined();
    expect(parseFeedDuration('-5')).toBeUndefined();
    expect(parseFeedDuration('0')).toBeUndefined();
  });
});

describe('stableHash', () => {
  it('相同输入结果稳定', () => {
    expect(stableHash('englishmate')).toBe(stableHash('englishmate'));
    expect(stableHash('')).toBe(stableHash(''));
    expect(stableHash('abc')).toBe('3772q3');
  });

  it('不同输入结果不同', () => {
    expect(stableHash('abc')).not.toBe(stableHash('abd'));
    expect(stableHash('englishmate')).not.toBe(stableHash('EnglishMate'));
    expect(stableHash('episode-1')).not.toBe(stableHash('episode-2'));
  });

  it('返回非空 base36 字符串', () => {
    expect(stableHash('englishmate')).toMatch(/^[0-9a-z]+$/);
    expect(stableHash('')).toMatch(/^[0-9a-z]+$/);
  });
});
