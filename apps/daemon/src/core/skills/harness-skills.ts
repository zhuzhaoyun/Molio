// Shared by the plugin packager (Node 24) and the sidecar. Keep this module
// dependency-free. DSH has its own Office tools and no Molio quiz UI or diagnostics API.
export const HARNESS_SKILLS = [
  'molio-doc',
  'wiki-query',
  'wiki-ingest',
  'wiki-build',
  'wiki-save',
  'wiki-lint',
  'wechat-article-extractor',
];
