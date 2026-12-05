#!/usr/bin/env python3
"""
probe-pdf.py — 跨平台 PDF 源文件快速侦察脚本（兼容 Windows PowerShell / macOS / Linux）。

替代原本依赖 Bash heredoc 的单行脚本，区分三类截然不同的处理管线：
  1. 扫描版（均值/页 < 100 字符）         -> 走 docling OCR
  2. 电子版·疑似坏字体（含子集字体名/PUA） -> 用 scripts/lib/fontmap.py scan 进步核查
  3. 电子版·候选正常文字层               -> 抽样读几行正文确认通顺后直抽

用法:
  python probe-pdf.py <pdf文件或目录...>
"""
import glob
import os
import re
import sys

SUSPECT_FONT_RE = re.compile(r"(E-BX|E-HX|E-HZ|O9-|FzBookMaker)", re.IGNORECASE)


def collect_pdfs(targets):
    if not targets:
        targets = ["."]
    found = []
    for t in targets:
        if os.path.isdir(t):
            for root, dirs, files in os.walk(t):
                dirs[:] = [d for d in dirs if not d.startswith(".") and d != "wiki" and d != "node_modules"]
                for fn in sorted(files):
                    if fn.lower().endswith(".pdf"):
                        found.append(os.path.join(root, fn))
        elif os.path.isfile(t) and t.lower().endswith(".pdf"):
            found.append(t)
        else:
            for g in sorted(glob.glob(t)):
                if os.path.isfile(g) and g.lower().endswith(".pdf"):
                    found.append(g)
    return found


def probe_one(pdf_path, fitz_mod):
    doc = fitz_mod.open(pdf_path)
    n = doc.page_count
    tot = 0
    empty = 0
    pua_hits = 0
    for i in range(n):
        txt = doc[i].get_text().strip()
        tot += len(txt)
        if len(txt) < 20:
            empty += 1
        for ch in txt[:500]:
            cp = ord(ch)
            if 0xE000 <= cp <= 0xF8FF:
                pua_hits += 1

    fonts = set()
    step = max(1, n // 10)
    for i in range(0, n, step):
        for fo in doc[i].get_fonts():
            if len(fo) > 3 and fo[3]:
                fonts.add(fo[3])

    avg = tot // max(n, 1)
    suspect_fonts = [f for f in sorted(fonts) if SUSPECT_FONT_RE.search(f)]
    if avg < 100:
        verdict = "SCAN_NEEDED (扫描版，走 docling OCR)"
    elif suspect_fonts or pua_hits > 5:
        verdict = "CHECK_BAD_FONT (疑似坏字体映射，先跑 fontmap.py scan)"
    else:
        verdict = "TEXT_LAYER_CANDIDATE (抽查一段正文确认通顺后直抽)"

    sample_page = min(n - 1, max(0, n // 5)) if n > 0 else 0
    sample_text = doc[sample_page].get_text().strip().replace("\n", " ")[:120] if n > 0 else ""
    doc.close()

    print(f"{pdf_path}")
    print(f"  页数={n}  总字符={tot}  均值/页={avg}  近空白页={empty}  判定={verdict}")
    print(f"  字体样本({len(fonts)}): {sorted(fonts)[:8]}")
    if sample_text:
        print(f"  第{sample_page + 1}页抽样: {sample_text}")


def main():
    try:
        import fitz  # PyMuPDF
    except ImportError:
        sys.stderr.write("缺少 PyMuPDF (fitz)，请先安装: pip install pymupdf -i https://pypi.tuna.tsinghua.edu.cn/simple\n")
        sys.exit(2)

    pdfs = collect_pdfs(sys.argv[1:])
    if not pdfs:
        print("未找到 PDF 文件。")
        return
    for p in pdfs:
        probe_one(p, fitz)


if __name__ == "__main__":
    main()
