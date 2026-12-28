"""Builds the branch `home`, this repository's front page, from `main`.

GitHub shows a repository's files above its README. The default branch, `home`, therefore holds only
the page (README, its pictures, the license, the issue forms) and all the source code is on `main`.
The workflow "Front page" runs this every day, so the page follows main's README. By hand:

    git fetch origin && python3 .github/front_page.py && git push origin home

Edit README.md on main, never here. GitHub pauses scheduled workflows after 60 days without a commit:
turn "Front page" on again under Actions."""
import os, posixpath, re, subprocess, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
OWN = ('front_page.py', 'workflows/front-page.yml')  # only on home


def git(*args, data=None, env=None, check=True):
    r = subprocess.run(['git', *args], input=data, capture_output=True, env={**os.environ, **(env or {})})
    if check and r.returncode:
        raise SystemExit(f"git {' '.join(args)}: {r.stderr.decode()}")
    return r.stdout.decode('utf-8').strip() if check else r.returncode == 0


def tip(*names):
    return next((git('rev-parse', n) for n in names if git('rev-parse', '-q', '--verify', n, check=False)), None)


repo = re.search(r'github\.com[:/](.+?)(?:\.git)?/?$', git('remote', 'get-url', 'origin'))[1]
site = f'https://github.com/{repo}'
main, old = tip('refs/remotes/origin/main'), tip('refs/heads/home', 'refs/remotes/origin/home')
files = {}
for line in git('-c', 'core.quotepath=off', 'ls-tree', '-r', main).splitlines():
    meta, path = line.split('\t', 1)
    files[path] = tuple(meta.split()[::2])  # mode, blob
folders = {posixpath.dirname(p) for p in files} | {posixpath.dirname(posixpath.dirname(p)) for p in files}
entries = {}


def picture(target):
    """Pictures move next to the README, into .github/media."""
    path = posixpath.normpath(target.split('?')[0].split('#')[0])
    if re.match(r'[a-z]+:|#', target):
        return target
    if path not in files:
        raise SystemExit(f'README.md shows {target}, which is not on main')
    new = 'media/' + posixpath.basename(path)
    if entries.setdefault('.github/' + new, files[path]) != files[path]:
        raise SystemExit(f'two pictures are called {posixpath.basename(path)}')
    return new


def link(target):
    """Links to files go to main."""
    path, _, anchor = target.partition('#')
    if re.match(r'[a-z]+:|#', target) or not path:
        return target
    path = posixpath.normpath(path)
    if path not in files and path not in folders:
        print('warning: README.md links to', target, 'which is not on main')
    return f"{site}/{'tree' if path in folders else 'blob'}/main/{path}" + ('#' + anchor if anchor else '')


def text(s):
    s = re.sub(r'(!\[[^\]]*\]\()([^)\s]+)', lambda m: m[1] + picture(m[2]), s)
    s = re.sub(r'(\b(?:src|srcset|poster)=")([^"]+)', lambda m: m[1] + picture(m[2]), s)
    s = re.sub(r'((?<!!)\[(?:[^\[\]]|!?\[[^\]]*\](?:\([^)]*\))?)*\]\()([^)\s]+)', lambda m: m[1] + (m[2] if m[2].startswith('media/') else link(m[2])), s)
    return re.sub(r'(\bhref=")([^"]+)', lambda m: m[1] + link(m[2]), s)


readme = git('cat-file', 'blob', files['README.md'][1]) + '\n'
readme = ''.join(p if p.startswith('```') else text(p) for p in re.split(r'(^```.*?^```$)', readme, flags=re.M | re.S))
readme = re.sub(rf'git clone (https://github\.com/{re.escape(repo)}(?:\.git)?)(?=[\s`]|$)', r'git clone -b main \1', readme)
readme = re.sub(rf'({re.escape(site)}/actions/workflows/[\w.-]+/badge\.svg)(?!\?)', r'\1?branch=main', readme)
source = f'''**[Source code]({site}/tree/main)**: it's all on the branch `main`; this page is a small branch of its own.
Get it with `git clone -b main {site}.git`, and please open pull requests against `main`.

'''
first = re.search(r'^## ', readme, re.M)
at = first.start() if first else len(readme)
readme = readme[:at] + source + readme[at:]

for path, entry in files.items():
    if path.startswith('.github/') or re.fullmatch(r'LICEN[CS]E[\w.-]*', path):
        entries[path] = entry
    elif path in ('SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SUPPORT.md'):  # GitHub finds them there too
        entries['.github/' + path] = entry


def blob(s):
    return '100644', git('hash-object', '-w', '--stdin', data=s.encode('utf-8'))


entries['.github/README.md'] = blob(readme)
updates = files.get('.github/dependabot.yml')
if updates:  # version updates are still for main
    s = git('cat-file', 'blob', updates[1]) + '\n'
    if 'target-branch' not in s:
        s = re.sub(r'^( *)- package-ecosystem:.*$', r'\g<0>\n\1  target-branch: main', s, flags=re.M)
    entries['.github/dependabot.yml'] = blob(s)
for name in OWN:
    entries['.github/' + name] = blob(open(os.path.join(HERE, name), encoding='utf-8').read())

with tempfile.TemporaryDirectory() as tmp:
    env = {'GIT_INDEX_FILE': os.path.join(tmp, 'index')}
    git('update-index', '--index-info', data=''.join(f'{m} {b}\t{p}\n' for p, (m, b) in sorted(entries.items())).encode(), env=env)
    tree = git('write-tree', env=env)
merged = bool(old) and git('merge-base', '--is-ancestor', main, old, check=False)
if merged and git('rev-parse', old + '^{tree}') == tree:
    print('home is up to date with main', main[:7])
else:
    parents = [x for p in ([old] if old else []) + ([] if merged else [main]) for x in ('-p', p)]
    message = f'''Front page, from main at {main[:7]}

The source code is on the branch main. This branch holds only the page, so
visitors see it without scrolling past the files (.github/front_page.py).
'''
    if os.environ.get('TRAILER'):
        message += '\n' + os.environ['TRAILER'] + '\n'
    commit = git('commit-tree', tree, *parents, data=message.encode())
    git('update-ref', 'refs/heads/home', commit)
    print('home', commit[:7], 'from main', main[:7], len(entries), 'files')
