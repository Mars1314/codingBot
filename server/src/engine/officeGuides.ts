// office 工具的 guide：几个库的用法和做文档的要点，模型要用时再看（不常驻在工具说明里，省上下文）。
// 每段代码都在 test/officeTool.test.ts 里真的跑过一遍，改了这里要跟着跑测试。这里的文字给模型看，不翻译。

export const GUIDE_TOPICS = ['pptx', 'docx', 'xlsx', 'edit'] as const;
export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export const GUIDE_CODE: Record<GuideTopic, string> = {
  pptx: `const pptxgen = require('pptxgenjs');
const pptx = new pptxgen();
pptx.layout = 'LAYOUT_WIDE'; // 16:9，13.33×7.5 英寸；下面的 x / y / w / h 都是英寸
pptx.theme = { headFontFace: 'Microsoft YaHei', bodyFontFace: 'Microsoft YaHei' };

const cover = pptx.addSlide();
cover.background = { color: '0F172A' }; // 颜色不带 #
cover.addText('2026 年第四季度汇报', { x: 0.8, y: 2.4, w: 11.7, h: 1.2, fontSize: 40, bold: true, color: 'FFFFFF' });
cover.addText('市场部 · 2026-12-26', { x: 0.8, y: 3.7, w: 11.7, h: 0.6, fontSize: 18, color: '94A3B8' });

const s = pptx.addSlide();
s.addText('本季度要点', { x: 0.6, y: 0.4, w: 12, h: 0.8, fontSize: 28, bold: true, color: '0F172A' });
s.addText(
  [
    { text: '新增用户 410 人，环比增长 58%', options: { bullet: true } },
    { text: '客单价下降到 8.8 元', options: { bullet: true } },
  ],
  { x: 0.6, y: 1.5, w: 6, h: 2.5, fontSize: 18, color: '334155', valign: 'top', paraSpaceAfter: 8 },
);
s.addChart(pptx.ChartType.bar, [{ name: '新增用户', labels: ['10月', '11月', '12月'], values: [120, 260, 410] }], {
  x: 7, y: 1.4, w: 5.8, h: 3.4, barDir: 'col', showValue: true, chartColors: ['2563EB'], catAxisLabelFontSize: 12, valAxisLabelFontSize: 11,
});
s.addTable(
  [
    [{ text: '指标', options: { bold: true, fill: { color: 'E2E8F0' } } }, { text: '数值', options: { bold: true, fill: { color: 'E2E8F0' } } }],
    ['新增用户', '410'],
    ['客单价', '8.8 元'],
  ],
  { x: 0.6, y: 4.3, w: 6, colW: [3, 3], fontSize: 14, border: { type: 'solid', pt: 1, color: 'CBD5E1' } },
);
s.addShape(pptx.ShapeType.rect, { x: 0, y: 7.3, w: 13.33, h: 0.2, fill: { color: '2563EB' }, line: { color: '2563EB' } });
s.addNotes('讲这一页时先说结论：用户涨了，客单价降了。');
// 图片：s.addImage({ path: 'logo.png', x: 11.6, y: 0.3, w: 1.2, h: 1.2 })（用工作目录里的文件；网上的图先下载下来）
await pptx.writeFile({ fileName: '季度汇报.pptx' });
console.log('写好了 季度汇报.pptx');`,

  docx: `const fs = require('fs');
const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType, Table, TableRow, TableCell, WidthType, ShadingType, PageBreak } = require('docx');

const cell = (text, head) =>
  new TableCell({
    children: [new Paragraph({ children: [new TextRun({ text, bold: !!head })] })],
    shading: head ? { type: ShadingType.CLEAR, color: 'auto', fill: 'E2E8F0' } : undefined,
  });

const doc = new Document({
  // 默认字体和字号（size 是半磅：22 = 11 磅）；中文要用中文字体
  styles: { default: { document: { run: { font: 'Microsoft YaHei', size: 22 } } } },
  sections: [
    {
      children: [
        new Paragraph({ text: '2026 年第四季度工作总结', heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }),
        new Paragraph({ text: '一、主要成绩', heading: HeadingLevel.HEADING_1 }),
        new Paragraph({ children: [new TextRun('本季度新增用户 '), new TextRun({ text: '410', bold: true }), new TextRun(' 人，环比增长 58%。')] }),
        new Paragraph({ text: '用户增长主要来自老用户推荐', bullet: { level: 0 } }),
        new Paragraph({ text: '客单价下降到 8.8 元', bullet: { level: 0 } }),
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            new TableRow({ tableHeader: true, children: [cell('指标', true), cell('数值', true)] }),
            new TableRow({ children: [cell('新增用户'), cell('410')] }),
          ],
        }),
        new Paragraph({ children: [new PageBreak()] }),
        new Paragraph({ text: '二、下一步计划', heading: HeadingLevel.HEADING_1 }),
        // 图片：new Paragraph({ children: [new ImageRun({ type: 'png', data: fs.readFileSync('chart.png'), transformation: { width: 480, height: 270 } })] })
      ],
    },
  ],
});
fs.writeFileSync('工作总结.docx', await Packer.toBuffer(doc));
console.log('写好了 工作总结.docx');`,

  xlsx: `const ExcelJS = require('exceljs');
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('销售', { views: [{ state: 'frozen', ySplit: 1 }] }); // 冻结首行
ws.columns = [
  { header: '月份', key: 'month', width: 10 },
  { header: '销量', key: 'qty', width: 10 },
  { header: '单价', key: 'price', width: 10, style: { numFmt: '0.00' } },
  { header: '金额', key: 'amount', width: 14, style: { numFmt: '#,##0.00' } },
];
const rows = [['10月', 120, 9.9], ['11月', 260, 9.9], ['12月', 410, 8.8]];
rows.forEach(([month, qty, price], i) => {
  const r = i + 2;
  ws.addRow({ month, qty, price, amount: { formula: \`B\${r}*C\${r}\` } });
});
const total = ws.addRow({ month: '合计', qty: { formula: 'SUM(B2:B4)' }, amount: { formula: 'SUM(D2:D4)' } });
total.font = { bold: true };
const head = ws.getRow(1);
head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
head.alignment = { horizontal: 'center' };
ws.autoFilter = 'A1:D1';
ws.eachRow((row) => row.eachCell((c) => (c.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } })));
await wb.xlsx.writeFile('销售统计.xlsx');
console.log('写好了 销售统计.xlsx');`,

  edit: `const fs = require('fs');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

// 1) 改 Excel：读进来、改单元格、另存为新文件（原文件留着）。先 inspect 看有没有图表 / 数据透视表 / 宏，有的话别这样改
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile('销售统计.xlsx');
const ws = wb.getWorksheet('销售');
ws.getCell('B2').value = 150;
await wb.xlsx.writeFile('销售统计-改.xlsx');

// 2) 改 Word / PPT 里的文字：它们是 zip 里的 XML。文字可能被拆在好几个 <w:t> / <a:t> 里，替换前先看清楚
const zip = await JSZip.loadAsync(fs.readFileSync('工作总结.docx'));
let xml = await zip.file('word/document.xml').async('string');
const before = xml;
xml = xml.split('第四季度').join('第4季度');
if (xml === before) throw new Error('没找到要替换的文字（可能被拆开了）：先用 inspect 看原文');
zip.file('word/document.xml', xml);
fs.writeFileSync('工作总结-改.docx', await zip.generateAsync({ type: 'nodebuffer' }));
// PPT 的每一页在 ppt/slides/slide1.xml、slide2.xml……；改完都用 render 看一眼
console.log('改好了');`,
};

export const GUIDE_NOTES: Record<GuideTopic, string> = {
  pptx: `PPT（pptxgenjs）要点：
- 一页一个意思：标题一句话说结论，要点不超过 6 条，正文字号不小于 14，四周至少留 0.5 英寸。
- 文字框要给够高度：中文 18 号字一行约 0.35 英寸高；放不下就拆页或删字，别指望自动缩小。
- 配色统一用两三种颜色；图表用 addChart（bar / line / pie / doughnut / area / scatter，barDir: 'col' 是竖的柱子），是 PPT 里能改数据的原生图表。
- 做完一定 render 逐页看：有没有文字溢出、重叠、被截断，图表和表格有没有挤在一起。`,
  docx: `Word（docx）要点：
- 用 HeadingLevel.HEADING_1 / HEADING_2 做标题，Word 里能生成目录、导航窗格看得到结构；别用加粗的普通段落冒充标题。
- 列表用 bullet: { level: 0 }；表格宽度用 WidthType.PERCENTAGE；分页用 new PageBreak()。
- 中文文档在 styles.default.document.run 里设中文字体（Microsoft YaHei、SimSun 等）。
- 做完 render 看排版，inspect 核对标题层级和文字。`,
  xlsx: `Excel（exceljs）要点：
- 数字存成数字（不要存成带单位的字符串），金额、百分比用 numFmt 控制显示；要算的用公式（{ formula: 'SUM(B2:B4)' }），别把算好的结果写死。
- exceljs 只写公式不算结果：render（用 Excel / WPS 打开）时才算出来；要核对算得对不对就 render 看。
- 表头加粗、冻结首行、加筛选，列宽按内容给。
- exceljs 做不了图表：要图表就把数据放好，再用 PPT 做图，或者用 Excel / WPS 的 COM 脚本加图表。`,
  edit: `改已有的文档：
- 先 inspect 看清楚结构，改之后另存为新文件（文件名加「-改」之类），原文件别动，除非用户要求覆盖。
- xlsx 用 exceljs 读写；工作簿里有图表、数据透视表、宏时 exceljs 另存会把它们丢掉，这时只用 jszip 改单元格的 XML，或者用 Excel / WPS 的 COM 脚本。
- docx / pptx 没有好用的「读进来再改」的库：小改动用 jszip 直接改 XML（文字可能被拆在几个 <w:t> / <a:t> 里，替换前看清楚）；大改动照原样重新生成一份。
- 改完 render 看一眼，inspect 核对文字。`,
};

/** guide 的返回：要点 + 能直接改着用的代码 */
export function guideText(topic: GuideTopic): string {
  return `${GUIDE_NOTES[topic]}\n\n示例代码（action: 'script' 的 code 里直接用；当前目录就是工作目录）：\n\`\`\`js\n${GUIDE_CODE[topic]}\n\`\`\``;
}
