"""Authoring tool: extracts the UAH protocol workbook (ADL_v2.xlsx) into a plain JSON annex.

Only the standard library is used, so it runs anywhere Python 3.10+ is available:

    python3 -I scripts/extract-uah-adl.py <ADL_v2.xlsx> config/protocols/sources/uah-adl-v2.json

The annex keeps the document's own wording. It is interpreted once, by scripts/apply-uah-adl.mjs.
"""
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

NS = {
    "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}
CRITERION = re.compile(r"marcar\s*\(\s*-\s*(1|0[.,]5)\s*\)\s*", re.I)


def read_workbook(path):
    z = zipfile.ZipFile(path)
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        for si in root.findall("m:si", NS):
            shared.append("".join(t.text or "" for t in si.iter("{%s}t" % NS["m"])))
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    targets = {r.get("Id"): r.get("Target") for r in rels}
    sheets = {}
    for sh in wb.find("m:sheets", NS):
        target = targets[sh.get("{%s}id" % NS["r"])]
        root = ET.fromstring(z.read("xl/" + target.lstrip("/").replace("xl/", "")))
        rows = []
        for row in root.iter("{%s}row" % NS["m"]):
            cells = {}
            for c in row.findall("m:c", NS):
                col = re.match(r"[A-Z]+", c.get("r")).group(0)
                v = c.find("m:v", NS)
                kind = c.get("t")
                if kind == "s" and v is not None:
                    val = shared[int(v.text)]
                elif kind == "inlineStr":
                    val = "".join(x.text or "" for x in c.iter("{%s}t" % NS["m"]))
                else:
                    val = v.text if v is not None else None
                if val not in (None, ""):
                    cells[col] = val
            if cells:
                rows.append({"row": int(row.get("r")), "cells": cells})
        sheets[sh.get("name")] = rows
    return sheets


def clean(s):
    return re.sub(r"\s+", " ", (s or "").replace(" ", " ")).strip()


def unquote(s):
    s = clean(s)
    return s[1:-1].strip() if s.startswith("“") and s.endswith("”") else s


def parse_mark(c, row):
    label_cell = clean(c.get("F"))
    var_cell = clean(c.get("E"))
    m = re.match(r"(\d+)(\*)?\s*·\s*(.*)", label_cell)
    variable = int(var_cell) if var_cell.isdigit() else (int(m.group(1)) if m else None)
    if variable is None:
        raise SystemExit(f"Fases-Detalle row {row}: mark without variable")
    description, criterion, score = [], None, None
    for part in (c.get("G") or "").replace(" ", " ").split("\n"):
        part = clean(part)
        if not part:
            continue
        k = CRITERION.search(part)
        if k:
            score = -float(k.group(1).replace(",", "."))
            criterion = clean(CRITERION.sub("", part, count=1))
            before = clean(part[: k.start()])
            if before:
                description.append(before)
        else:
            description.append(part)
    return {
        "row": row,
        "variable": variable,
        "weight": 0.5 if (m and m.group(2)) else 1,
        "label": m.group(3).strip() if m else label_cell,
        "description": " ".join(description) or None,
        "criterion": criterion,
        "score": score,
    }


def parse_detail(rows):
    groups, cur, phase = [], None, None
    for r in rows:
        c = r["cells"]
        code, cond = clean(c.get("A")), clean(c.get("B"))
        if not code:
            continue
        if re.fullmatch(r"F\d", code):
            phase = cond
            continue
        if not cur or cur["code"] != code:
            cur = {"code": code, "phase": phase, "titles": [], "delivery": None, "utterance": None, "branches": []}
            groups.append(cur)
        if cond.startswith("Si la persona"):
            continue
        if cond.startswith("LOCUCIÓN"):
            cur["delivery"] = cond
            continue
        if cond.startswith("“") and not c.get("C") and not c.get("D"):
            cur["utterance"] = unquote(cond)
            continue
        if cond and not c.get("C") and not c.get("D") and not c.get("E"):
            cur["titles"].append(cond)
            continue
        if cond:
            cur["branches"].append(
                {"row": r["row"], "condition": cond, "reply": unquote(c.get("C")), "next": clean(c.get("D")), "marks": []}
            )
        if c.get("F") or c.get("E"):
            cur["branches"][-1]["marks"].append(parse_mark(c, r["row"]))
    return groups


def parse_legend(rows):
    out = {"exclusions": [], "rules": [], "routes": [], "notes": []}
    section = None
    for r in rows:
        c = r["cells"]
        a, b = clean(c.get("A")), clean(c.get("B"))
        if a in ("Población excluida", "Variables", "Dolor (variable 4)"):
            section = a
            continue
        if a.startswith("Reglas transversales") or a.startswith("Trayectos"):
            section = a
            continue
        if re.fullmatch(r"R\d", a):
            variables = [int(x) for x in re.findall(r"(\d+)\s*·", clean(c.get("C")))]
            out["rules"].append({"id": a, "description": b, "variables": variables})
        elif re.fullmatch(r"T\d", a):
            out["routes"].append({"id": a, "description": b, "step": clean(c.get("C"))})
        elif a.startswith("•") and section == "Población excluida":
            out["exclusions"].append(clean(a.lstrip("•")))
        elif a.startswith("•") or a.startswith("Si no completa"):
            out["notes"].append(clean(a.lstrip("•")))
    return out


def parse_summary(rows):
    phases, steps = [], []
    for r in rows[1:]:
        c = r["cells"]
        fase, paso = clean(c.get("C")), clean(c.get("D"))
        if fase:
            m = re.match(r"F(\d)\s*-\s*(.*)", fase)
            phases.append({"id": int(m.group(1)), "code": f"F{m.group(1)}", "name": m.group(2).strip()})
        if paso:
            m = re.match(r"(P\d)\s*—\s*(.*)", paso)
            steps.append({"id": m.group(1), "name": m.group(2).strip(), "firstCode": clean(c.get("B"))})
    return phases, steps


def parse_variables(rows):
    out = []
    for r in rows:
        c = r["cells"]
        if clean(c.get("A")).isdigit() and c.get("B"):
            out.append({
                "id": int(clean(c["A"])),
                "name": clean(c["B"]),
                "instrument": clean(c.get("C")),
                "steps": clean(c.get("D")),
            })
    return out


def main():
    src, dst = sys.argv[1], sys.argv[2]
    sheets = read_workbook(src)
    phases, steps = parse_summary(sheets["Fases-Resumen"])
    annex = {
        "document": "ADL_v2.xlsx",
        "sha256": hashlib.sha256(open(src, "rb").read()).hexdigest(),
        "author": "UAH",
        "legend": parse_legend(sheets["Leyenda+Criterios"]),
        "variables": parse_variables(sheets["Variables"]),
        "phases": phases,
        "steps": steps,
        "detail": parse_detail(sheets["Fases-Detalle"]),
    }
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(annex, f, ensure_ascii=False, indent=1)
        f.write("\n")
    d = annex["detail"]
    print(f"{len(d)} groups, {sum(len(g['branches']) for g in d)} branches, "
          f"{sum(len(b['marks']) for g in d for b in g['branches'])} marks")


if __name__ == "__main__":
    main()
