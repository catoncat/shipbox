import { collectFeedbackAttachments, type MediaAssetDownloader } from './feedback-media';
import type { FeedbackDetail } from './triage-prompt';

// Read only sheet names, first-row labels and formulas. Never expand files, resolve links or evaluate cells.
const sheetPreview = `
import io, sys, zipfile, re, xml.etree.ElementTree as xml
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as book:
    def root(name):
        with book.open(name) as stream:
            raw = stream.read(1048577)
        if len(raw)>1048576 or b'<!' in raw or b'\\0' in raw:
            raise ValueError('unsafe or oversized XML')
        return xml.fromstring(raw)
    names = book.namelist()
    strings = []
    if 'xl/sharedStrings.xml' in names:
        strings = [''.join(t.text or '' for t in item.findall('.//{*}t'))[:60] for item in root('xl/sharedStrings.xml')]
    print('Sheets:', [s.get('name','')[:64] for s in root('xl/workbook.xml').findall('.//{*}sheet')[:12]])
    for name in sorted(n for n in names if re.fullmatch(r'xl/worksheets/sheet[0-9]+\\.xml', n))[:3]:
        sheet = root(name)
        row = sheet.find('.//{*}row')
        if row is None: continue
        labels = []
        for c in row.findall('{*}c')[:24]:
            v = c.findtext('{*}v','')
            if c.get('t')=='s' and v.isdigit() and int(v)<len(strings): labels.append(strings[int(v)])
            if c.get('t')=='inlineStr': labels.append(c.findtext('.//{*}t','')[:60])
        print(name, labels, [(c.get('r',''),c.findtext('{*}f','')[:140]) for c in sheet.findall('.//{*}c[{*}f]')[:6]])
`;

export async function previewDocument(inbox: MediaAssetDownloader, feedback: FeedbackDetail, compare = false) {
  const documents = collectFeedbackAttachments(feedback).filter(a => !a.isImage && a.sources.some(s =>
    feedback.messages?.[s.index]?.role === 'reporter'));
  if (!documents.length) return '';
  const latest = await sample(inbox, documents.at(-1)!);
  if (!latest || !compare || documents.length < 2) return latest;
  const previous = await sample(inbox,documents.at(-2)!);
  const difference = !previous ? 'Earlier attachment could not be read.' : previous === latest
    ? 'Earlier sample matches. Unsampled content may differ.' : 'Earlier sample differs: ' + previous.slice(0,1000);
  return 'Latest attachment sample: ' + latest + '\n' + difference;
}

async function sample(inbox: MediaAssetDownloader, doc: ReturnType<typeof collectFeedbackAttachments>[number]) {
  const limit = 2 * 1024 * 1024;
  if (doc.sizeBytes > limit || !['txt', 'md', 'csv', 'xlsx'].includes(doc.ext)) return null;
  try {
    const asset = await inbox.downloadAssetBytes(doc.assetId, AbortSignal.timeout(8000));
    if (!asset || asset.bytes.length > limit) return null;
    if (doc.ext !== 'xlsx') {
      const text = new TextDecoder('utf8', { fatal: true }).decode(asset.bytes).slice(0, 1400);
      return `Attachment ${doc.ext}: ${doc.ext === 'csv' ? text.split('\n')[0] : text}`;
    }
    const reader = Bun.spawn(['python3', '-I', '-S', '-c', sheetPreview], {
      stdin: asset.bytes, stdout: 'pipe', stderr: 'ignore', timeout: 3500,
      env: { PATH: process.env.PATH },
    });
    const [text, code] = await Promise.all([new Response(reader.stdout).text(), reader.exited]);
    if (code === 0 && text.trim()) return `XLSX sample (partial): ${text.slice(0, 2000)}`;
  } catch { /* An unsupported document must not turn a manual decision into a failed triage. */ }
  return null;
}
