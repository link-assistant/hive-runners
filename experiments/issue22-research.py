"""Extract bounded research excerpts from downloaded official documentation.

Usage: python3 -B experiments/issue22-research.py
Downloads are deliberately separate: the inputs are /tmp/gitlab-*.html.
The output records each original document's hash and limits retained excerpts.
"""
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path


class Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.lines = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden and data.strip():
            self.lines.append(data.strip())


def extract(name, path, source, terms):
    raw = Path(path).read_bytes()
    parser = Text()
    parser.feed(raw.decode())
    selected = set()
    for term in terms:
        for index, line in enumerate(parser.lines):
            if term.lower() in line.lower():
                selected.update(range(max(0, index - 2), min(len(parser.lines), index + 4)))
                break
    output = [source, 'Retrieved 2026-12-17', 'HTML SHA256 ' + sha256(raw).hexdigest()]
    output += [f'{index + 1}: {parser.lines[index]}' for index in sorted(selected)]
    Path(f'dev/log/issues/22/pulls/23/research/{name}.txt').write_text('\n'.join(output) + '\n')


if __name__ == '__main__':
    for name, source, terms in (
        ('executors', 'runner/executors/', ['Shell executor', 'Docker executor', 'Kubernetes executor']),
        ('kubernetes', 'runner/executors/kubernetes/', ['priority_class_name', 'scheduler_name', 'cpu_request', 'pod_spec']),
        ('runners-api', 'api/runners/', ['create_runner', 'run_untagged', '/user/runners', '/runners/managers']),
        ('tags', 'ci/runners/configure_runners/', ['all the tags', 'Run untagged', 'case-sensitive']),
    ):
        extract('gitlab-' + name, f'/tmp/gitlab-{name}.html', 'https://docs.gitlab.com/' + source, terms)
    extract('gitlab-yaml', '/tmp/issue22-gitlab-yaml.html', 'https://docs.gitlab.com/ci/yaml/', ['which are case-sensitive'])
    extract('github-runners', '/tmp/github-runners.html', 'https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/using-labels-with-self-hosted-runners', ['case-insensitive', 'Actions Runner Controller'])
