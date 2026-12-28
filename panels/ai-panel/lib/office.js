import zlib from 'node:zlib';

// 极简 zip 读取：只找 .docx/.xlsx/.pptx 里的几个 xml。
// 不引入第三方依赖（本机装包成本高），只实现需要的部分。
export function readZipEntries(buf) {
  const out = new Map();
  // 从尾部找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return out;

  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const localHead = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

    // 读 local header 拿真正的数据起点
    if (localHead + 30 <= buf.length && buf.readUInt32LE(localHead) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localHead + 26);
      const lExtraLen = buf.readUInt16LE(localHead + 28);
      const dataStart = localHead + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(dataStart, dataStart + compSize);
      try {
        out.set(name, method === 0 ? data : zlib.inflateRawSync(data));
      } catch {
        // 单个条目坏了不影响其它
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function xmlText(xml) {
  return String(xml || '')
    .replace(/<w:p[ >]/g, '\n<w:p ')
    .replace(/<w:br\s*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractOfficeText(buf, ext) {
  const entries = readZipEntries(buf);
  if (entries.size === 0) return null;

  if (ext === '.docx') {
    const doc = entries.get('word/document.xml');
    if (!doc) return null;
    return xmlText(doc.toString('utf8'));
  }

  if (ext === '.pptx') {
    const slides = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
    if (!slides.length) return null;
    return slides
      .map((k, i) => `--- 幻灯片 ${i + 1} ---\n${xmlText(entries.get(k).toString('utf8'))}`)
      .join('\n\n');
  }

  if (ext === '.xlsx') {
    const shared = entries.get('xl/sharedStrings.xml');
    const strings = [];
    if (shared) {
      for (const si of String(shared).match(/<si>[\s\S]*?<\/si>/g) || []) {
        strings.push(xmlText(si));
      }
    }
    const sheetKeys = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
      .sort();
    const lines = [];
    for (const key of sheetKeys) {
      const xml = entries.get(key).toString('utf8');
      lines.push(`--- ${key.replace('xl/worksheets/', '')} ---`);
      for (const row of xml.match(/<row[\s\S]*?<\/row>/g) || []) {
        const cells = [];
        for (const c of row.match(/<c[\s\S]*?(?:\/>|<\/c>)/g) || []) {
          const isStr = /t="s"/.test(c);
          const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          if (v === undefined) { cells.push(''); continue; }
          cells.push(isStr ? (strings[Number(v)] ?? '') : v);
        }
        lines.push(cells.join('\t'));
      }
    }
    return lines.join('\n').trim() || null;
  }
  return null;
}
