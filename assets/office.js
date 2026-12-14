const pdfInput = {
  accept: 'application/pdf,.pdf',
  kind: 'pdf',
  multiple: false,
  dropTitle: '將一個 PDF 拖曳到這裡',
  dropHint: '點一下選擇檔案',
  note: '掃描頁面需先做 OCR。輸出會省略圖片，版面可能改變。',
};

export const officeTools = {
  'pdf-to-word': {
    ...pdfInput,
    title: 'PDF 轉 Word',
    description: '從 PDF 擷取文字，轉成可編輯的 Word 文件（.docx）。',
    button: '轉換並下載 Word',
    extension: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  'pdf-to-excel': {
    ...pdfInput,
    title: 'PDF 轉 Excel',
    description: '依文字位置推算表格的列與欄，每個 PDF 頁面輸出為一張 Excel 工作表（.xlsx）。',
    button: '轉換並下載 Excel',
    extension: 'xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
};

export class OfficeConversionError extends Error {}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const OFFICE_RELATIONSHIPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const SPREADSHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const EXCEL_LIMIT = 'PDF 內容超出 Excel 工作表的容量。請拆分 PDF 或縮減內容後再試。';
const WASM_URL = new URL('./wasm/', import.meta.url);
let cMapsPromise;

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Unable to load ${url.pathname} (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchPdfData({ kind, filename }, Zip) {
  if (kind === 'wasmUrl') return fetchBytes(new URL(filename, WASM_URL));
  if (kind !== 'cMapUrl') throw new Error(`Missing PDF resource: ${filename}`);

  // Some CJK fonts use built-in character maps instead of embedding their own mappings.
  cMapsPromise ??= fetchBytes(new URL('./pdf-cmaps-6.2.108.zip', import.meta.url))
    .then((bytes) => Zip.loadAsync(bytes))
    .catch((error) => {
      cMapsPromise = undefined;
      throw error;
    });
  const archive = await cMapsPromise;
  const map = archive.file(filename);
  if (!map) throw new Error(`Missing PDF character map: ${filename}`);
  return map.async('uint8array');
}

function xmlText(value) {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function positionText(item, viewport) {
  const [a, b, , , originX, originY] = item.transform;
  const directionLength = Math.hypot(a, b) || 1;
  const [x, y] = viewport.convertToViewportPoint(originX, originY);
  const [endX] = viewport.convertToViewportPoint(
    originX + a * item.width / directionLength,
    originY + b * item.width / directionLength,
  );
  return {
    x: Math.min(x, endX),
    right: Math.max(x, endX),
    y,
    height: Math.max(1, item.height || directionLength) * viewport.userUnit,
    text: item.str.trim(),
    leadingSpace: /^\s/u.test(item.str),
    trailingSpace: /\s$/u.test(item.str),
  };
}

function pageRows(items, viewport) {
  const text = items.filter((item) => item.str?.trim())
    .map((item) => positionText(item, viewport))
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const rows = [];
  for (const item of text) {
    const current = rows.at(-1);
    const tolerance = current && Math.max(1.5, Math.min(item.height, current.height) * 0.35);
    if (current && item.y - current.y <= tolerance) {
      current.items.push(item);
    } else {
      rows.push({ y: item.y, height: item.height, items: [item] });
    }
  }
  return rows.map((row) => row.items.sort((a, b) => a.x - b.x));
}

function wordSpace(previous, item) {
  return previous.trailingSpace || item.leadingSpace || item.x - previous.right > Math.min(previous.height, item.height) * 0.15
    ? ' ' : '';
}

function wordLine(row) {
  return row.map((item, index) => index ? wordSpace(row[index - 1], item) + item.text : item.text).join('');
}

function writeWord(zip, pages) {
  const paragraphs = pages.map((rows, pageIndex) => {
    const lines = rows.length ? rows.map(wordLine) : [''];
    return lines.map((line, lineIndex) => {
      const pageBreak = pageIndex > 0 && lineIndex === 0 ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '';
      return `<w:p>${pageBreak}<w:r><w:t xml:space="preserve">${xmlText(line)}</w:t></w:r></w:p>`;
    }).join('');
  }).join('');

  const path = 'word/document.xml';
  zip.file(path, `${XML}<w:document xmlns:w="${WORD}"><w:body>${paragraphs}</w:body></w:document>`);
  writePackage(zip, path, [['word/document.xml', 'wordprocessingml.document.main']]);
}

function rowCells(row) {
  const cells = [];
  for (const [index, item] of row.entries()) {
    const cell = cells.at(-1);
    if (!cell || item.x - cell.right >= Math.max(5, Math.min(cell.height, item.height) * 0.85)) {
      cells.push({ ...item });
      continue;
    }
    cell.text += wordSpace(row[index - 1], item) + item.text;
    cell.right = Math.max(cell.right, item.right);
  }
  return cells;
}

function sheetColumns(rows) {
  const columns = [];
  // Start with the widest tables so titles and rows with blank cells can use their positions.
  for (const row of [...rows].sort((a, b) => b.length - a.length)) {
    const used = new Set();
    for (const cell of row) {
      let column;
      let nearest = Math.max(12, cell.height);
      for (const candidate of columns) {
        if (used.has(candidate)) continue;
        const overlap = Math.min(cell.right, candidate.right) - Math.max(cell.x, candidate.x);
        const distance = Math.min(Math.abs(cell.x - candidate.x), Math.abs(cell.right - candidate.right), overlap > 0 ? 12 : Infinity);
        if (distance <= nearest) {
          nearest = distance;
          column = candidate;
        }
      }
      if (!column) {
        column = { x: cell.x, right: cell.right };
        columns.push(column);
      }
      used.add(column);
      cell.column = column;
    }
  }
  return columns.sort((a, b) => a.x - b.x);
}

function columnName(index) {
  let name = '';
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) {
    name = String.fromCharCode(65 + (number - 1) % 26) + name;
  }
  return name;
}

function cellXml(cell, address) {
  const value = cell.text;
  if (value.length > 32767) throw new OfficeConversionError(EXCEL_LIMIT);
  // Preserve literal text resembling SpreadsheetML escapes or Excel formulas.
  const text = xmlText(value.replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_'));
  return `<c r="${address}" s="1" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function worksheetXml(rows) {
  const cellsByRow = rows.map(rowCells);
  const columns = sheetColumns(cellsByRow);
  if (columns.length > 16384 || rows.length > 1048576) throw new OfficeConversionError(EXCEL_LIMIT);
  const indices = new Map(columns.map((column, index) => [column, index]));
  const data = cellsByRow.map((cells, index) => {
    const row = index + 1;
    cells.sort((a, b) => indices.get(a.column) - indices.get(b.column));
    return `<row r="${row}">${cells.map((cell) => cellXml(cell, columnName(indices.get(cell.column)) + row)).join('')}</row>`;
  }).join('');
  return `${XML}<worksheet xmlns="${SPREADSHEET}"><sheetData>${data}</sheetData></worksheet>`;
}

function relationship(id, type, target) {
  return `<Relationship Id="rId${id}" Type="${OFFICE_RELATIONSHIPS}/${type}" Target="${target}"/>`;
}

function relationships(entries) {
  return `${XML}<Relationships xmlns="${PACKAGE}/relationships">${entries.join('')}</Relationships>`;
}

function writePackage(zip, mainPath, parts) {
  const overrides = parts.map(([path, type]) =>
    `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`,
  );
  zip.file('[Content_Types].xml', `${XML}<Types xmlns="${PACKAGE}/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`);
  zip.file('_rels/.rels', relationships([relationship(1, 'officeDocument', mainPath)]));
}

function writeExcel(zip, pages) {
  const sheets = [];
  const links = [];
  const parts = [
    ['xl/workbook.xml', 'spreadsheetml.sheet.main'],
    ['xl/styles.xml', 'spreadsheetml.styles'],
  ];
  for (const [index, rows] of pages.entries()) {
    const page = index + 1;
    const path = `worksheets/sheet${page}.xml`;
    zip.file(`xl/${path}`, worksheetXml(rows));
    sheets.push(`<sheet name="${page}" sheetId="${page}" r:id="rId${page}"/>`);
    links.push(relationship(page, 'worksheet', path));
    parts.push([`xl/${path}`, 'spreadsheetml.worksheet']);
  }
  links.push(relationship(pages.length + 1, 'styles', 'styles.xml'));
  zip.file('xl/styles.xml', `${XML}<styleSheet xmlns="${SPREADSHEET}">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`);
  zip.file('xl/workbook.xml', `${XML}<workbook xmlns="${SPREADSHEET}" xmlns:r="${OFFICE_RELATIONSHIPS}"><sheets>${sheets.join('')}</sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', relationships(links));
  writePackage(zip, 'xl/workbook.xml', parts);
}

export async function convertPdfToOffice(file, tool, getDocument, Zip, onProgress) {
  const { extension, mime } = officeTools[tool];
  const pages = [];
  let blankPages = 0;
  const loading = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    wasmUrl: WASM_URL.href,
    BinaryDataFactory: class {
      fetch(request) { return fetchPdfData(request, Zip); }
    },
  });
  try {
    const pdf = await loading.promise;
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const page = await pdf.getPage(index);
      try {
        const { items } = await page.getTextContent();
        const rows = pageRows(items, page.getViewport({ scale: 1 }));
        pages.push(rows);
        if (!rows.length) blankPages += 1;
        onProgress(index, pdf.numPages, file.name);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await loading.destroy();
  }

  if (blankPages === pages.length) {
    throw new OfficeConversionError('此 PDF 沒有可擷取的文字。掃描檔請先做 OCR。');
  }
  const zip = new Zip();
  if (extension === 'docx') writeWord(zip, pages);
  else writeExcel(zip, pages);

  const blob = await zip.generateAsync({ type: 'blob', mimeType: mime, compression: 'DEFLATE' });
  const name = file.name.replace(/\.pdf$/i, '') || 'document';
  return { blob, filename: `${name}.${extension}`, blankPages };
}
