#!/usr/bin/env node
/* extract_pdf_cli.mjs - 離線批次 Visio PDF 抽取工具與合成測試 PDF 建置器 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Schema = require('../js/feeder-schema.js');
const PdfExt = require('../js/pdf-extractor.js');
const Topo = require('../js/topology-analyzer.js');
const Georef = require('../js/grid-georef.js');

function encodeUtf16BeHex(str) {
    let hex = 'FEFF';
    for (let i = 0; i < str.length; i++) {
        hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
    }
    return `<${hex}>`;
}

function pdfEscapeAscii(str) {
    return `(${String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
}

/**
 * 建置合法二進位 PDF 1.4 向量簡圖（含 BT/Tm/TJ 文字、UTF-16BE 中文、實線/虛線/曲線/接點圓點）
 */
export function buildSyntheticVisioPdf(spec) {
    const W = spec.width || 1000;
    const H = spec.height || 640;
    const cmds = [];
    const py = (y) => (H - y).toFixed(2);

    for (const ln of (spec.lines || [])) {
        cmds.push('q');
        cmds.push(`${(ln.width || 2).toFixed(2)} w`);
        if (Array.isArray(ln.dash) && ln.dash.length > 0) cmds.push(`[${ln.dash.join(' ')}] 0 d`);
        else cmds.push('[] 0 d');
        const col = ln.rgb || [0, 0, 0];
        cmds.push(`${col[0]} ${col[1]} ${col[2]} RG`);
        cmds.push(`${ln.x1.toFixed(2)} ${py(ln.y1)} m`);
        if (ln.curve) {
            const c = ln.curve;
            cmds.push(`${c.cx1.toFixed(2)} ${py(c.cy1)} ${c.cx2.toFixed(2)} ${py(c.cy2)} ${ln.x2.toFixed(2)} ${py(ln.y2)} c`);
        } else {
            cmds.push(`${ln.x2.toFixed(2)} ${py(ln.y2)} l`);
        }
        cmds.push('S');
        cmds.push('Q');
    }

    for (const d of (spec.junctionDots || [])) {
        const r = d.r || 3;
        cmds.push('q');
        cmds.push('0 0 0 rg');
        cmds.push(`${(d.x - r).toFixed(2)} ${py(d.y + r)} ${(r * 2).toFixed(2)} ${(r * 2).toFixed(2)} re f`);
        cmds.push('Q');
    }

    for (const t of (spec.texts || [])) {
        const fsSize = t.fontSize || 11;
        const isAscii = /^[\x20-\x7E]*$/.test(t.text);
        const encoded = isAscii ? pdfEscapeAscii(t.text) : encodeUtf16BeHex(t.text);
        cmds.push('BT');
        cmds.push(`/F1 ${fsSize} Tf`);
        cmds.push(`1 0 0 1 ${t.x.toFixed(2)} ${py(t.y)} Tm`);
        cmds.push(`${encoded} Tj`);
        cmds.push('ET');
    }

    const streamBody = cmds.join('\n') + '\n';
    const streamLen = Buffer.byteLength(streamBody, 'latin1');

    const objects = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
        `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n`,
        `4 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`,
        '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
    ];

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf, 'latin1'));
        pdf += obj;
    }
    const xrefPos = Buffer.byteLength(pdf, 'latin1');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i <= objects.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    return Buffer.from(pdf, 'latin1');
}

export function extractPdfFileToFeeder(pdfPath, opts) {
    const options = typeof opts === 'string' ? { feederId: opts } : (opts || {});
    const buf = fs.readFileSync(pdfPath);
    const extracted = PdfExt.extractFromRawPdfBuffer(buf);
    const baseName = path.basename(pdfPath);
    const id = options.feederId || baseName.replace(/\.pdf$/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'FEEDER1';

    const substations = Array.isArray(options.substations) ? options.substations : [];
    const subMap = new Map(substations.map(s => [s.code, s]));

    const { equipments, undergroundCues } = PdfExt.buildHotspotsFromText(
        extracted.textItems,
        { width: extracted.width, height: extracted.height },
        { feederId: id, substationsByCode: subMap }
    );
    const topo = Topo.analyzeTopologyFromVectors(equipments, extracted.paths, {
        pageWidth: extracted.width,
        pageHeight: extracted.height,
        junctionDots: extracted.junctionDots,
        undergroundCues,
        undergroundMarkers: extracted.undergroundMarkers || []
    });

    const feeder = Schema.normalizeFeeder({
        feederId: id,
        name: options.name || `${id} 簡圖（私人 PDF 抽取）`,
        isSyntheticDemo: false,
        diagram: {
            fileRef: options.pdfRef || options.fileRef || baseName,
            pdfRef: options.pdfRef || baseName,
            fallbackSvgRef: options.fallbackSvgRef || null,
            mimeType: 'application/pdf',
            page: 1,
            width: extracted.width,
            height: extracted.height,
            sourceType: 'visio_pdf'
        },
        geoReference: {
            feederBounds: {
                gridSheets: options.gridSheets || []
            }
        },
        equipments,
        connections: topo.connections,
        topologyStats: topo.topologyStats
    }, subMap);

    const aligned = Georef.alignFeederEquipmentToGeo(feeder, subMap);
    feeder.equipments = aligned.equipments;
    const svg = PdfExt.renderExtractedPdfToSvg(extracted);
    return { extracted, undergroundCues, topo, feeder, svg, geoStats: aligned.stats };
}

function parseCliArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
            flags[key] = val;
        } else {
            positional.push(a);
        }
    }
    return { positional, flags };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
    const { positional, flags } = parseCliArgs(process.argv.slice(2));
    const input = positional[0];
    const output = positional[1];
    if (!input) {
        console.error('用法：node feeder-prototype/tools/extract_pdf_cli.mjs <input.pdf> [output.private.json] [--feeder CF54] [--svg out.svg] [--substation CF:茄苳變電所:B8347DD48] [--grid-sheets B8046,B8147,...] [--bundle]');
        process.exit(1);
    }

    const substations = [];
    if (flags.substation) {
        const list = String(flags.substation).split(',');
        for (const item of list) {
            const [code, name, gridCode] = item.split(':');
            if (code && name) {
                const parsed = gridCode ? Georef.parseTaipowerGridCode(gridCode) : null;
                substations.push(Schema.normalizeSubstation({
                    code, name, gridCode: gridCode || null,
                    geo: parsed ? { lat: parsed.lat, lng: parsed.lng, twd67: parsed.twd67, twd97: parsed.twd97, source: 'taipower_grid', accuracyMeters: parsed.accuracyMeters } : null
                }));
            }
        }
    }
    const gridSheets = flags['grid-sheets'] ? String(flags['grid-sheets']).split(',').map(s => s.trim().toUpperCase()).filter(Boolean) : [];
    const svgOut = flags.svg ? String(flags.svg) : null;
    const baseDir = output ? path.resolve(path.dirname(output), '..') : path.dirname(path.resolve(input));
    const pdfRef = path.relative(baseDir, path.resolve(input)).replace(/\\/g, '/');
    const fallbackSvgRef = svgOut ? path.relative(baseDir, path.resolve(svgOut)).replace(/\\/g, '/') : null;

    const res = extractPdfFileToFeeder(input, {
        feederId: flags.feeder ? String(flags.feeder).toUpperCase() : undefined,
        substations,
        gridSheets,
        pdfRef,
        fallbackSvgRef,
        fileRef: pdfRef
    });

    if (svgOut) {
        fs.mkdirSync(path.dirname(svgOut), { recursive: true });
        fs.writeFileSync(svgOut, res.svg, 'utf8');
        console.log(`已輸出離線向量 SVG 至 ${svgOut}`);
    }

    const payload = flags.bundle
        ? Schema.normalizeFeederDataset({ substations, feeders: [res.feeder] })
        : res.feeder;
    const json = JSON.stringify(payload, null, 2);
    if (output) {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, json, 'utf8');
        console.log(`已輸出至 ${output}（設備 ${res.feeder.equipments.length} 台、連線 ${res.feeder.connections.length} 條、地下線 ${res.topo.topologyStats.undergroundCount} 條、待校正 ${res.topo.topologyStats.needsReviewCount} 條）`);
    } else {
        console.log(json);
    }
}
