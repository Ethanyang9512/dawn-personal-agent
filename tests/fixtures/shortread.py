"""Offline provider for the synthetic editions created by podcast.test.mjs."""
import argparse
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('operation', choices=['produce', 'published', 'list', 'lookup', 'full'])
parser.add_argument('--selector')
parser.add_argument('--version')
parser.add_argument('--query')
parser.add_argument('--request-id')
args = parser.parse_args()
editions = []
for file in sorted(Path('out/shortreads').glob('*/*/edition.json')):
    editions.append((file.parent.resolve(), json.loads(file.read_text(encoding='utf-8'))))

if args.operation == 'list':
    result = {'episodes': [edition for _, edition in editions]}
else:
    folder, edition = next((folder, entry) for folder, entry in editions
                           if args.selector in (entry['episode'], entry['title'], '挑一期')
                           and (args.version is None or args.version == entry['version']))
    result = dict(edition)
    if args.operation in ('produce', 'published'):
        pdf = folder / 'short.pdf'
        result.update(pdf=str(pdf), pdf_sha256=hashlib.sha256(pdf.read_bytes()).hexdigest())
    elif args.operation == 'full':
        result['file'] = str(folder / 'full.md')
    else:
        result['sections'] = [{
            'title': '揉纸试验', 'start': 12, 'end': 18, 'speaker': '装订师',
            'english': 'Fold with the grain.', 'translation': '顺着纸纹折叠。',
            'chinese': '顺着纸纹，书页更容易摊平。'
        }] if '纸纹' in args.query else []
print(json.dumps(result, ensure_ascii=False))
