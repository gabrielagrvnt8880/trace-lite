const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const TIMEOUT_MS = 15_000;
const TOTAL_CHECKS = 5;
const SHORT_SHA_LENGTH = 7;
const TASK_FILE_PATTERN = /^\.trace\/tasks\/[^/]+\.md$/;
const REPO_PATTERN = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

const form = document.querySelector('#probe-form');
const repoInput = document.querySelector('#repo');
const branchInput = document.querySelector('#branch');
const tokenInput = document.querySelector('#token');
const runButton = document.querySelector('#run');
const results = document.querySelector('#results');
const summary = document.querySelector('#summary');

/** A failure whose message is safe and meant to be shown to the user. */
class CheckError extends Error {}

const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

function addResult(label, verdict, message) {
  const item = document.createElement('li');
  item.className = verdict === 'Pass' ? 'pass' : 'fail';
  const heading = document.createElement('strong');
  heading.textContent = `${verdict}: ${label}`;
  const text = document.createElement('p');
  text.textContent = message;
  item.append(heading, text);
  results.append(item);
}

/** Runs one check, renders its outcome and reports whether it passed. */
async function runCheck(label, check) {
  try {
    addResult(label, 'Pass', await check());
    return true;
  } catch (error) {
    addResult(label, 'Fail', describeError(error));
    return false;
  }
}

function describeError(error) {
  if (error instanceof CheckError) return error.message;
  if (error.name === 'TimeoutError') return `GitHub did not answer within ${TIMEOUT_MS / 1000} seconds.`;
  if (error instanceof TypeError) return 'Network error: the browser could not reach GitHub or blocked the reply.';
  return 'GitHub sent a reply this page could not read.';
}

function describeStatus(response) {
  const { status } = response;
  if (status === 401) return 'The token is wrong or expired (401).';
  if (status === 403 || status === 429) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const detail = remaining === null ? '' : ` Requests remaining: ${remaining}.`;
    return `The token is missing a permission, or the rate limit was hit (${status}).${detail}`;
  }
  if (status === 404 || status === 422) {
    return `The repository or branch was not found, or the token has no access to it (${status}).`;
  }
  return `GitHub answered with an unexpected status (${status}).`;
}

function request(token, path, extraHeaders = {}) {
  return fetch(`${API_ROOT}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      ...extraHeaders,
    },
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function getJson(token, path) {
  const response = await request(token, path);
  if (!response.ok) throw new CheckError(describeStatus(response));
  return { body: await response.json(), etag: response.headers.get('etag') };
}

function decodeBase64Utf8(content) {
  const bytes = Uint8Array.from(atob(content.replace(/\s/g, '')), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Reads a top-level front matter value, including YAML lines folded onto indented lines. */
function readField(frontMatter, name) {
  const match = frontMatter.match(new RegExp(`^${name}:(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm'));
  if (!match) return '';
  return match[1]
    .replace(/^\s*[>|][+-]?/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2');
}

/** Checks 1 to 3 depend on each other, so they stop at the first failure. */
async function runReadChecks(token, repoPath, commitPath) {
  let commit;
  let taskFiles;
  let passed = 0;

  const readCommit = await runCheck('Read the latest commit', async () => {
    commit = await getJson(token, commitPath);
    return `The latest commit is ${commit.body.sha.slice(0, SHORT_SHA_LENGTH)}.`;
  });
  if (!readCommit) return { commit, passed };
  passed += 1;

  const listed = await runCheck('List task files', async () => {
    const treeSha = encodeURIComponent(commit.body.commit.tree.sha);
    const { body } = await getJson(token, `${repoPath}/git/trees/${treeSha}?recursive=1`);
    taskFiles = body.tree.filter((entry) => entry.type === 'blob' && TASK_FILE_PATTERN.test(entry.path));
    const note = body.truncated ? ' GitHub truncated the file list, so some may be missing.' : '';
    if (taskFiles.length === 0) throw new CheckError(`Found 0 task files.${note}`);
    return `Found ${taskFiles.length} task files.${note}`;
  });
  if (!listed) return { commit, passed };
  passed += 1;

  const readTask = await runCheck('Read one task file', async () => {
    const { body } = await getJson(token, `${repoPath}/git/blobs/${encodeURIComponent(taskFiles[0].sha)}`);
    const frontMatter = decodeBase64Utf8(body.content).match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const [id, title, status] = ['id', 'title', 'status'].map((name) => readField(frontMatter, name));
    if (!id || !title || !status) throw new CheckError('The task file has no readable id, title and status.');
    return `Read ${id}: "${title}", status ${status}.`;
  });
  if (readTask) passed += 1;

  return { commit, passed };
}

async function runProbe(token, repo, branch) {
  const repoPath = `/repos/${encodePath(repo)}`;
  const commitPath = `${repoPath}/commits/${encodePath(branch)}`;
  const { commit, passed: readsPassed } = await runReadChecks(token, repoPath, commitPath);

  const unchanged = await runCheck('Unchanged check', async () => {
    if (!commit) throw new CheckError('Not run, because the latest commit could not be read.');
    if (!commit.etag) throw new CheckError('The browser could not read the ETag header, so changes cannot be detected.');
    const response = await request(token, commitPath, { 'If-None-Match': commit.etag });
    if (response.status === 304) return 'GitHub confirmed nothing changed (304).';
    if (!response.ok) throw new CheckError(describeStatus(response));
    throw new CheckError(`Expected status 304 but got ${response.status}. The branch may have just changed.`);
  });

  const pulls = await runCheck('Open pull requests', async () => {
    const response = await request(token, `${repoPath}/pulls?state=open&per_page=1`);
    if (response.status !== 200) throw new CheckError(describeStatus(response));
    return 'Pull requests can be read.';
  });

  return readsPassed + Number(unchanged) + Number(pulls);
}

function validate(token, repo, branch) {
  if (!REPO_PATTERN.test(repo)) return 'Enter the repository as owner/name.';
  if (!branch || branch.split('/').some((part) => ['', '.', '..'].includes(part))) {
    return 'Enter a valid branch name.';
  }
  if (!TOKEN_PATTERN.test(token)) return 'Enter a token without spaces or special characters.';
  return '';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  results.replaceChildren();
  summary.textContent = '';

  const token = tokenInput.value.trim();
  const repo = repoInput.value.trim();
  const branch = branchInput.value.trim();
  const problem = validate(token, repo, branch);
  if (problem) {
    summary.textContent = problem;
    return;
  }

  runButton.disabled = true;
  summary.textContent = 'Running...';
  try {
    const passed = await runProbe(token, repo, branch);
    if (passed === TOTAL_CHECKS) {
      tokenInput.value = '';
      summary.textContent = `All ${TOTAL_CHECKS} checks passed. TRACE Lite can work this way.`;
    } else {
      summary.textContent = `${passed} of ${TOTAL_CHECKS} checks passed. Send a screenshot of this page to Claude.`;
    }
  } finally {
    runButton.disabled = false;
  }
});
