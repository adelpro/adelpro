import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GITHUB_USER = 'adelpro';
const ITQAN_USER = 'adelpro';
const LETSC_RSS_URL = 'https://letscode.adelpro.us.kg/rss.xml';

const MAX_RECENT_REPOS = 5;
const MAX_CONTRIBUTIONS = 5;
const MAX_ITQAN_POSTS = 3;
const MAX_BLOG_POSTS = 3;
const MAX_DESC_LENGTH = 110;
const REQUEST_TIMEOUT_MS = 15_000;

const EXCLUDED_REPOS = new Set(['adelpro', 'quranpedia-mcp']);
const EXCLUDED_CONTRIB_REPOS = new Set(['choubari/Awesome-Muslims', 'dzcode-io/dzcode.io']);

const README_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'README.md');

/** Fetch JSON or text with timeout and clear HTTP error reporting. */
async function fetchResource(url, { headers = {}, as = 'json' } = {}) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'adelpro-readme-updater', ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return as === 'text' ? response.text() : response.json();
}

/** Perform an authenticated (when GITHUB_TOKEN is present) GitHub REST API request. */
function fetchGitHub(path) {
  const headers = { Accept: 'application/vnd.github+json' };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return fetchResource(`https://api.github.com${path}`, { headers });
}

/** Collapse whitespace, escape markdown link brackets, and truncate cleanly at a word boundary. */
function cleanText(raw, maxLength = MAX_DESC_LENGTH) {
  const normalized = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  if (normalized.length <= maxLength) {
    return normalized;
  }
  const slice = normalized.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace > Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cutoff.replace(/[\s.,;:—-]+$/, '')}…`;
}

/** Unwrap CDATA and decode common XML/HTML entities. */
function decodeXmlText(raw) {
  const unwrapped = raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .trim();

  return unwrapped
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

/** Extract the first matching XML tag's decoded text from a stripped RSS item block. */
function extractTag(itemXml, tagName) {
  const match = itemXml.match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return match ? decodeXmlText(match[1]) : '';
}

/** Fetch top 5 recently pushed public, non-fork, non-archived repos with descriptions. */
async function fetchRecentRepos() {
  const repos = await fetchGitHub(`/users/${GITHUB_USER}/repos?per_page=100&sort=pushed&type=owner`);
  const selected = repos
    .filter((repo) => !repo.fork && !repo.archived && !EXCLUDED_REPOS.has(repo.name) && Boolean(repo.description?.trim()))
    .sort((a, b) => new Date(b.pushed_at) - new Date(a.pushed_at))
    .slice(0, MAX_RECENT_REPOS);

  if (selected.length === 0) {
    throw new Error('No matching repositories returned for Recently Active');
  }

  return selected
    .map((repo) => {
      const desc = cleanText(repo.description);
      const updated = repo.pushed_at.slice(0, 10);
      return `- [**${repo.name}**](${repo.html_url}) — ${desc} (\`★${repo.stargazers_count}\` · updated ${updated})`;
    })
    .join('\n');
}

/** Fetch top 5 external repositories with merged PRs, grouped by repository. */
async function fetchContributions() {
  const query = encodeURIComponent(`type:pr author:${GITHUB_USER} is:merged -user:${GITHUB_USER}`);
  const data = await fetchGitHub(`/search/issues?q=${query}&sort=updated&order=desc&per_page=100`);
  const items = Array.isArray(data.items) ? data.items : [];

  const byRepo = new Map();
  for (const item of items) {
    const repo = item.repository_url?.replace('https://api.github.com/repos/', '');
    if (!repo || EXCLUDED_CONTRIB_REPOS.has(repo) || !item.closed_at) {
      continue;
    }
    const existing = byRepo.get(repo);
    if (!existing) {
      byRepo.set(repo, { repo, count: 1, latest: item });
      continue;
    }
    existing.count += 1;
    if (new Date(item.closed_at) > new Date(existing.latest.closed_at)) {
      existing.latest = item;
    }
  }

  const grouped = [...byRepo.values()]
    .sort((a, b) => new Date(b.latest.closed_at) - new Date(a.latest.closed_at))
    .slice(0, MAX_CONTRIBUTIONS);

  if (grouped.length === 0) {
    throw new Error('No external merged PRs returned for Recent Accepted Contributions');
  }

  const lines = grouped.map(({ repo, count, latest }) => {
    const cleanTitle = cleanText(latest.title);
    const date = latest.closed_at.slice(0, 10);
    if (count === 1) {
      return `- [**${repo}#${latest.number}**](${latest.html_url}) — ${cleanTitle} (\`${date}\`)`;
    }
    const prsUrl = `https://github.com/${repo}/pulls?q=is%3Apr+author%3A${GITHUB_USER}+is%3Amerged`;
    return `- [**${repo}**](${prsUrl}) — ${count} merged PRs, latest: [#${latest.number}](${latest.html_url}) ${cleanTitle} (\`${date}\`)`;
  });

  const allPrsUrl = `https://github.com/pulls?q=is%3Apr+author%3A${GITHUB_USER}+is%3Amerged+-user%3A${GITHUB_USER}`;
  return `${lines.join('\n')}\n\n[All merged PRs →](${allPrsUrl})`;
}

/** Fetch latest discussions authored on Itqan Community (Flarum API). */
async function fetchItqanPosts() {
  const url = `https://community.itqan.dev/api/discussions?filter[author]=${encodeURIComponent(ITQAN_USER)}&sort=-createdAt&page[limit]=${MAX_ITQAN_POSTS}`;
  const json = await fetchResource(url);
  const discussions = Array.isArray(json.data) ? json.data : [];

  return discussions
    .slice(0, MAX_ITQAN_POSTS)
    .map((entry) => {
      const title = cleanText(entry.attributes?.title, 140);
      const slug = entry.attributes?.slug ?? entry.id;
      const date = String(entry.attributes?.createdAt ?? '').slice(0, 10);
      return { title, url: `https://community.itqan.dev/d/${slug}`, date };
    })
    .filter((post) => post.title && post.url && post.date);
}

/** Fetch latest articles from Let's Code RSS feed. */
async function fetchBlogPosts() {
  const xml = await fetchResource(LETSC_RSS_URL, { as: 'text' });
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];

  return items
    .slice(0, MAX_BLOG_POSTS)
    .map((match) => {
      // Strip full HTML body before tag matching so embedded headings/links don't shadow RSS metadata.
      const stripped = match[1].replace(/<content:encoded>[\s\S]*?<\/content:encoded>/gi, '');
      const title = cleanText(extractTag(stripped, 'title'), 140);
      const url = extractTag(stripped, 'link');
      const pubDate = extractTag(stripped, 'pubDate');
      const parsedDate = pubDate ? new Date(pubDate) : null;
      const date = parsedDate && !Number.isNaN(parsedDate.getTime())
        ? parsedDate.toISOString().slice(0, 10)
        : '';
      return { title, url, date };
    })
    .filter((post) => post.title && post.url && post.date);
}

/** Render separated Itqan Community (Arabic) and Let's Code (English) writing blocks. */
async function fetchWriting() {
  const [itqanResult, blogResult] = await Promise.allSettled([fetchItqanPosts(), fetchBlogPosts()]);
  const blocks = [];

  if (itqanResult.status === 'fulfilled' && itqanResult.value.length > 0) {
    const items = itqanResult.value.map((p) => `- [${p.title}](${p.url}) (\`${p.date}\`)`).join('\n');
    blocks.push(`**Itqan Community**\n\n${items}`);
  } else if (itqanResult.status === 'rejected') {
    console.warn(`[warn] Itqan Community fetch failed: ${itqanResult.reason?.message ?? itqanResult.reason}`);
  }

  if (blogResult.status === 'fulfilled' && blogResult.value.length > 0) {
    const items = blogResult.value.map((p) => `- [${p.title}](${p.url}) (\`${p.date}\`)`).join('\n');
    blocks.push(`**Let's Code**\n\n${items}`);
  } else if (blogResult.status === 'rejected') {
    console.warn(`[warn] Let's Code RSS fetch failed: ${blogResult.reason?.message ?? blogResult.reason}`);
  }

  if (blocks.length === 0) {
    throw new Error('Both writing sources failed or returned no posts');
  }

  return blocks.join('\n\n');
}

/** Replace the content strictly between <!-- AUTO:NAME:START --> and <!-- AUTO:NAME:END --> markers. */
function replaceSection(markdown, name, body) {
  const startMarker = `<!-- AUTO:${name}:START -->`;
  const endMarker = `<!-- AUTO:${name}:END -->`;
  const startIdx = markdown.indexOf(startMarker);
  const endIdx = markdown.indexOf(endMarker);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing or malformed markers for section AUTO:${name}`);
  }

  const before = markdown.slice(0, startIdx + startMarker.length);
  const after = markdown.slice(endIdx);
  return `${before}\n${body.trim()}\n${after}`;
}

async function main() {
  const original = await readFile(README_PATH, 'utf8');
  let next = original;

  const sections = [
    { name: 'RECENT', label: 'Recently Active', loader: fetchRecentRepos },
    { name: 'CONTRIBUTIONS', label: 'Recent Accepted Contributions', loader: fetchContributions },
    { name: 'WRITING', label: 'Writing', loader: fetchWriting },
  ];

  let successes = 0;
  const updatedNames = [];

  for (const section of sections) {
    try {
      const content = await section.loader();
      const candidate = replaceSection(next, section.name, content);
      if (candidate !== next) {
        updatedNames.push(section.label);
        next = candidate;
      }
      successes += 1;
    } catch (error) {
      console.warn(`[warn] Skipping ${section.label}: ${error?.message ?? error}`);
    }
  }

  if (successes === 0) {
    console.error('[error] All automated README sections failed to update.');
    process.exitCode = 1;
    return;
  }

  if (next === original) {
    console.log('No changes to README.md');
    return;
  }

  await writeFile(README_PATH, next, 'utf8');
  console.log(`Updated README.md sections: ${updatedNames.join(', ')}`);
}

await main();
