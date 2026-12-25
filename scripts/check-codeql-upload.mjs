// A processed SARIF upload can still have an error on the stored analysis.
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { githubApi } from './github-api.mjs';

export async function checkUpload(request, env, wait = sleep) {
  const { SARIF_ID: id, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha } = env;
  if (!id || !repo || !sha) {
    throw new Error('Missing CodeQL upload ID, repository or tested SHA');
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    const analyses = await request(
      'GET',
      `/repos/${repo}/code-scanning/analyses?sarif_id=${encodeURIComponent(id)}&per_page=100`
    );
    if (!Array.isArray(analyses) || analyses.length >= 100) {
      throw new Error('Malformed or unexpectedly large CodeQL analysis list');
    }
    if (analyses.length) {
      verifyAnalyses(analyses, id, sha);
      return;
    }
    if (attempt < 4) {
      await wait(1000 * 2 ** (attempt - 1));
    }
  }
  throw new Error(`No stored CodeQL analysis for upload ${id} on ${sha}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await checkUpload(
    githubApi({
      token: process.env.GH_TOKEN,
      apiUrl: process.env.GITHUB_API_URL,
    }),
    process.env
  );
  console.log('Verified hosted CodeQL analysis for this upload and revision.');
}

function verifyAnalyses(analyses, id, sha) {
  for (const analysis of analyses) {
    if (
      analysis?.sarif_id !== id ||
      analysis.commit_sha !== sha ||
      analysis.error !== '' ||
      analysis.warning ||
      analysis.results_count !== 0
    ) {
      throw new Error(
        `Check stored CodeQL analysis ${analysis?.id} for upload ${id} on ${sha}. Expected matching revision, no diagnostics and zero results.`
      );
    }
  }
}
